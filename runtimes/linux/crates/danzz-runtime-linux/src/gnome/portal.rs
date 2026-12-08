use crate::backend::{
    ActionResult, CaptureScreenParams, ClickParams, DragParams, MoveMouseParams, PressKeyParams,
    ScrollParams, TypeTextParams,
};
use crate::gnome::pipewire_capture::PipeWireStreamHandle;
use ashpd::desktop::remote_desktop::{
    Axis, DeviceType, KeyState, NotifyPointerAxisOptions, RemoteDesktop, SelectDevicesOptions,
};
use ashpd::desktop::screencast::{
    CursorMode, Screencast, SelectSourcesOptions, SourceType, Stream as PortalStream,
};
use ashpd::desktop::{PersistMode, ResponseError, Session};
use ashpd::{Error as AshpdError, PortalError};
use base64::Engine as _;
use danzz_runtime_proto::{clamp_display_point, DisplayGeometry, RpcError, ScreenCaptureData};
use image::ImageFormat;
use serde_json::json;
use std::collections::{BTreeSet, HashMap};
use std::fs::OpenOptions;
use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Mutex;
use zbus::OwnedVariant;

const EVDEV_BTN_LEFT: i32 = 0x110;
const EVDEV_BTN_RIGHT: i32 = 0x111;
const EVDEV_BTN_MIDDLE: i32 = 0x112;
const CAPTURE_FRAME_TIMEOUT: Duration = Duration::from_secs(5);

struct StreamBinding {
    display: DisplayGeometry,
    node_id: u32,
    capture: Option<PipeWireStreamHandle>,
}

struct PortalSessionState {
    remote_desktop: RemoteDesktop,
    screencast: Screencast,
    session: Session<RemoteDesktop>,
    cursor_mode: CursorMode,
    streams: Vec<StreamBinding>,
}

pub struct PortalController {
    state: Mutex<Option<PortalSessionState>>,
    shot_counter: AtomicU64,
}

impl Default for PortalController {
    fn default() -> Self {
        Self::new()
    }
}

