use crate::gnome::GnomeWaylandBackend;
use crate::session::{detect_session, SessionProbe};
use danzz_runtime_proto::{
    AccessibilityNode, Capabilities, CapabilityMatrix, DisplayGeometry, LinuxSession, Rectangle,
    RpcError, RuntimeInfo, ScreenCaptureData, WindowInfo,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

pub type BackendFuture<'a, T> = Pin<Box<dyn Future<Output = Result<T, RpcError>> + Send + 'a>>;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CaptureScreenParams {
    pub display_id: Option<String>,
    pub window_id: Option<String>,
    pub include_cursor: Option<bool>,
    pub format: Option<String>,
    pub quality: Option<u8>,
    #[serde(default)]
    pub max_width: Option<u32>,
    #[serde(default)]
    pub redact_rects: Option<Vec<Rectangle>>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AccessibilityTreeParams {
    pub window_id: Option<String>,
    pub max_depth: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ClickElementParams {
    pub element_id: String,
    pub action: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ClickParams {
    pub x: i32,
    pub y: i32,
    pub button: Option<String>,
    pub click_count: Option<u32>,
    pub display_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MoveMouseParams {
    pub x: i32,
    pub y: i32,
    pub display_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TypeTextParams {
    pub text: String,
    pub sensitive: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PressKeyParams {
    pub keys: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ScrollParams {
    pub direction: String,
    pub amount: u32,
    pub x: Option<i32>,
    pub y: Option<i32>,
    pub display_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DragParams {
    pub start_x: i32,
    pub start_y: i32,
    pub end_x: i32,
    pub end_y: i32,
    pub button: Option<String>,
    pub duration_ms: Option<u64>,
    pub display_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FocusWindowParams {
    pub window_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LaunchAppParams {
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    pub cwd: Option<String>,
    pub env: Option<HashMap<String, String>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ActionResult {
    pub completed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<Value>,
}

impl ActionResult {
    pub fn completed() -> Self {
        Self {
            completed: true,
            details: None,
        }
    }

    pub fn with_details(details: Value) -> Self {
        Self {
            completed: true,
            details: Some(details),
        }
    }
}

/// Async runtime boundary implemented by live session adapters and test fakes.
pub trait RuntimeBackend: Send + Sync {
    fn get_info(&self) -> BackendFuture<'_, RuntimeInfo>;
    fn get_capabilities(&self) -> BackendFuture<'_, CapabilityMatrix>;
    fn list_displays(&self) -> BackendFuture<'_, Vec<DisplayGeometry>>;
    fn capture_screen(&self, params: CaptureScreenParams) -> BackendFuture<'_, ScreenCaptureData>;
    fn get_windows(&self) -> BackendFuture<'_, Vec<WindowInfo>>;
    fn get_accessibility_tree(
        &self,
        params: AccessibilityTreeParams,
    ) -> BackendFuture<'_, Vec<AccessibilityNode>>;
    fn click_element(&self, params: ClickElementParams) -> BackendFuture<'_, ActionResult>;
    fn click(&self, params: ClickParams) -> BackendFuture<'_, ActionResult>;
    fn move_mouse(&self, params: MoveMouseParams) -> BackendFuture<'_, ActionResult>;
    fn type_text(&self, params: TypeTextParams) -> BackendFuture<'_, ActionResult>;
    fn press_key(&self, params: PressKeyParams) -> BackendFuture<'_, ActionResult>;
    fn scroll(&self, params: ScrollParams) -> BackendFuture<'_, ActionResult>;
    fn drag(&self, params: DragParams) -> BackendFuture<'_, ActionResult>;
    fn focus_window(&self, params: FocusWindowParams) -> BackendFuture<'_, ActionResult>;
    fn launch_app(&self, params: LaunchAppParams) -> BackendFuture<'_, ActionResult>;
}

#[derive(Debug, Clone)]
pub struct FakeRuntimeBackend {
    session: LinuxSession,
    version: String,
    matrix: CapabilityMatrix,
    displays: Vec<DisplayGeometry>,
    windows: Vec<WindowInfo>,
    accessibility_tree: Vec<AccessibilityNode>,
    delay: Option<Duration>,
}

impl FakeRuntimeBackend {
    pub fn new(
        session: LinuxSession,
        desktop: impl Into<String>,
        capabilities: Capabilities,
    ) -> Self {
        let matrix = CapabilityMatrix::from_session(session, desktop, capabilities);
        Self {
            session,
            version: env!("CARGO_PKG_VERSION").to_string(),
            matrix,
            displays: vec![DisplayGeometry {
                id: "DP-1".to_string(),
                name: "Primary".to_string(),
                origin_x: 0,
                origin_y: 0,
                width: 1920,
                height: 1080,
                scale_factor: 1.0,
                rotation: 0,
                is_primary: true,
            }],
            windows: vec![WindowInfo {
                id: "win_1".to_string(),
                title: "Terminal".to_string(),
                app_name: "gnome-terminal".to_string(),
                pid: Some(1000),
                bounds: Rectangle {
                    x: 0,
                    y: 0,
                    width: 800,
                    height: 600,
                },
                focused: true,
                minimized: Some(false),
                display_id: Some("DP-1".to_string()),
            }],
            accessibility_tree: vec![AccessibilityNode {
                id: "el_0".to_string(),
                role: "frame".to_string(),
                name: Some("Terminal".to_string()),
                value: None,
                bounds: Some(Rectangle {
                    x: 0,
                    y: 0,
                    width: 800,
                    height: 600,
                }),
                actions: vec!["activate".to_string()],
                focused: Some(true),
                enabled: Some(true),
                children: None,
            }],
            delay: None,
        }
    }

    pub fn with_displays(mut self, displays: Vec<DisplayGeometry>) -> Self {
        self.displays = displays;
        self
    }

    pub fn with_windows(mut self, windows: Vec<WindowInfo>) -> Self {
        self.windows = windows;
        self
    }

    pub fn with_accessibility_tree(mut self, tree: Vec<AccessibilityNode>) -> Self {
        self.accessibility_tree = tree;
        self
    }

    pub fn with_delay(mut self, delay: Duration) -> Self {
        self.delay = Some(delay);
        self
    }

    async fn maybe_delay(&self) {
        if let Some(delay) = self.delay {
            tokio::time::sleep(delay).await;
        }
    }

    fn require_capability(&self, enabled: bool, capability: &str) -> Result<(), RpcError> {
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

impl RuntimeBackend for FakeRuntimeBackend {
    fn get_info(&self) -> BackendFuture<'_, RuntimeInfo> {
        Box::pin(async move {
            self.maybe_delay().await;
            Ok(RuntimeInfo {
                platform: self.matrix.platform.clone(),
                session_type: self.matrix.session_type.clone(),
                desktop: self.matrix.desktop.clone(),
                session: self.session,
                version: self.version.clone(),
                capabilities: self.matrix.capabilities,
            })
        })
    }

    fn get_capabilities(&self) -> BackendFuture<'_, CapabilityMatrix> {
        Box::pin(async move {
            self.maybe_delay().await;
            Ok(self.matrix.clone())
        })
    }

    fn list_displays(&self) -> BackendFuture<'_, Vec<DisplayGeometry>> {
        Box::pin(async move {
            self.maybe_delay().await;
            Ok(self.displays.clone())
        })
    }

    fn capture_screen(&self, params: CaptureScreenParams) -> BackendFuture<'_, ScreenCaptureData> {
        Box::pin(async move {
            self.maybe_delay().await;
            self.require_capability(self.matrix.capabilities.screen_capture, "screen_capture")?;
            let mime_type = match params.format.as_deref() {
                None | Some("jpeg") => "image/jpeg",
                Some("png") => "image/png",
                Some(other) => {
                    return Err(RpcError::invalid_argument(format!(
                        "unsupported screenshot format '{other}'"
                    )))
                }
            };
            let display = self.displays.first();
            Ok(ScreenCaptureData {
                screenshot_id: "fake_shot_1".to_string(),
                image_data: "AQID".to_string(),
                mime_type: mime_type.to_string(),
                width: display.map(|d| d.width).unwrap_or(1920),
                height: display.map(|d| d.height).unwrap_or(1080),
                display_id: params
                    .display_id
                    .or_else(|| display.map(|d| d.id.clone())),
            })
        })
    }

    fn get_windows(&self) -> BackendFuture<'_, Vec<WindowInfo>> {
        Box::pin(async move {
            self.maybe_delay().await;
            self.require_capability(
                self.matrix.capabilities.window_management,
                "window_management",
            )?;
            Ok(self.windows.clone())
        })
    }

    fn get_accessibility_tree(
        &self,
        _params: AccessibilityTreeParams,
    ) -> BackendFuture<'_, Vec<AccessibilityNode>> {
        Box::pin(async move {
            self.maybe_delay().await;
            self.require_capability(self.matrix.capabilities.accessibility, "accessibility")?;
            Ok(self.accessibility_tree.clone())
        })
    }

    fn click_element(&self, params: ClickElementParams) -> BackendFuture<'_, ActionResult> {
        Box::pin(async move {
            self.maybe_delay().await;
            self.require_capability(self.matrix.capabilities.accessibility, "accessibility")?;
            if params.element_id.is_empty() {
                return Err(RpcError::invalid_argument("element_id must not be empty"));
            }
            if !matches!(params.action.as_str(), "invoke" | "select" | "toggle") {
                return Err(RpcError::invalid_argument(format!(
                    "unsupported element action '{}'",
                    params.action
                )));
            }
            Ok(ActionResult::with_details(
                json!({ "element_id": params.element_id, "action": params.action }),
            ))
        })
    }

    fn click(&self, params: ClickParams) -> BackendFuture<'_, ActionResult> {
        Box::pin(async move {
            self.maybe_delay().await;
            self.require_capability(self.matrix.capabilities.mouse_input, "mouse_input")?;
            let button = params.button.unwrap_or_else(|| "left".to_string());
            if !matches!(button.as_str(), "left" | "right" | "middle") {
                return Err(RpcError::invalid_argument(format!(
                    "unsupported mouse button '{button}'"
                )));
            }
            Ok(ActionResult::with_details(json!({
                "x": params.x,
                "y": params.y,
                "button": button,
                "click_count": params.click_count.unwrap_or(1)
            })))
        })
    }

    fn move_mouse(&self, params: MoveMouseParams) -> BackendFuture<'_, ActionResult> {
        Box::pin(async move {
            self.maybe_delay().await;
            self.require_capability(self.matrix.capabilities.mouse_input, "mouse_input")?;
            Ok(ActionResult::with_details(
                json!({ "x": params.x, "y": params.y }),
            ))
        })
    }

    fn type_text(&self, params: TypeTextParams) -> BackendFuture<'_, ActionResult> {
        Box::pin(async move {
            self.maybe_delay().await;
            self.require_capability(self.matrix.capabilities.keyboard_input, "keyboard_input")?;
            Ok(ActionResult::with_details(
                json!({ "length": params.text.len() }),
            ))
        })
    }

    fn press_key(&self, params: PressKeyParams) -> BackendFuture<'_, ActionResult> {
        Box::pin(async move {
            self.maybe_delay().await;
            self.require_capability(self.matrix.capabilities.keyboard_input, "keyboard_input")?;
            if params.keys.is_empty() || params.keys.len() > 4 {
                return Err(RpcError::invalid_argument(
                    "keys must contain between 1 and 4 entries",
                ));
            }
            Ok(ActionResult::with_details(json!({ "keys": params.keys })))
        })
    }

    fn scroll(&self, params: ScrollParams) -> BackendFuture<'_, ActionResult> {
        Box::pin(async move {
            self.maybe_delay().await;
            self.require_capability(self.matrix.capabilities.mouse_input, "mouse_input")?;
            if !matches!(params.direction.as_str(), "up" | "down" | "left" | "right") {
                return Err(RpcError::invalid_argument(format!(
                    "unsupported scroll direction '{}'",
                    params.direction
                )));
            }
            if !(1..=20).contains(&params.amount) {
                return Err(RpcError::invalid_argument(
                    "scroll amount must be between 1 and 20",
                ));
            }
            Ok(ActionResult::with_details(json!({
                "direction": params.direction,
                "amount": params.amount
            })))
        })
    }

    fn drag(&self, params: DragParams) -> BackendFuture<'_, ActionResult> {
        Box::pin(async move {
            self.maybe_delay().await;
            self.require_capability(self.matrix.capabilities.drag_and_drop, "drag_and_drop")?;
            Ok(ActionResult::with_details(json!({
                "start_x": params.start_x,
                "start_y": params.start_y,
                "end_x": params.end_x,
                "end_y": params.end_y
            })))
        })
    }

    fn focus_window(&self, params: FocusWindowParams) -> BackendFuture<'_, ActionResult> {
        Box::pin(async move {
            self.maybe_delay().await;
            self.require_capability(
                self.matrix.capabilities.window_management,
                "window_management",
            )?;
            if params.window_id.is_empty() {
                return Err(RpcError::invalid_argument("window_id must not be empty"));
            }
            Ok(ActionResult::with_details(
                json!({ "window_id": params.window_id }),
            ))
        })
    }

    fn launch_app(&self, params: LaunchAppParams) -> BackendFuture<'_, ActionResult> {
        Box::pin(async move {
            self.maybe_delay().await;
            if params.command.is_empty() {
                return Err(RpcError::invalid_argument("command must not be empty"));
            }
            Ok(ActionResult::with_details(
                json!({ "command": params.command }),
            ))
        })
    }
}

