pub mod atspi_tree;
pub mod pipewire_capture;
pub mod portal;

use crate::backend::{
    AccessibilityTreeParams, ActionResult, BackendFuture, CaptureScreenParams, ClickElementParams,
    ClickParams, DragParams, FocusWindowParams, LaunchAppParams, MoveMouseParams, PressKeyParams,
    RuntimeBackend, ScrollParams, TypeTextParams,
};
use crate::gnome::atspi_tree::AtspiAdapter;
use crate::gnome::portal::PortalController;
use crate::session::{detect_session, SessionProbe};
use danzz_runtime_proto::{
    AccessibilityNode, CapabilityMatrix, DisplayGeometry, RpcError, RuntimeInfo,
    ScreenCaptureData, WindowInfo,
};
use serde_json::json;
use std::io::ErrorKind;
use std::process::{Command, Stdio};
use std::sync::Arc;

/// Live GNOME Wayland runtime backend backed by XDG portals, PipeWire, and AT-SPI2.
pub struct GnomeWaylandBackend {
    probe: SessionProbe,
    matrix: CapabilityMatrix,
    version: String,
    portal: Arc<PortalController>,
    atspi: Arc<AtspiAdapter>,
}

impl GnomeWaylandBackend {
    pub fn from_probe(probe: SessionProbe) -> Self {
        let mut matrix = probe.capability_matrix();
        // ADR-006: GNOME Wayland does not expose arbitrary window focus/management.
        matrix.capabilities.window_management = false;
        Self {
            probe,
            matrix,
            version: env!("CARGO_PKG_VERSION").to_string(),
            portal: Arc::new(PortalController::new()),
            atspi: Arc::new(AtspiAdapter::new()),
        }
    }

    pub async fn detect() -> Self {
        Self::from_probe(detect_session().await)
    }

    fn require_portal(&self, enabled: bool, capability: &str) -> Result<(), RpcError> {
        if enabled {
            Ok(())
        } else {
            Err(RpcError::capability_unavailable(format!(
                "capability '{capability}' is unavailable on {} ({})",
                self.matrix.desktop, self.matrix.session_type
            )))
        }
    }
}

