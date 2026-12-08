use danzz_runtime_linux::backend::FakeRuntimeBackend;
use danzz_runtime_linux::ipc::{
    bind_uds_listener, run_server_with_shutdown, verify_peer_uid, IpcServerConfig,
};
use danzz_runtime_proto::{
    Capabilities, CapabilityMatrix, ErrorCode, LinuxSession, RpcRequest, RpcResponse, RuntimeInfo,
};
use serde_json::json;
use std::os::unix::fs::PermissionsExt;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;
use tokio::sync::oneshot;

fn temp_socket_path(name: &str) -> (std::path::PathBuf, std::path::PathBuf) {
    let dir = std::env::temp_dir().join(format!(
        "danzz-runtime-linux-test-{}-{}",
        std::process::id(),
        name
    ));
    let sock = dir.join("runtime.sock");
    (dir, sock)
}

async fn send_raw_line(sock_path: &std::path::Path, line: &str) -> RpcResponse {
    let mut stream = UnixStream::connect(sock_path)
        .await
        .expect("connect to UDS server");
    stream
        .write_all(line.as_bytes())
        .await
        .expect("write request line");
    if !line.ends_with('\n') {
        stream.write_all(b"\n").await.expect("write newline");
    }
    stream.flush().await.expect("flush request");

    let mut reader = BufReader::new(stream);
    let mut response_line = String::new();
    let n = reader
        .read_line(&mut response_line)
        .await
        .expect("read response line");
    assert!(n > 0, "expected non-empty response line");
    serde_json::from_str::<RpcResponse>(&response_line).expect("parse RpcResponse JSON")
}

async fn send_rpc(sock_path: &std::path::Path, req: &RpcRequest) -> RpcResponse {
    let encoded = serde_json::to_string(req).expect("serialize RpcRequest");
    send_raw_line(sock_path, &encoded).await
}