impl PortalController {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(None),
            shot_counter: AtomicU64::new(0),
        }
    }

    pub async fn list_displays(&self) -> Result<Vec<DisplayGeometry>, RpcError> {
        if let Some(displays) = query_mutter_displays().await {
            if !displays.is_empty() {
                return Ok(displays.into_iter().map(|d| d.geometry).collect());
            }
        }
        let mut guard = self.state.lock().await;
        let session = ensure_portal_session(&mut guard, CursorMode::EMBEDDED).await?;
        Ok(session.streams.iter().map(|s| s.display.clone()).collect())
    }

    pub async fn capture_screen(
        &self,
        params: CaptureScreenParams,
    ) -> Result<ScreenCaptureData, RpcError> {
        if params.window_id.is_some() {
            return Err(RpcError::capability_unavailable(
                "window_id capture is not supported by the GNOME Wayland ScreenCast portal",
            ));
        }

        let format = match params.format.as_deref() {
            None | Some("jpeg") => (ImageFormat::Jpeg, "image/jpeg"),
            Some("png") => (ImageFormat::Png, "image/png"),
            Some(other) => {
                return Err(RpcError::invalid_argument(format!(
                    "unsupported screenshot format '{other}'"
                )));
            }
        };
        let quality = params.quality.unwrap_or(80);
        if !(30..=100).contains(&quality) {
            return Err(RpcError::invalid_argument(
                "screenshot quality must be between 30 and 100",
            ));
        }
        if let Some(mw) = params.max_width {
            if !(160..=3840).contains(&mw) {
                return Err(RpcError::invalid_argument(
                    "screenshot max_width must be between 160 and 3840",
                ));
            }
        }

        let requested_cursor = if params.include_cursor == Some(false) {
            CursorMode::HIDDEN
        } else {
            CursorMode::EMBEDDED
        };

        let mut guard = self.state.lock().await;
        let session = ensure_portal_session(&mut guard, requested_cursor).await?;
        validate_session_cursor_mode(session.cursor_mode, params.include_cursor)?;
        let idx = select_stream_index(&session.streams, params.display_id.as_deref())?;

        if session.streams[idx].capture.is_none() {
            let fd_res = session
                .screencast
                .open_pipe_wire_remote(&session.session, Default::default())
                .await;
            let fd = match fd_res {
                Ok(fd) => fd,
                Err(err) => return Err(map_session_ashpd_error(&mut guard, err)),
            };
            let node_id = session.streams[idx].node_id;
            session.streams[idx].capture = Some(PipeWireStreamHandle::spawn(fd, node_id)?);
        }

        let (grab_res, errored, display_id) = {
            let stream = &session.streams[idx];
            let capture = stream
                .capture
                .as_ref()
                .ok_or_else(|| RpcError::internal_error("PipeWire stream handle missing"))?;
            let local_redact: Vec<danzz_runtime_proto::Rectangle> = params
                .redact_rects
                .as_deref()
                .unwrap_or(&[])
                .iter()
                .map(|r| danzz_runtime_proto::Rectangle {
                    x: r.x.saturating_sub(stream.display.origin_x),
                    y: r.y.saturating_sub(stream.display.origin_y),
                    width: r.width,
                    height: r.height,
                })
                .collect();
            let res = capture
                .grab_encoded_scaled(
                    format.0,
                    quality,
                    params.max_width,
                    if local_redact.is_empty() {
                        None
                    } else {
                        Some(&local_redact)
                    },
                    CAPTURE_FRAME_TIMEOUT,
                )
                .await;
            (res, capture.is_errored(), stream.display.id.clone())
        };

        let (encoded, rect) = match grab_res {
            Ok(frame) => frame,
            Err(err) => {
                if errored || err.code == danzz_runtime_proto::ErrorCode::InternalError {
                    if let Some(session_mut) = guard.as_mut() {
                        if let Some(binding) = session_mut.streams.get_mut(idx) {
                            binding.capture = None;
                        }
                    }
                }
                if errored {
                    // Fatal PipeWire stream error indicates the stream/session died or was revoked.
                    *guard = None;
                }
                return Err(err);
            }
        };

        let shot_id = self.shot_counter.fetch_add(1, Ordering::Relaxed) + 1;
        Ok(ScreenCaptureData {
            screenshot_id: format!("shot_{shot_id}"),
            image_data: base64::engine::general_purpose::STANDARD.encode(&encoded),
            mime_type: format.1.to_string(),
            width: rect.width,
            height: rect.height,
            display_id: Some(display_id),
        })
    }

    pub async fn click(&self, params: ClickParams) -> Result<ActionResult, RpcError> {
        let button_name = params.button.as_deref().unwrap_or("left");
        let button_code = mouse_button_code(button_name)?;
        let click_count = params.click_count.unwrap_or(1);
        if !(1..=3).contains(&click_count) {
            return Err(RpcError::invalid_argument(
                "click_count must be between 1 and 3",
            ));
        }

        let mut guard = self.state.lock().await;
        let session = ensure_portal_session(&mut guard, CursorMode::EMBEDDED).await?;
        let (node_id, sx, sy) = resolve_stream_point(
            &session.streams,
            params.display_id.as_deref(),
            params.x,
            params.y,
        )?;
        let res: Result<(), AshpdError> = async {
            session
                .remote_desktop
                .notify_pointer_motion_absolute(
                    &session.session,
                    node_id,
                    sx,
                    sy,
                    Default::default(),
                )
                .await?;

            for i in 0..click_count {
                if i > 0 {
                    tokio::time::sleep(Duration::from_millis(25)).await;
                }
                session
                    .remote_desktop
                    .notify_pointer_button(
                        &session.session,
                        button_code,
                        KeyState::Pressed,
                        Default::default(),
                    )
                    .await?;
                tokio::time::sleep(Duration::from_millis(15)).await;
                session
                    .remote_desktop
                    .notify_pointer_button(
                        &session.session,
                        button_code,
                        KeyState::Released,
                        Default::default(),
                    )
                    .await?;
            }
            Ok(())
        }
        .await;
        res.map_err(|err| map_session_ashpd_error(&mut guard, err))?;

        Ok(ActionResult::with_details(json!({
            "x": params.x,
            "y": params.y,
            "button": button_name,
            "click_count": click_count
        })))
    }

    pub async fn move_mouse(&self, params: MoveMouseParams) -> Result<ActionResult, RpcError> {
        let mut guard = self.state.lock().await;
        let session = ensure_portal_session(&mut guard, CursorMode::EMBEDDED).await?;
        let (node_id, sx, sy) = resolve_stream_point(
            &session.streams,
            params.display_id.as_deref(),
            params.x,
            params.y,
        )?;
        let res: Result<(), AshpdError> = session
            .remote_desktop
            .notify_pointer_motion_absolute(&session.session, node_id, sx, sy, Default::default())
            .await;
        res.map_err(|err| map_session_ashpd_error(&mut guard, err))?;

        Ok(ActionResult::with_details(json!({
            "x": params.x,
            "y": params.y
        })))
    }

    pub async fn type_text(&self, params: TypeTextParams) -> Result<ActionResult, RpcError> {
        let mut keysyms = Vec::with_capacity(params.text.chars().count());
        for ch in params.text.chars() {
            keysyms.push(char_to_keysym(ch)?);
        }

        let mut guard = self.state.lock().await;
        let session = ensure_portal_session(&mut guard, CursorMode::EMBEDDED).await?;
        let res: Result<(), AshpdError> = async {
            for keysym in keysyms {
                session
                    .remote_desktop
                    .notify_keyboard_keysym(
                        &session.session,
                        keysym,
                        KeyState::Pressed,
                        Default::default(),
                    )
                    .await?;
                session
                    .remote_desktop
                    .notify_keyboard_keysym(
                        &session.session,
                        keysym,
                        KeyState::Released,
                        Default::default(),
                    )
                    .await?;
            }
            Ok(())
        }
        .await;
        res.map_err(|err| map_session_ashpd_error(&mut guard, err))?;

        // Never include raw text in details because params.sensitive may be set.
        Ok(ActionResult::with_details(json!({
            "length": params.text.len()
        })))
    }

    pub async fn press_key(&self, params: PressKeyParams) -> Result<ActionResult, RpcError> {
        if params.keys.is_empty() || params.keys.len() > 4 {
            return Err(RpcError::invalid_argument(
                "keys must contain between 1 and 4 entries",
            ));
        }

        let mut keysyms = Vec::with_capacity(params.keys.len());
        for key in &params.keys {
            keysyms.push(key_name_to_keysym(key)?);
        }

        let mut guard = self.state.lock().await;
        let session = ensure_portal_session(&mut guard, CursorMode::EMBEDDED).await?;
        let res: Result<(), AshpdError> = async {
            for &keysym in &keysyms {
                session
                    .remote_desktop
                    .notify_keyboard_keysym(
                        &session.session,
                        keysym,
                        KeyState::Pressed,
                        Default::default(),
                    )
                    .await?;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
            for &keysym in keysyms.iter().rev() {
                session
                    .remote_desktop
                    .notify_keyboard_keysym(
                        &session.session,
                        keysym,
                        KeyState::Released,
                        Default::default(),
                    )
                    .await?;
            }
            Ok(())
        }
        .await;
        res.map_err(|err| map_session_ashpd_error(&mut guard, err))?;

        Ok(ActionResult::with_details(json!({ "keys": params.keys })))
    }

    pub async fn scroll(&self, params: ScrollParams) -> Result<ActionResult, RpcError> {
        if !(1..=20).contains(&params.amount) {
            return Err(RpcError::invalid_argument(
                "scroll amount must be between 1 and 20",
            ));
        }
        let (axis, steps) = match params.direction.as_str() {
            "up" => (Axis::Vertical, -(params.amount as i32)),
            "down" => (Axis::Vertical, params.amount as i32),
            "left" => (Axis::Horizontal, -(params.amount as i32)),
            "right" => (Axis::Horizontal, params.amount as i32),
            other => {
                return Err(RpcError::invalid_argument(format!(
                    "unsupported scroll direction '{other}'"
                )));
            }
        };
        let move_coords = match (params.x, params.y) {
            (Some(x), Some(y)) => Some((x, y)),
            (None, None) => None,
            _ => {
                return Err(RpcError::invalid_argument(
                    "scroll x and y coordinates must either both be provided or both omitted",
                ));
            }
        };

        let mut guard = self.state.lock().await;
        let session = ensure_portal_session(&mut guard, CursorMode::EMBEDDED).await?;
        let move_target = if let Some((x, y)) = move_coords {
            Some(resolve_stream_point(
                &session.streams,
                params.display_id.as_deref(),
                x,
                y,
            )?)
        } else {
            None
        };
        let res: Result<(), AshpdError> = async {
            if let Some((node_id, sx, sy)) = move_target {
                session
                    .remote_desktop
                    .notify_pointer_motion_absolute(
                        &session.session,
                        node_id,
                        sx,
                        sy,
                        Default::default(),
                    )
                    .await?;
            }

            if let Err(err) = session
                .remote_desktop
                .notify_pointer_axis_discrete(&session.session, axis, steps, Default::default())
                .await
            {
                // Fall back to smooth axis events if discrete axis calls are rejected by the portal.
                let (dx, dy) = match axis {
                    Axis::Vertical => (0.0, f64::from(steps) * 15.0),
                    Axis::Horizontal => (f64::from(steps) * 15.0, 0.0),
                };
                session
                    .remote_desktop
                    .notify_pointer_axis(
                        &session.session,
                        dx,
                        dy,
                        NotifyPointerAxisOptions::default().set_finish(true),
                    )
                    .await
                    .map_err(|_| err)?;
            }
            Ok(())
        }
        .await;
        res.map_err(|err| map_session_ashpd_error(&mut guard, err))?;

        Ok(ActionResult::with_details(json!({
            "direction": params.direction,
            "amount": params.amount
        })))
    }

    pub async fn drag(&self, params: DragParams) -> Result<ActionResult, RpcError> {
        let button_name = params.button.as_deref().unwrap_or("left");
        let button_code = mouse_button_code(button_name)?;
        let duration_ms = params.duration_ms.unwrap_or(250);
        if !(50..=5000).contains(&duration_ms) {
            return Err(RpcError::invalid_argument(
                "duration_ms must be between 50 and 5000",
            ));
        }

        let mut guard = self.state.lock().await;
        let session = ensure_portal_session(&mut guard, CursorMode::EMBEDDED).await?;

        let (start_node, start_sx, start_sy) = resolve_stream_point(
            &session.streams,
            params.display_id.as_deref(),
            params.start_x,
            params.start_y,
        )?;
        let (end_node, end_sx, end_sy) = resolve_stream_point(
            &session.streams,
            params.display_id.as_deref(),
            params.end_x,
            params.end_y,
        )?;

        let res: Result<(), AshpdError> = async {
            session
                .remote_desktop
                .notify_pointer_motion_absolute(
                    &session.session,
                    start_node,
                    start_sx,
                    start_sy,
                    Default::default(),
                )
                .await?;
            session
                .remote_desktop
                .notify_pointer_button(
                    &session.session,
                    button_code,
                    KeyState::Pressed,
                    Default::default(),
                )
                .await?;

            let steps = (duration_ms / 16).clamp(4, 30);
            let step_delay = Duration::from_millis(duration_ms / steps);
            for step in 1..=steps {
                tokio::time::sleep(step_delay).await;
                let t = step as f64 / steps as f64;
                if start_node == end_node {
                    let ix = start_sx + (end_sx - start_sx) * t;
                    let iy = start_sy + (end_sy - start_sy) * t;
                    session
                        .remote_desktop
                        .notify_pointer_motion_absolute(
                            &session.session,
                            start_node,
                            ix,
                            iy,
                            Default::default(),
                        )
                        .await?;
                } else if step == steps {
                    session
                        .remote_desktop
                        .notify_pointer_motion_absolute(
                            &session.session,
                            end_node,
                            end_sx,
                            end_sy,
                            Default::default(),
                        )
                        .await?;
                }
            }

            session
                .remote_desktop
                .notify_pointer_button(
                    &session.session,
                    button_code,
                    KeyState::Released,
                    Default::default(),
                )
                .await?;
            Ok(())
        }
        .await;
        res.map_err(|err| map_session_ashpd_error(&mut guard, err))?;

        Ok(ActionResult::with_details(json!({
            "start_x": params.start_x,
            "start_y": params.start_y,
            "end_x": params.end_x,
            "end_y": params.end_y
        })))
    }
}