impl RuntimeBackend for GnomeWaylandBackend {
    fn get_info(&self) -> BackendFuture<'_, RuntimeInfo> {
        Box::pin(async move {
            Ok(RuntimeInfo {
                platform: self.matrix.platform.clone(),
                session_type: self.matrix.session_type.clone(),
                desktop: self.matrix.desktop.clone(),
                session: self.probe.session,
                version: self.version.clone(),
                capabilities: self.matrix.capabilities,
            })
        })
    }

    fn get_capabilities(&self) -> BackendFuture<'_, CapabilityMatrix> {
        Box::pin(async move { Ok(self.matrix.clone()) })
    }

    fn list_displays(&self) -> BackendFuture<'_, Vec<DisplayGeometry>> {
        Box::pin(async move {
            self.require_portal(self.matrix.capabilities.screen_capture, "screen_capture")?;
            self.portal.list_displays().await
        })
    }

    fn capture_screen(&self, params: CaptureScreenParams) -> BackendFuture<'_, ScreenCaptureData> {
        Box::pin(async move {
            self.require_portal(self.matrix.capabilities.screen_capture, "screen_capture")?;
            self.portal.capture_screen(params).await
        })
    }

    fn get_windows(&self) -> BackendFuture<'_, Vec<WindowInfo>> {
        Box::pin(async move {
            self.require_portal(self.matrix.capabilities.accessibility, "accessibility")?;
            let mut windows = self.atspi.get_windows().await.unwrap_or_default();
            let xwayland_windows = list_xwayland_windows();
            merge_xwayland_windows(&mut windows, xwayland_windows);
            if let Ok(displays) = self.portal.list_displays().await {
                assign_window_display_ids(&mut windows, &displays);
            }
            Ok(windows)
        })
    }

    fn get_accessibility_tree(
        &self,
        params: AccessibilityTreeParams,
    ) -> BackendFuture<'_, Vec<AccessibilityNode>> {
        Box::pin(async move {
            self.require_portal(self.matrix.capabilities.accessibility, "accessibility")?;
            self.atspi.get_accessibility_tree(params).await
        })
    }

    fn click_element(&self, params: ClickElementParams) -> BackendFuture<'_, ActionResult> {
        Box::pin(async move {
            self.require_portal(self.matrix.capabilities.accessibility, "accessibility")?;
            self.atspi.click_element(params).await
        })
    }

    fn click(&self, params: ClickParams) -> BackendFuture<'_, ActionResult> {
        Box::pin(async move {
            self.require_portal(self.matrix.capabilities.mouse_input, "mouse_input")?;
            self.portal.click(params).await
        })
    }

    fn move_mouse(&self, params: MoveMouseParams) -> BackendFuture<'_, ActionResult> {
        Box::pin(async move {
            self.require_portal(self.matrix.capabilities.mouse_input, "mouse_input")?;
            self.portal.move_mouse(params).await
        })
    }

    fn type_text(&self, params: TypeTextParams) -> BackendFuture<'_, ActionResult> {
        Box::pin(async move {
            self.require_portal(self.matrix.capabilities.keyboard_input, "keyboard_input")?;
            self.portal.type_text(params).await
        })
    }

    fn press_key(&self, params: PressKeyParams) -> BackendFuture<'_, ActionResult> {
        Box::pin(async move {
            self.require_portal(self.matrix.capabilities.keyboard_input, "keyboard_input")?;
            self.portal.press_key(params).await
        })
    }

    fn scroll(&self, params: ScrollParams) -> BackendFuture<'_, ActionResult> {
        Box::pin(async move {
            self.require_portal(self.matrix.capabilities.mouse_input, "mouse_input")?;
            self.portal.scroll(params).await
        })
    }

    fn drag(&self, params: DragParams) -> BackendFuture<'_, ActionResult> {
        Box::pin(async move {
            self.require_portal(self.matrix.capabilities.drag_and_drop, "drag_and_drop")?;
            self.portal.drag(params).await
        })
    }

    fn focus_window(&self, _params: FocusWindowParams) -> BackendFuture<'_, ActionResult> {
        Box::pin(async move {
            Err(RpcError::capability_unavailable(
                "window.focus is not supported on GNOME Wayland",
            ))
        })
    }

    fn launch_app(&self, params: LaunchAppParams) -> BackendFuture<'_, ActionResult> {
        Box::pin(async move { launch_detached(params) })
    }
}

/// Parse `wmctrl -l -G -p -x` output to surface XWayland windows absent from AT-SPI2.
pub fn parse_wmctrl_windows(stdout: &str) -> Vec<WindowInfo> {
    let mut results = Vec::new();
    for line in stdout.lines() {
        let mut parts = line.split_whitespace();
        let Some(win_id) = parts.next() else { continue };
        let Some(_desktop) = parts.next() else { continue };
        let Some(pid_str) = parts.next() else { continue };
        let Some(x_str) = parts.next() else { continue };
        let Some(y_str) = parts.next() else { continue };
        let Some(w_str) = parts.next() else { continue };
        let Some(h_str) = parts.next() else { continue };
        let Some(wm_class) = parts.next() else { continue };
        let Some(_host) = parts.next() else { continue };
        let title = parts.collect::<Vec<_>>().join(" ");

        let pid = pid_str.parse::<u32>().ok().filter(|&p| p > 0);
        let x = x_str.parse::<i32>().unwrap_or(0);
        let y = y_str.parse::<i32>().unwrap_or(0);
        let width = w_str.parse::<u32>().unwrap_or(0);
        let height = h_str.parse::<u32>().unwrap_or(0);
        let app_name = wm_class
            .split('.')
            .next()
            .filter(|s| !s.is_empty())
            .unwrap_or(wm_class)
            .to_string();

        results.push(WindowInfo {
            id: format!("x11:{win_id}"),
            title,
            app_name,
            bounds: danzz_runtime_proto::Rectangle {
                x,
                y,
                width,
                height,
            },
            focused: false,
            minimized: Some(false),
            pid,
            display_id: None,
        });
    }
    results
}