/// Default `--serve` backend exposing live session probe info until live adapters are wired.
#[derive(Debug, Clone)]
pub struct ProbedFallbackBackend {
    probe: SessionProbe,
    matrix: CapabilityMatrix,
    version: String,
}

impl ProbedFallbackBackend {
    pub fn from_probe(probe: SessionProbe) -> Self {
        let matrix = probe.capability_matrix();
        Self {
            probe,
            matrix,
            version: env!("CARGO_PKG_VERSION").to_string(),
        }
    }

    pub async fn detect() -> Self {
        Self::from_probe(detect_session().await)
    }

    fn unavailable(&self, operation: &str) -> RpcError {
        RpcError::capability_unavailable(format!(
            "{operation} is not wired for {} ({}) in this runtime build",
            self.probe.desktop, self.probe.session_type
        ))
    }
}

impl RuntimeBackend for ProbedFallbackBackend {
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
        Box::pin(async move { Err(self.unavailable("screen.list_displays")) })
    }

    fn capture_screen(&self, _params: CaptureScreenParams) -> BackendFuture<'_, ScreenCaptureData> {
        Box::pin(async move { Err(self.unavailable("computer.screenshot")) })
    }

    fn get_windows(&self) -> BackendFuture<'_, Vec<WindowInfo>> {
        Box::pin(async move { Err(self.unavailable("window.list")) })
    }

    fn get_accessibility_tree(
        &self,
        _params: AccessibilityTreeParams,
    ) -> BackendFuture<'_, Vec<AccessibilityNode>> {
        Box::pin(async move { Err(self.unavailable("accessibility.get_tree")) })
    }

    fn click_element(&self, _params: ClickElementParams) -> BackendFuture<'_, ActionResult> {
        Box::pin(async move { Err(self.unavailable("accessibility.click_element")) })
    }

    fn click(&self, _params: ClickParams) -> BackendFuture<'_, ActionResult> {
        Box::pin(async move { Err(self.unavailable("computer.click")) })
    }

    fn move_mouse(&self, _params: MoveMouseParams) -> BackendFuture<'_, ActionResult> {
        Box::pin(async move { Err(self.unavailable("computer.move_mouse")) })
    }

    fn type_text(&self, _params: TypeTextParams) -> BackendFuture<'_, ActionResult> {
        Box::pin(async move { Err(self.unavailable("computer.type_text")) })
    }

    fn press_key(&self, _params: PressKeyParams) -> BackendFuture<'_, ActionResult> {
        Box::pin(async move { Err(self.unavailable("computer.press_key")) })
    }

    fn scroll(&self, _params: ScrollParams) -> BackendFuture<'_, ActionResult> {
        Box::pin(async move { Err(self.unavailable("computer.scroll")) })
    }

    fn drag(&self, _params: DragParams) -> BackendFuture<'_, ActionResult> {
        Box::pin(async move { Err(self.unavailable("computer.drag")) })
    }

    fn focus_window(&self, _params: FocusWindowParams) -> BackendFuture<'_, ActionResult> {
        Box::pin(async move { Err(self.unavailable("window.focus")) })
    }

    fn launch_app(&self, _params: LaunchAppParams) -> BackendFuture<'_, ActionResult> {
        Box::pin(async move { Err(self.unavailable("process.launch")) })
    }
}

/// Select the live `RuntimeBackend` implementation for the detected session.
pub fn live_backend_from_probe(probe: SessionProbe) -> Arc<dyn RuntimeBackend> {
    match probe.session {
        LinuxSession::GnomeWayland => Arc::new(GnomeWaylandBackend::from_probe(probe)),
        // KDE Plasma, Hyprland, and other Wayland compositors share XDG Portal + PipeWire + AT-SPI2.
        LinuxSession::HyprlandWayland | LinuxSession::OtherWayland if probe.portal_available => {
            Arc::new(GnomeWaylandBackend::from_probe(probe))
        }
        _ => Arc::new(ProbedFallbackBackend::from_probe(probe)),
    }
}