fn mouse_button_code(button: &str) -> Result<i32, RpcError> {
    match button {
        "left" => Ok(EVDEV_BTN_LEFT),
        "right" => Ok(EVDEV_BTN_RIGHT),
        "middle" => Ok(EVDEV_BTN_MIDDLE),
        other => Err(RpcError::invalid_argument(format!(
            "unsupported mouse button '{other}'"
        ))),
    }
}

fn format_unshared_display_error<'a>(
    requested: &str,
    available_ids: impl Iterator<Item = &'a str>,
) -> RpcError {
    let available: Vec<&str> = available_ids.collect();
    let list = if available.is_empty() {
        "none".to_string()
    } else {
        available.join(", ")
    };
    RpcError::invalid_argument(format!(
        "display_id '{requested}' is not shared in the active portal session (shared displays: {list})"
    ))
}

/// Validate `(x, y)` against active display bounds and return the target display and stream-local logical coordinates.
pub fn resolve_display_point<'a>(
    displays: &'a [DisplayGeometry],
    display_id: Option<&str>,
    x: i32,
    y: i32,
) -> Result<(&'a DisplayGeometry, f64, f64), RpcError> {
    if displays.is_empty() {
        return Err(RpcError::out_of_bounds("no active displays available"));
    }

    let (display, resolved_x, resolved_y) = if let Some(id) = display_id {
        let found = displays
            .iter()
            .find(|d| d.id == id)
            .ok_or_else(|| format_unshared_display_error(id, displays.iter().map(|d| d.id.as_str())))?;
        if clamp_display_point(found, x, y).is_ok() {
            (found, x, y)
        } else {
            // Interpret display-local screenshot coordinates when display_id is explicitly provided.
            let local_w = i32::try_from(found.width).unwrap_or(i32::MAX);
            let local_h = i32::try_from(found.height).unwrap_or(i32::MAX);
            if x >= 0 && x < local_w && y >= 0 && y < local_h {
                let gx = found.origin_x.saturating_add(x);
                let gy = found.origin_y.saturating_add(y);
                clamp_display_point(found, gx, gy)?;
                (found, gx, gy)
            } else {
                clamp_display_point(found, x, y)?;
                (found, x, y)
            }
        }
    } else if let Some(found) = displays
        .iter()
        .find(|d| clamp_display_point(d, x, y).is_ok())
    {
        (found, x, y)
    } else {
        let fallback = displays
            .iter()
            .find(|d| d.is_primary)
            .unwrap_or(&displays[0]);
        clamp_display_point(fallback, x, y)?;
        (fallback, x, y)
    };

    let stream_x = f64::from(resolved_x - display.origin_x) / display.scale_factor;
    let stream_y = f64::from(resolved_y - display.origin_y) / display.scale_factor;
    Ok((display, stream_x, stream_y))
}