fn list_xwayland_windows() -> Vec<WindowInfo> {
    let Ok(output) = Command::new("wmctrl")
        .args(["-l", "-G", "-p", "-x"])
        .stdin(Stdio::null())
        .output()
    else {
        return Vec::new();
    };
    if !output.status.success() {
        return Vec::new();
    }
    parse_wmctrl_windows(&String::from_utf8_lossy(&output.stdout))
}

fn merge_xwayland_windows(atspi_windows: &mut Vec<WindowInfo>, xwayland: Vec<WindowInfo>) {
    for xw in xwayland {
        let duplicate = atspi_windows.iter_mut().find(|existing| {
            (xw.pid.is_some() && existing.pid == xw.pid && existing.title == xw.title)
                || (!xw.title.is_empty()
                    && existing.title.eq_ignore_ascii_case(&xw.title)
                    && existing.app_name.eq_ignore_ascii_case(&xw.app_name))
        });
        if let Some(existing) = duplicate {
            // Prefer real global geometry from XWayland when AT-SPI reported (0, 0).
            if existing.bounds.x == 0 && existing.bounds.y == 0 && (xw.bounds.x != 0 || xw.bounds.y != 0) {
                existing.bounds = xw.bounds;
            }
        } else {
            atspi_windows.push(xw);
        }
    }
}

/// Match each window's center point against active display bounds to populate `display_id`.
pub fn assign_window_display_ids(windows: &mut [WindowInfo], displays: &[DisplayGeometry]) {
    if displays.is_empty() {
        return;
    }
    let multi_monitor_non_origin_primary = displays.len() > 1
        && displays
            .iter()
            .any(|d| d.is_primary && (d.origin_x != 0 || d.origin_y != 0));

    for win in windows.iter_mut() {
        if win.display_id.is_some() || win.bounds.width == 0 || win.bounds.height == 0 {
            continue;
        }
        // Wayland-native AT-SPI windows often report (0, 0) instead of real global position; avoid mislabeling them.
        if !win.id.starts_with("x11:")
            && win.bounds.x == 0
            && win.bounds.y == 0
            && multi_monitor_non_origin_primary
        {
            continue;
        }
        let half_w = i32::try_from(win.bounds.width / 2).unwrap_or(i32::MAX);
        let half_h = i32::try_from(win.bounds.height / 2).unwrap_or(i32::MAX);
        let cx = win.bounds.x.saturating_add(half_w);
        let cy = win.bounds.y.saturating_add(half_h);
        if let Some(matched) = displays
            .iter()
            .find(|d| danzz_runtime_proto::clamp_display_point(d, cx, cy).is_ok())
        {
            win.display_id = Some(matched.id.clone());
        }
    }
}

fn launch_detached(params: LaunchAppParams) -> Result<ActionResult, RpcError> {
    if params.command.trim().is_empty() {
        return Err(RpcError::invalid_argument("command must not be empty"));
    }

    let mut cmd = Command::new(&params.command);
    cmd.args(&params.args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if let Some(cwd) = &params.cwd {
        cmd.current_dir(cwd);
    }
    if let Some(env) = &params.env {
        cmd.envs(env);
    }

    let child = cmd.spawn().map_err(|err| match err.kind() {
        ErrorKind::NotFound => RpcError::invalid_argument(format!(
            "command '{}' was not found: {err}",
            params.command
        )),
        ErrorKind::PermissionDenied => RpcError::permission_denied(format!(
            "permission denied launching '{}': {err}",
            params.command
        )),
        _ => RpcError::internal_error(format!(
            "failed to launch '{}': {err}",
            params.command
        )),
    })?;

    Ok(ActionResult::with_details(json!({
        "command": params.command,
        "pid": child.id()
    })))
}
