use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fmt;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ErrorCode {
    CapabilityUnavailable,
    OutOfBounds,
    PermissionDenied,
    InvalidArgument,
    Timeout,
    ElementNotFound,
    InternalError,
}

impl ErrorCode {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::CapabilityUnavailable => "CAPABILITY_UNAVAILABLE",
            Self::OutOfBounds => "OUT_OF_BOUNDS",
            Self::PermissionDenied => "PERMISSION_DENIED",
            Self::InvalidArgument => "INVALID_ARGUMENT",
            Self::Timeout => "TIMEOUT",
            Self::ElementNotFound => "ELEMENT_NOT_FOUND",
            Self::InternalError => "INTERNAL_ERROR",
        }
    }
}

impl fmt::Display for ErrorCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RpcError {
    pub code: ErrorCode,
    pub message: String,
    pub retryable: bool,
}

impl RpcError {
    pub fn new(code: ErrorCode, message: impl Into<String>, retryable: bool) -> Self {
        Self {
            code,
            message: message.into(),
            retryable,
        }
    }

    pub fn invalid_argument(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::InvalidArgument, message, false)
    }

    pub fn out_of_bounds(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::OutOfBounds, message, false)
    }

    pub fn capability_unavailable(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::CapabilityUnavailable, message, false)
    }

    pub fn permission_denied(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::PermissionDenied, message, false)
    }

    pub fn timeout(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::Timeout, message, true)
    }

    pub fn element_not_found(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::ElementNotFound, message, false)
    }

    pub fn internal_error(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::InternalError, message, false)
    }
}

impl fmt::Display for RpcError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for RpcError {}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LinuxSession {
    GnomeWayland,
    HyprlandWayland,
    OtherWayland,
    X11,
    Unknown,
}