fn resolve_stream_point(
    streams: &[StreamBinding],
    display_id: Option<&str>,
    x: i32,
    y: i32,
) -> Result<(u32, f64, f64), RpcError> {
    let displays: Vec<DisplayGeometry> = streams.iter().map(|s| s.display.clone()).collect();
    let (chosen, sx, sy) = resolve_display_point(&displays, display_id, x, y)?;
    let node_id = streams
        .iter()
        .find(|s| s.display.id == chosen.id)
        .map(|s| s.node_id)
        .ok_or_else(|| RpcError::internal_error("matched display missing PipeWire stream"))?;
    Ok((node_id, sx, sy))
}

fn select_stream_index(
    streams: &[StreamBinding],
    display_id: Option<&str>,
) -> Result<usize, RpcError> {
    if streams.is_empty() {
        return Err(RpcError::capability_unavailable(
            "portal ScreenCast session returned no active streams",
        ));
    }
    if let Some(id) = display_id {
        return streams
            .iter()
            .position(|s| s.display.id == id)
            .ok_or_else(|| {
                format_unshared_display_error(id, streams.iter().map(|s| s.display.id.as_str()))
            });
    }
    Ok(streams
        .iter()
        .position(|s| s.display.is_primary)
        .unwrap_or(0))
}

pub fn char_to_keysym(ch: char) -> Result<i32, RpcError> {
    match ch {
        '\n' | '\r' => Ok(0xff0d),
        '\t' => Ok(0xff09),
        ' '..='~' => Ok(ch as i32),
        '\u{00a0}'..='\u{00ff}' => Ok(ch as i32),
        c if !c.is_control() => Ok(0x0100_0000 | (c as i32)),
        other => Err(RpcError::invalid_argument(format!(
            "unsupported control character U+{:04X}",
            other as u32
        ))),
    }
}