async fn wait_for_socket(sock_path: &std::path::Path) {
    for _ in 0..50 {
        if sock_path.exists() && UnixStream::connect(sock_path).await.is_ok() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("UDS socket did not become ready at {}", sock_path.display());
}

#[tokio::test]
async fn get_info_and_get_capabilities_over_uds() {
    let (dir, sock_path) = temp_socket_path("info-caps");
    let _ = std::fs::remove_dir_all(&dir);

    let caps = Capabilities {
        screen_capture: true,
        mouse_input: true,
        keyboard_input: true,
        accessibility: true,
        window_management: false,
        multi_monitor: true,
        drag_and_drop: true,
    };
    let backend = Arc::new(FakeRuntimeBackend::new(
        LinuxSession::GnomeWayland,
        "GNOME",
        caps,
    ));

    let (tx, rx) = oneshot::channel();
    let cfg = IpcServerConfig::new(sock_path.clone());
    let server_handle = tokio::spawn(async move {
        run_server_with_shutdown(cfg, backend, async {
            let _ = rx.await;
        })
        .await
    });

    wait_for_socket(&sock_path).await;

    let dir_mode = std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777;
    assert_eq!(dir_mode, 0o700, "socket parent directory must be 0700");
    let sock_mode = std::fs::metadata(&sock_path).unwrap().permissions().mode() & 0o777;
    assert_eq!(sock_mode, 0o600, "socket file must be 0600");

    let info_resp = send_rpc(
        &sock_path,
        &RpcRequest {
            id: "req_info".into(),
            method: "system.get_info".into(),
            params: json!({}),
            timeout_ms: Some(2000),
            correlation_id: None,
        },
    )
    .await;
    assert!(info_resp.success, "expected success: {:?}", info_resp.error);
    let info: RuntimeInfo = serde_json::from_value(info_resp.data.unwrap()).unwrap();
    assert_eq!(info.platform, "linux");
    assert_eq!(info.session, LinuxSession::GnomeWayland);
    assert_eq!(info.session_type, "wayland");
    assert_eq!(info.desktop, "GNOME");
    assert_eq!(info.capabilities, caps);

    let caps_resp = send_rpc(
        &sock_path,
        &RpcRequest {
            id: "req_caps".into(),
            method: "system.get_capabilities".into(),
            params: json!({}),
            timeout_ms: Some(2000),
            correlation_id: Some("corr_1".into()),
        },
    )
    .await;
    assert!(caps_resp.success, "expected success: {:?}", caps_resp.error);
    let matrix: CapabilityMatrix = serde_json::from_value(caps_resp.data.unwrap()).unwrap();
    assert_eq!(matrix.platform, "linux");
    assert_eq!(matrix.session_type, "wayland");
    assert_eq!(matrix.desktop, "GNOME");
    assert_eq!(matrix.capabilities, caps);

    let _ = tx.send(());
    server_handle.await.unwrap().unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn unsupported_capability_returns_capability_unavailable() {
    let (dir, sock_path) = temp_socket_path("cap-unavailable");
    let _ = std::fs::remove_dir_all(&dir);

    let caps = Capabilities {
        screen_capture: false,
        window_management: false,
        ..Capabilities::default()
    };
    let backend = Arc::new(FakeRuntimeBackend::new(
        LinuxSession::GnomeWayland,
        "GNOME",
        caps,
    ));

    let (tx, rx) = oneshot::channel();
    let cfg = IpcServerConfig::new(sock_path.clone());
    let server_handle = tokio::spawn(async move {
        run_server_with_shutdown(cfg, backend, async {
            let _ = rx.await;
        })
        .await
    });

    wait_for_socket(&sock_path).await;

    let resp = send_rpc(
        &sock_path,
        &RpcRequest {
            id: "req_shot".into(),
            method: "computer.screenshot".into(),
            params: json!({}),
            timeout_ms: Some(2000),
            correlation_id: None,
        },
    )
    .await;

    assert!(!resp.success);
    assert_eq!(resp.id, "req_shot");
    let err = resp.error.expect("expected structured RpcError");
    assert_eq!(err.code, ErrorCode::CapabilityUnavailable);

    let focus_resp = send_rpc(
        &sock_path,
        &RpcRequest {
            id: "req_focus".into(),
            method: "window.focus".into(),
            params: json!({ "window_id": "win_1" }),
            timeout_ms: Some(2000),
            correlation_id: None,
        },
    )
    .await;
    assert!(!focus_resp.success);
    assert_eq!(
        focus_resp.error.unwrap().code,
        ErrorCode::CapabilityUnavailable
    );

    let _ = tx.send(());
    server_handle.await.unwrap().unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn malformed_json_and_missing_params_return_invalid_argument() {
    let (dir, sock_path) = temp_socket_path("invalid-arg");
    let _ = std::fs::remove_dir_all(&dir);

    let backend = Arc::new(FakeRuntimeBackend::new(
        LinuxSession::X11,
        "XFCE",
        Capabilities {
            mouse_input: true,
            ..Capabilities::default()
        },
    ));

    let (tx, rx) = oneshot::channel();
    let cfg = IpcServerConfig::new(sock_path.clone());
    let server_handle = tokio::spawn(async move {
        run_server_with_shutdown(cfg, backend, async {
            let _ = rx.await;
        })
        .await
    });

    wait_for_socket(&sock_path).await;

    let malformed_resp = send_raw_line(&sock_path, "{not valid json\n").await;
    assert!(!malformed_resp.success);
    assert_eq!(
        malformed_resp.error.unwrap().code,
        ErrorCode::InvalidArgument
    );

    let missing_params_resp = send_rpc(
        &sock_path,
        &RpcRequest {
            id: "req_bad_click".into(),
            method: "computer.click".into(),
            params: json!({ "x": 10 }),
            timeout_ms: Some(2000),
            correlation_id: None,
        },
    )
    .await;
    assert!(!missing_params_resp.success);
    assert_eq!(missing_params_resp.id, "req_bad_click");
    assert_eq!(
        missing_params_resp.error.unwrap().code,
        ErrorCode::InvalidArgument
    );

    let _ = tx.send(());
    server_handle.await.unwrap().unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn request_timeout_returns_timeout_error() {
    let (dir, sock_path) = temp_socket_path("timeout");
    let _ = std::fs::remove_dir_all(&dir);

    let backend = Arc::new(
        FakeRuntimeBackend::new(
            LinuxSession::GnomeWayland,
            "GNOME",
            Capabilities {
                screen_capture: true,
                ..Capabilities::default()
            },
        )
        .with_delay(Duration::from_millis(250)),
    );

    let (tx, rx) = oneshot::channel();
    let cfg = IpcServerConfig::new(sock_path.clone());
    let server_handle = tokio::spawn(async move {
        run_server_with_shutdown(cfg, backend, async {
            let _ = rx.await;
        })
        .await
    });

    wait_for_socket(&sock_path).await;

    let resp = send_rpc(
        &sock_path,
        &RpcRequest {
            id: "req_slow".into(),
            method: "system.get_info".into(),
            params: json!({}),
            timeout_ms: Some(40),
            correlation_id: None,
        },
    )
    .await;

    assert!(!resp.success);
    assert_eq!(resp.id, "req_slow");
    let err = resp.error.expect("expected timeout RpcError");
    assert_eq!(err.code, ErrorCode::Timeout);
    assert!(err.retryable);

    let _ = tx.send(());
    server_handle.await.unwrap().unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn peer_uid_guard_rejects_mismatched_uid() {
    assert!(verify_peer_uid(1000, 1000).is_ok());
    let err = verify_peer_uid(1001, 1000).unwrap_err();
    assert_eq!(err.code, ErrorCode::PermissionDenied);
}

#[tokio::test]
async fn preexisting_parent_directory_permissions_are_preserved() {
    let (dir, sock_path) = temp_socket_path("preexisting-parent");
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755)).unwrap();

    let listener = bind_uds_listener(&sock_path).expect("bind socket in pre-existing directory");

    let dir_mode = std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777;
    assert_eq!(
        dir_mode, 0o755,
        "pre-existing parent directory permissions must be preserved"
    );
    let sock_mode = std::fs::metadata(&sock_path).unwrap().permissions().mode() & 0o777;
    assert_eq!(sock_mode, 0o600, "socket file must be 0600");

    drop(listener);
    let _ = std::fs::remove_dir_all(&dir);
}
