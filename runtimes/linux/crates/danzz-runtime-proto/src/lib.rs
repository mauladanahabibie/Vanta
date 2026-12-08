pub mod coords;
pub mod rpc;

pub use coords::{clamp_display_point, normalized_to_physical, DisplayGeometry};
pub use rpc::{
    AccessibilityNode, Capabilities, CapabilityMatrix, ErrorCode, LinuxSession, Rectangle,
    RpcError, RpcRequest, RpcResponse, RuntimeInfo, ScreenCaptureData, WindowInfo,
};