/// Map a key name (modifier, navigation key, function key, or single character) to an XKB keysym.
pub fn key_name_to_keysym(name: &str) -> Result<i32, RpcError> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err(RpcError::invalid_argument("key name must not be empty"));
    }

    if trimmed.chars().count() == 1 {
        if let Some(ch) = trimmed.chars().next() {
            return char_to_keysym(ch);
        }
    }

    let lower = trimmed.to_ascii_lowercase();
    let keysym = match lower.as_str() {
        "ctrl" | "control" | "lctrl" | "ctrl_l" | "control_l" => 0xffe3,
        "rctrl" | "ctrl_r" | "control_r" => 0xffe4,
        "shift" | "lshift" | "shift_l" => 0xffe1,
        "rshift" | "shift_r" => 0xffe2,
        "alt" | "lalt" | "alt_l" | "option" => 0xffe9,
        "ralt" | "alt_r" | "altgr" => 0xffea,
        "super" | "meta" | "win" | "cmd" | "command" | "lsuper" | "super_l" => 0xffeb,
        "rsuper" | "super_r" => 0xffec,
        "return" | "enter" | "kp_enter" => 0xff0d,
        "escape" | "esc" => 0xff1b,
        "tab" => 0xff09,
        "backspace" => 0xff08,
        "space" => 0x0020,
        "delete" | "del" => 0xffff,
        "insert" | "ins" => 0xff63,
        "home" => 0xff50,
        "end" => 0xff57,
        "pageup" | "page_up" | "prior" => 0xff55,
        "pagedown" | "page_down" | "next" => 0xff56,
        "left" | "arrowleft" => 0xff51,
        "up" | "arrowup" => 0xff52,
        "right" | "arrowright" => 0xff53,
        "down" | "arrowdown" => 0xff54,
        "capslock" | "caps_lock" => 0xffe5,
        "print" | "printscreen" | "print_screen" => 0xff61,
        "pause" => 0xff13,
        "menu" => 0xff67,
        _ => {
            if let Some(num) = lower.strip_prefix('f').and_then(|s| s.parse::<i32>().ok()) {
                if (1..=12).contains(&num) {
                    return Ok(0xffbe + (num - 1));
                }
            }
            return Err(RpcError::invalid_argument(format!(
                "unknown key name '{name}'"
            )));
        }
    };
    Ok(keysym)
}

/// Validate whether an active ScreenCast session's cursor mode satisfies `include_cursor`.
pub fn validate_cursor_mode_flag(
    active_cursor_hidden: bool,
    include_cursor: Option<bool>,
) -> Result<(), RpcError> {
    match (include_cursor, active_cursor_hidden) {
        (Some(false), false) => Err(RpcError::capability_unavailable(
            "active GNOME ScreenCast session embeds the cursor and cannot hide it",
        )),
        (Some(true), true) => Err(RpcError::capability_unavailable(
            "active GNOME ScreenCast session was started with the cursor hidden",
        )),
        _ => Ok(()),
    }
}

fn validate_session_cursor_mode(
    active: CursorMode,
    include_cursor: Option<bool>,
) -> Result<(), RpcError> {
    validate_cursor_mode_flag(active.contains(CursorMode::HIDDEN), include_cursor)
}

async fn ensure_portal_session(
    slot: &mut Option<PortalSessionState>,
    requested_cursor: CursorMode,
) -> Result<&mut PortalSessionState, RpcError> {
    if slot.is_none() {
        let initialized = Arc::new(init_portal_session(requested_cursor).await?);
        let state = Arc::try_unwrap(initialized).map_err(|_| {
            RpcError::internal_error("failed to unwrap newly initialized portal session")
        })?;
        *slot = Some(state);
    }
    slot.as_mut()
        .ok_or_else(|| RpcError::internal_error("portal session missing after initialization"))
}

async fn init_portal_session(requested_cursor: CursorMode) -> Result<PortalSessionState, RpcError> {
    let remote_desktop = RemoteDesktop::new().await.map_err(map_ashpd_error)?;
    let screencast = Screencast::new().await.map_err(map_ashpd_error)?;

    if requested_cursor == CursorMode::HIDDEN {
        let available = screencast
            .available_cursor_modes()
            .await
            .unwrap_or(CursorMode::EMBEDDED);
        if !available.contains(CursorMode::HIDDEN) {
            return Err(RpcError::capability_unavailable(
                "GNOME ScreenCast portal does not support CursorMode::HIDDEN",
            ));
        }
    }

    let session = remote_desktop
        .create_session(Default::default())
        .await
        .map_err(map_ashpd_error)?;

    let saved_token = load_restore_token();
    let mut device_opts = SelectDevicesOptions::default()
        .set_devices(DeviceType::KEYBOARD | DeviceType::POINTER)
        .set_persist_mode(PersistMode::ExplicitlyRevoked);
    if let Some(token) = saved_token.as_deref() {
        device_opts = device_opts.set_restore_token(token);
    }
    remote_desktop
        .select_devices(&session, device_opts)
        .await
        .map_err(map_ashpd_error)?;

    // Combined RemoteDesktop sessions persist via select_devices; persist_mode on select_sources returns InvalidArgument.
    let source_opts = SelectSourcesOptions::default()
        .set_cursor_mode(requested_cursor)
        .set_sources(SourceType::MONITOR)
        .set_multiple(true);
    screencast
        .select_sources(&session, source_opts)
        .await
        .map_err(map_ashpd_error)?;

    let response = remote_desktop
        .start(&session, None, Default::default())
        .await
        .map_err(map_ashpd_error)?
        .response()
        .map_err(map_ashpd_error)?;

    if let Some(new_token) = response.restore_token() {
        let _ = save_restore_token(new_token);
    }

    let mutter_displays = query_mutter_displays().await.unwrap_or_default();
    let streams = build_stream_bindings(response.streams(), &mutter_displays);
    if streams.is_empty() {
        return Err(RpcError::capability_unavailable(
            "portal ScreenCast session returned no monitor streams",
        ));
    }

    Ok(PortalSessionState {
        remote_desktop,
        screencast,
        session,
        cursor_mode: requested_cursor,
        streams,
    })
}

/// Pure portal stream metadata used for matching streams to displays.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PortalStreamInfo {
    pub node_id: u32,
    pub id: Option<String>,
    pub mapping_id: Option<String>,
    pub position: Option<(i32, i32)>,
    pub size: Option<(i32, i32)>,
}

impl From<&PortalStream> for PortalStreamInfo {
    fn from(stream: &PortalStream) -> Self {
        Self {
            node_id: stream.pipe_wire_node_id(),
            id: stream.id().map(ToOwned::to_owned),
            mapping_id: stream.mapping_id().map(ToOwned::to_owned),
            position: stream.position(),
            size: stream.size(),
        }
    }
}