impl LinuxSession {
    pub fn session_type(&self) -> &'static str {
        match self {
            Self::GnomeWayland | Self::HyprlandWayland | Self::OtherWayland => "wayland",
            Self::X11 => "x11",
            Self::Unknown => "unknown",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct Capabilities {
    pub screen_capture: bool,
    pub mouse_input: bool,
    pub keyboard_input: bool,
    pub accessibility: bool,
    pub window_management: bool,
    pub multi_monitor: bool,
    pub drag_and_drop: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CapabilityMatrix {
    pub platform: String,
    pub session_type: String,
    pub desktop: String,
    pub capabilities: Capabilities,
}

impl CapabilityMatrix {
    pub fn from_session(
        session: LinuxSession,
        desktop: impl Into<String>,
        capabilities: Capabilities,
    ) -> Self {
        Self {
            platform: "linux".to_string(),
            session_type: session.session_type().to_string(),
            desktop: desktop.into(),
            capabilities,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RpcRequest {
    pub id: String,
    pub method: String,
    #[serde(default)]
    pub params: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub correlation_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RpcResponse {
    pub id: String,
    pub success: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<RpcError>,
}

impl RpcResponse {
    pub fn ok(id: impl Into<String>, data: Value) -> Self {
        Self {
            id: id.into(),
            success: true,
            data: Some(data),
            error: None,
        }
    }

    pub fn err(id: impl Into<String>, error: RpcError) -> Self {
        Self {
            id: id.into(),
            success: false,
            data: None,
            error: Some(error),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Rectangle {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WindowInfo {
    pub id: String,
    pub title: String,
    pub app_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
    pub bounds: Rectangle,
    pub focused: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub minimized: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AccessibilityNode {
    pub id: String,
    pub role: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bounds: Option<Rectangle>,
    #[serde(default)]
    pub actions: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub focused: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub children: Option<Vec<AccessibilityNode>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScreenCaptureData {
    pub screenshot_id: String,
    pub image_data: String,
    pub mime_type: String,
    pub width: u32,
    pub height: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RuntimeInfo {
    pub platform: String,
    pub session_type: String,
    pub desktop: String,
    pub session: LinuxSession,
    pub version: String,
    pub capabilities: Capabilities,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn error_code_serializes_as_screaming_snake_case() {
        let cases = [
            (ErrorCode::CapabilityUnavailable, "\"CAPABILITY_UNAVAILABLE\""),
            (ErrorCode::OutOfBounds, "\"OUT_OF_BOUNDS\""),
            (ErrorCode::PermissionDenied, "\"PERMISSION_DENIED\""),
            (ErrorCode::InvalidArgument, "\"INVALID_ARGUMENT\""),
            (ErrorCode::Timeout, "\"TIMEOUT\""),
            (ErrorCode::ElementNotFound, "\"ELEMENT_NOT_FOUND\""),
            (ErrorCode::InternalError, "\"INTERNAL_ERROR\""),
        ];

        for (code, expected) in cases {
            let serialized = serde_json::to_string(&code).unwrap();
            assert_eq!(serialized, expected);
            let deserialized: ErrorCode = serde_json::from_str(expected).unwrap();
            assert_eq!(deserialized, code);
        }
    }

    #[test]
    fn linux_session_serializes_as_snake_case() {
        let cases = [
            (LinuxSession::GnomeWayland, "\"gnome_wayland\""),
            (LinuxSession::HyprlandWayland, "\"hyprland_wayland\""),
            (LinuxSession::OtherWayland, "\"other_wayland\""),
            (LinuxSession::X11, "\"x11\""),
            (LinuxSession::Unknown, "\"unknown\""),
        ];

        for (session, expected) in cases {
            let serialized = serde_json::to_string(&session).unwrap();
            assert_eq!(serialized, expected);
            let deserialized: LinuxSession = serde_json::from_str(expected).unwrap();
            assert_eq!(deserialized, session);
        }
        assert_eq!(LinuxSession::GnomeWayland.session_type(), "wayland");
        assert_eq!(LinuxSession::HyprlandWayland.session_type(), "wayland");
        assert_eq!(LinuxSession::OtherWayland.session_type(), "wayland");
        assert_eq!(LinuxSession::X11.session_type(), "x11");
        assert_eq!(LinuxSession::Unknown.session_type(), "unknown");
    }

    #[test]
    fn capability_matrix_round_trip() {
        let matrix = CapabilityMatrix::from_session(
            LinuxSession::GnomeWayland,
            "GNOME",
            Capabilities {
                screen_capture: true,
                mouse_input: true,
                keyboard_input: true,
                accessibility: true,
                window_management: false,
                multi_monitor: true,
                drag_and_drop: true,
            },
        );

        let value = serde_json::to_value(&matrix).unwrap();
        let obj = value.as_object().unwrap();
        assert_eq!(obj.len(), 4);
        assert!(obj.contains_key("platform"));
        assert!(obj.contains_key("session_type"));
        assert!(obj.contains_key("desktop"));
        assert!(obj.contains_key("capabilities"));
        assert!(!obj.contains_key("session"));

        assert_eq!(value["platform"], "linux");
        assert_eq!(value["session_type"], "wayland");
        assert_eq!(value["desktop"], "GNOME");
        assert_eq!(value["capabilities"].as_object().unwrap().len(), 7);
        assert_eq!(value["capabilities"]["window_management"], false);

        let decoded: CapabilityMatrix = serde_json::from_value(value).unwrap();
        assert_eq!(decoded, matrix);
    }

    #[test]
    fn rpc_request_and_response_round_trip() {
        let req = RpcRequest {
            id: "req_001".into(),
            method: "desktop.click".into(),
            params: json!({ "x": 640, "y": 420 }),
            timeout_ms: Some(15_000),
            correlation_id: Some("corr_42".into()),
        };

        let raw_req = serde_json::to_string(&req).unwrap();
        let decoded_req: RpcRequest = serde_json::from_str(&raw_req).unwrap();
        assert_eq!(decoded_req, req);

        let minimal_req: RpcRequest =
            serde_json::from_str(r#"{"id":"req_002","method":"system.get_info"}"#).unwrap();
        assert_eq!(minimal_req.params, Value::Null);
        assert_eq!(minimal_req.timeout_ms, None);
        assert_eq!(minimal_req.correlation_id, None);

        let ok_resp = RpcResponse::ok("req_001", json!({ "completed": true }));
        let raw_ok = serde_json::to_string(&ok_resp).unwrap();
        let decoded_ok: RpcResponse = serde_json::from_str(&raw_ok).unwrap();
        assert_eq!(decoded_ok, ok_resp);

        let err_resp = RpcResponse::err(
            "req_002",
            RpcError::capability_unavailable("window.focus unsupported on GNOME Wayland"),
        );
        let raw_err = serde_json::to_string(&err_resp).unwrap();
        let decoded_err: RpcResponse = serde_json::from_str(&raw_err).unwrap();
        assert_eq!(decoded_err, err_resp);
        assert!(!decoded_err.success);
        assert_eq!(
            decoded_err.error.as_ref().unwrap().code,
            ErrorCode::CapabilityUnavailable
        );
    }

    #[test]
    fn shared_data_structs_round_trip() {
        let win = WindowInfo {
            id: "win_1".into(),
            title: "Terminal".into(),
            app_name: "gnome-terminal".into(),
            pid: Some(1234),
            bounds: Rectangle {
                x: -1920,
                y: 0,
                width: 960,
                height: 1080,
            },
            focused: true,
            minimized: Some(false),
            display_id: Some("DP-1".into()),
        };
        let win_json = serde_json::to_string(&win).unwrap();
        assert_eq!(serde_json::from_str::<WindowInfo>(&win_json).unwrap(), win);

        let node = AccessibilityNode {
            id: "el_0".into(),
            role: "frame".into(),
            name: Some("App".into()),
            value: None,
            bounds: Some(Rectangle {
                x: 0,
                y: 0,
                width: 800,
                height: 600,
            }),
            actions: vec!["activate".into()],
            focused: Some(true),
            enabled: Some(true),
            children: Some(vec![AccessibilityNode {
                id: "el_1".into(),
                role: "push-button".into(),
                name: Some("Submit".into()),
                value: None,
                bounds: None,
                actions: vec!["click".into()],
                focused: Some(false),
                enabled: Some(true),
                children: None,
            }]),
        };
        let node_json = serde_json::to_string(&node).unwrap();
        assert_eq!(
            serde_json::from_str::<AccessibilityNode>(&node_json).unwrap(),
            node
        );

        let capture = ScreenCaptureData {
            screenshot_id: "shot_1".into(),
            image_data: "AQID".into(),
            mime_type: "image/png".into(),
            width: 1920,
            height: 1080,
            display_id: Some("DP-1".into()),
        };
        let cap_json = serde_json::to_string(&capture).unwrap();
        assert_eq!(
            serde_json::from_str::<ScreenCaptureData>(&cap_json).unwrap(),
            capture
        );

        let info = RuntimeInfo {
            platform: "linux".into(),
            session_type: "wayland".into(),
            desktop: "GNOME".into(),
            session: LinuxSession::GnomeWayland,
            version: "0.1.0".into(),
            capabilities: Capabilities::default(),
        };
        let info_json = serde_json::to_string(&info).unwrap();
        assert_eq!(serde_json::from_str::<RuntimeInfo>(&info_json).unwrap(), info);
    }
}