#[derive(Debug, Clone)]
struct MatchCandidate<'a> {
    geometry: &'a DisplayGeometry,
    pos: (i32, i32),
    sizes: Vec<(i32, i32)>,
}

fn build_stream_bindings(
    portal_streams: &[PortalStream],
    mutter_displays: &[MutterDisplayMeta],
) -> Vec<StreamBinding> {
    let infos: Vec<PortalStreamInfo> = portal_streams.iter().map(PortalStreamInfo::from).collect();
    let candidates: Vec<MatchCandidate<'_>> = mutter_displays
        .iter()
        .map(|m| MatchCandidate {
            geometry: &m.geometry,
            pos: (m.compositor_x, m.compositor_y),
            sizes: vec![
                (m.compositor_w as i32, m.compositor_h as i32),
                effective_display_physical_size(&m.geometry),
            ],
        })
        .collect();
    let matched = match_streams_against_candidates(&infos, &candidates);
    infos
        .iter()
        .zip(matched)
        .map(|(info, display)| StreamBinding {
            display,
            node_id: info.node_id,
            capture: None,
        })
        .collect()
}

/// Match portal streams to display geometries using `mapping_id`, then stream position/size, then index.
pub fn match_streams_to_displays(
    streams: &[PortalStreamInfo],
    displays: &[DisplayGeometry],
) -> Vec<DisplayGeometry> {
    let candidates: Vec<MatchCandidate<'_>> = displays
        .iter()
        .map(|d| MatchCandidate {
            geometry: d,
            pos: (d.origin_x, d.origin_y),
            sizes: vec![
                effective_display_physical_size(d),
                effective_display_logical_size(d),
            ],
        })
        .collect();
    match_streams_against_candidates(streams, &candidates)
}

fn effective_display_logical_size(d: &DisplayGeometry) -> (i32, i32) {
    match d.rotation {
        90 | 270 => (d.height as i32, d.width as i32),
        _ => (d.width as i32, d.height as i32),
    }
}

fn effective_display_physical_size(d: &DisplayGeometry) -> (i32, i32) {
    let (lw, lh) = effective_display_logical_size(d);
    let pw = (f64::from(lw) * d.scale_factor).round().max(1.0) as i32;
    let ph = (f64::from(lh) * d.scale_factor).round().max(1.0) as i32;
    (pw, ph)
}

fn match_streams_against_candidates(
    streams: &[PortalStreamInfo],
    candidates: &[MatchCandidate<'_>],
) -> Vec<DisplayGeometry> {
    let mut used = vec![false; candidates.len()];
    let mut out = Vec::with_capacity(streams.len());

    for (idx, stream) in streams.iter().enumerate() {
        let pick = |predicate: &dyn Fn(&MatchCandidate<'_>) -> bool, used: &[bool]| -> Option<usize> {
            candidates
                .iter()
                .enumerate()
                .position(|(i, c)| !used[i] && predicate(c))
                .or_else(|| candidates.iter().position(predicate))
        };

        let matched_idx = stream
            .mapping_id
            .as_deref()
            .and_then(|mid| pick(&|c| c.geometry.id == mid, &used))
            .or_else(|| match (stream.position, stream.size) {
                (Some(pos), Some(sz)) => {
                    pick(&|c| c.pos == pos && c.sizes.contains(&sz), &used)
                }
                _ => None,
            })
            .or_else(|| {
                stream
                    .position
                    .and_then(|pos| pick(&|c| c.pos == pos, &used))
            })
            .or_else(|| {
                stream
                    .size
                    .and_then(|sz| pick(&|c| c.sizes.contains(&sz), &used))
            })
            .or_else(|| {
                if idx < candidates.len() && !used[idx] {
                    Some(idx)
                } else {
                    used.iter().position(|u| !*u).or_else(|| {
                        if idx < candidates.len() {
                            Some(idx)
                        } else {
                            None
                        }
                    })
                }
            });

        if let Some(c_idx) = matched_idx {
            used[c_idx] = true;
            out.push(candidates[c_idx].geometry.clone());
        } else {
            let (pos_x, pos_y) = stream.position.unwrap_or((0, 0));
            let (size_w, size_h) = stream.size.unwrap_or((1920, 1080));
            out.push(DisplayGeometry {
                id: stream
                    .id
                    .clone()
                    .unwrap_or_else(|| format!("stream_{}", stream.node_id)),
                name: format!("Monitor {}", idx + 1),
                origin_x: pos_x,
                origin_y: pos_y,
                width: size_w.max(1) as u32,
                height: size_h.max(1) as u32,
                scale_factor: 1.0,
                rotation: 0,
                is_primary: idx == 0,
            });
        }
    }

    out
}

/// Raw monitor layout entry extracted from `org.gnome.Mutter.DisplayConfig.GetCurrentState`.
#[derive(Debug, Clone, PartialEq)]
pub struct RawMutterDisplayInput {
    pub connector: String,
    pub phys_width: u32,
    pub phys_height: u32,
    pub x: i32,
    pub y: i32,
    pub scale: f64,
    pub transform: u32,
    pub is_primary: bool,
}

#[derive(Debug, Clone, PartialEq)]
struct MutterDisplayMeta {
    geometry: DisplayGeometry,
    compositor_x: i32,
    compositor_y: i32,
    compositor_w: u32,
    compositor_h: u32,
}

/// Compute `DisplayGeometry` entries for GNOME Mutter monitors under logical (`layout_mode == 1`)
/// or physical (`layout_mode == 2`) desktop coordinates without overlapping mixed-DPI bounds.
pub fn compute_mutter_displays(
    logical_layout: bool,
    monitors: &[RawMutterDisplayInput],
) -> Vec<DisplayGeometry> {
    compute_mutter_displays_with_meta(logical_layout, monitors)
        .into_iter()
        .map(|m| m.geometry)
        .collect()
}

fn compute_mutter_displays_with_meta(
    logical_layout: bool,
    monitors: &[RawMutterDisplayInput],
) -> Vec<MutterDisplayMeta> {
    struct Prepared<'a> {
        raw: &'a RawMutterDisplayInput,
        scale_factor: f64,
        rotation: u16,
        logical_w: u32,
        logical_h: u32,
        eff_lw: u32,
        eff_lh: u32,
        eff_pw: u32,
        eff_ph: u32,
    }

    let prepared: Vec<Prepared<'_>> = monitors
        .iter()
        .map(|m| {
            let scale_factor = if m.scale.is_finite() && m.scale > 0.0 {
                m.scale
            } else {
                1.0
            };
            let rotation = match m.transform % 4 {
                0 => 0,
                1 => 90,
                2 => 180,
                3 => 270,
                _ => 0,
            };
            let logical_w = (f64::from(m.phys_width) / scale_factor).round().max(1.0) as u32;
            let logical_h = (f64::from(m.phys_height) / scale_factor).round().max(1.0) as u32;
            let (eff_lw, eff_lh, eff_pw, eff_ph) = match rotation {
                90 | 270 => (logical_h, logical_w, m.phys_height, m.phys_width),
                _ => (logical_w, logical_h, m.phys_width, m.phys_height),
            };
            Prepared {
                raw: m,
                scale_factor,
                rotation,
                logical_w,
                logical_h,
                eff_lw,
                eff_lh,
                eff_pw,
                eff_ph,
            }
        })
        .collect();

    let (x_map, y_map) = if logical_layout {
        let x_spans: Vec<(i32, u32, u32)> = prepared
            .iter()
            .map(|p| (p.raw.x, p.eff_lw, p.eff_pw))
            .collect();
        let y_spans: Vec<(i32, u32, u32)> = prepared
            .iter()
            .map(|p| (p.raw.y, p.eff_lh, p.eff_ph))
            .collect();
        (map_logical_axis(&x_spans), map_logical_axis(&y_spans))
    } else {
        (HashMap::new(), HashMap::new())
    };

    prepared
        .into_iter()
        .map(|p| {
            let (origin_x, origin_y, compositor_w, compositor_h) = if logical_layout {
                (
                    *x_map.get(&p.raw.x).unwrap_or(&p.raw.x),
                    *y_map.get(&p.raw.y).unwrap_or(&p.raw.y),
                    p.eff_lw,
                    p.eff_lh,
                )
            } else {
                (p.raw.x, p.raw.y, p.eff_pw, p.eff_ph)
            };
            MutterDisplayMeta {
                geometry: DisplayGeometry {
                    id: p.raw.connector.clone(),
                    name: p.raw.connector.clone(),
                    origin_x,
                    origin_y,
                    width: p.logical_w,
                    height: p.logical_h,
                    scale_factor: p.scale_factor,
                    rotation: p.rotation,
                    is_primary: p.raw.is_primary,
                },
                compositor_x: p.raw.x,
                compositor_y: p.raw.y,
                compositor_w,
                compositor_h,
            }
        })
        .collect()
}

// Convert global logical monitor boundaries into non-overlapping physical pixel offsets
// while keeping coordinate 0 anchored at physical 0.
fn map_logical_axis(spans: &[(i32, u32, u32)]) -> HashMap<i32, i32> {
    if spans.is_empty() {
        return HashMap::new();
    }
    let mut coords_set = BTreeSet::new();
    coords_set.insert(0);
    for &(start, lspan, _) in spans {
        coords_set.insert(start);
        coords_set.insert(start.saturating_add(lspan as i32));
    }
    let coords: Vec<i32> = coords_set.into_iter().collect();
    let zero_idx = coords.binary_search(&0).unwrap_or(0);
    let mut mapped = vec![0i32; coords.len()];

    let phys_interval = |start: i32, end: i32| -> i32 {
        let span = end - start;
        let mut best: Option<i32> = None;
        for &(m_start, m_lspan, m_pspan) in spans {
            let m_end = m_start.saturating_add(m_lspan as i32);
            if m_lspan > 0 && m_start <= start && end <= m_end {
                let scaled =
                    ((f64::from(span) / f64::from(m_lspan)) * f64::from(m_pspan)).round() as i32;
                best = Some(best.map_or(scaled, |prev| prev.max(scaled)));
            }
        }
        best.unwrap_or(span)
    };

    for i in zero_idx..coords.len().saturating_sub(1) {
        let delta = phys_interval(coords[i], coords[i + 1]);
        mapped[i + 1] = mapped[i].saturating_add(delta);
    }
    for i in (0..zero_idx).rev() {
        let delta = phys_interval(coords[i], coords[i + 1]);
        mapped[i] = mapped[i + 1].saturating_sub(delta);
    }

    coords.into_iter().zip(mapped).collect()
}

type MutterMode = (
    String,
    i32,
    i32,
    f64,
    f64,
    Vec<f64>,
    HashMap<String, OwnedVariant>,
);
type MutterMonitor = (
    (String, String, String, String),
    Vec<MutterMode>,
    HashMap<String, OwnedVariant>,
);
type MutterLogicalMonitor = (
    i32,
    i32,
    f64,
    u32,
    bool,
    Vec<(String, String, String, String)>,
    HashMap<String, OwnedVariant>,
);
type MutterState = (
    u32,
    Vec<MutterMonitor>,
    Vec<MutterLogicalMonitor>,
    HashMap<String, OwnedVariant>,
);

async fn query_mutter_displays() -> Option<Vec<MutterDisplayMeta>> {
    let conn = zbus::Connection::session().await.ok()?;
    let reply = conn
        .call_method(
            Some("org.gnome.Mutter.DisplayConfig"),
            "/org/gnome/Mutter/DisplayConfig",
            Some("org.gnome.Mutter.DisplayConfig"),
            "GetCurrentState",
            &(),
        )
        .await
        .ok()?;
    let (_serial, monitors, logical_monitors, props): MutterState = reply.body().deserialize().ok()?;

    // Mutter layout-mode 1 uses logical coordinates for monitor origins; 2 uses physical pixels.
    let logical_layout = props
        .get("layout-mode")
        .and_then(|v| v.downcast_ref::<u32>().ok())
        .unwrap_or(1)
        == 1;

    let mut mode_sizes: HashMap<String, (u32, u32)> = HashMap::new();
    for ((connector, _vendor, _product, _serial), modes, _) in monitors {
        let current = modes
            .iter()
            .find(|m| {
                m.6.get("is-current")
                    .and_then(|v| v.downcast_ref::<bool>().ok())
                    .unwrap_or(false)
            })
            .or_else(|| modes.first());
        if let Some((_, w, h, _, _, _, _)) = current {
            if *w > 0 && *h > 0 {
                mode_sizes.insert(connector, (*w as u32, *h as u32));
            }
        }
    }

    let mut raw_inputs = Vec::new();
    for (x, y, scale, transform, primary, attached, _) in logical_monitors {
        let Some((connector, _, _, _)) = attached.first() else {
            continue;
        };
        let Some(&(phys_w, phys_h)) = mode_sizes.get(connector) else {
            continue;
        };
        raw_inputs.push(RawMutterDisplayInput {
            connector: connector.clone(),
            phys_width: phys_w,
            phys_height: phys_h,
            x,
            y,
            scale,
            transform,
            is_primary: primary,
        });
    }
    Some(compute_mutter_displays_with_meta(logical_layout, &raw_inputs))
}

fn portal_token_path() -> Option<PathBuf> {
    if let Some(xdg) = std::env::var_os("XDG_DATA_HOME").filter(|v| !v.is_empty()) {
        return Some(PathBuf::from(xdg).join("danzz-computer").join("portal_token"));
    }
    std::env::var_os("HOME")
        .filter(|v| !v.is_empty())
        .map(|home| {
            PathBuf::from(home)
                .join(".local/share")
                .join("danzz-computer")
                .join("portal_token")
        })
}

fn load_restore_token() -> Option<String> {
    let path = portal_token_path()?;
    let contents = std::fs::read_to_string(path).ok()?;
    let trimmed = contents.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn save_restore_token(token: &str) -> std::io::Result<()> {
    let Some(path) = portal_token_path() else {
        return Ok(());
    };
    if let Some(parent) = path.parent() {
        if !parent.exists() {
            std::fs::create_dir_all(parent)?;
            std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700))?;
        }
    }
    let mut file = OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .mode(0o600)
        .open(&path)?;
    file.write_all(token.as_bytes())?;
    file.flush()?;
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))?;
    Ok(())
}

fn is_session_reset_ashpd_error(err: &AshpdError) -> bool {
    matches!(
        err,
        AshpdError::Response(ResponseError::Cancelled)
            | AshpdError::Portal(
                PortalError::Cancelled(_)
                    | PortalError::NotAllowed(_)
                    | PortalError::NotFound(_)
                    | PortalError::Failed(_)
                    | PortalError::WindowDestroyed(_)
                    | PortalError::ZBus(_)
            )
            | AshpdError::Zbus(_)
            | AshpdError::NoResponse
            | AshpdError::PortalNotFound(_)
            | AshpdError::IO(_)
    )
}

fn map_session_ashpd_error(slot: &mut Option<PortalSessionState>, err: AshpdError) -> RpcError {
    if is_session_reset_ashpd_error(&err) {
        *slot = None;
    }
    map_ashpd_error(err)
}

fn map_ashpd_error(err: AshpdError) -> RpcError {
    match err {
        AshpdError::Response(ResponseError::Cancelled)
        | AshpdError::Portal(PortalError::Cancelled(_)) => {
            RpcError::permission_denied("Wayland portal consent dialog was cancelled by the user")
        }
        AshpdError::Portal(PortalError::NotAllowed(msg)) => {
            RpcError::permission_denied(format!("Wayland portal denied permission: {msg}"))
        }
        AshpdError::PortalNotFound(iface) => {
            RpcError::capability_unavailable(format!("Wayland portal '{iface}' is unavailable"))
        }
        other => RpcError::internal_error(format!("Wayland portal error: {other}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_reset_classifier_marks_revoked_and_closed_portal_errors() {
        assert!(is_session_reset_ashpd_error(&AshpdError::Portal(
            PortalError::NotAllowed("revoked".into())
        )));
        assert!(is_session_reset_ashpd_error(&AshpdError::Portal(
            PortalError::NotFound("session closed".into())
        )));
        assert!(is_session_reset_ashpd_error(&AshpdError::Portal(
            PortalError::Failed("closed".into())
        )));
        assert!(is_session_reset_ashpd_error(&AshpdError::NoResponse));
        assert!(!is_session_reset_ashpd_error(&AshpdError::Portal(
            PortalError::InvalidArgument("bad arg".into())
        )));
    }
}
