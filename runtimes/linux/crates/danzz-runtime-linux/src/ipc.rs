use crate::backend::{
    AccessibilityTreeParams, CaptureScreenParams, ClickElementParams, ClickParams, DragParams,
    FocusWindowParams, LaunchAppParams, MoveMouseParams, PressKeyParams, RuntimeBackend,
    ScrollParams, TypeTextParams,
};
use danzz_runtime_proto::{RpcError, RpcRequest, RpcResponse};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::future::Future;
use std::io::{self, ErrorKind};
use std::os::unix::fs::{FileTypeExt, MetadataExt, PermissionsExt};
use std::os::unix::net::UnixStream as StdUnixStream;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{UnixListener, UnixStream};

const DEFAULT_TIMEOUT_MS: u64 = 30_000;

#[derive(Debug, Clone)]
pub struct IpcServerConfig {
    pub socket_path: PathBuf,
    pub default_timeout_ms: u64,
}

impl IpcServerConfig {
    pub fn new(socket_path: PathBuf) -> Self {
        Self {
            socket_path,
            default_timeout_ms: DEFAULT_TIMEOUT_MS,
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct EmptyParams {}

pub fn default_socket_path() -> io::Result<PathBuf> {
    let runtime_dir = std::env::var_os("XDG_RUNTIME_DIR").ok_or_else(|| {
        io::Error::new(
            ErrorKind::NotFound,
            "XDG_RUNTIME_DIR is not set; pass --socket PATH explicitly",
        )
    })?;
    if runtime_dir.is_empty() {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "XDG_RUNTIME_DIR is empty; pass --socket PATH explicitly",
        ));
    }
    Ok(PathBuf::from(runtime_dir)
        .join("danzz-computer")
        .join("runtime.sock"))
}

pub fn verify_peer_uid(peer_uid: u32, expected_uid: u32) -> Result<(), RpcError> {
    if peer_uid == expected_uid {
        Ok(())
    } else {
        Err(RpcError::permission_denied(format!(
            "peer UID {peer_uid} does not match runtime UID {expected_uid}"
        )))
    }
}

fn current_process_uid() -> io::Result<u32> {
    Ok(std::fs::metadata("/proc/self")?.uid())
}

fn prepare_socket_path(socket_path: &Path) -> io::Result<()> {
    let parent = socket_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| {
            io::Error::new(
                ErrorKind::InvalidInput,
                "socket path must have a parent directory",
            )
        })?;

    // Only chmod directories we actually create; pre-existing shared dirs like /tmp must keep their permissions.
    let mut created_dirs = Vec::new();
    let mut cursor = Some(parent);
    while let Some(dir) = cursor {
        if dir.as_os_str().is_empty() {
            break;
        }
        match std::fs::metadata(dir) {
            Ok(meta) => {
                if !meta.is_dir() {
                    return Err(io::Error::new(
                        ErrorKind::AlreadyExists,
                        format!("socket parent path is not a directory: {}", dir.display()),
                    ));
                }
                break;
            }
            Err(err) if err.kind() == ErrorKind::NotFound => {
                created_dirs.push(dir);
                cursor = dir.parent();
            }
            Err(err) => return Err(err),
        }
    }

    if !created_dirs.is_empty() {
        std::fs::create_dir_all(parent)?;
        for dir in created_dirs {
            std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
        }
    }

    match std::fs::symlink_metadata(socket_path) {
        Ok(meta) => {
            if !meta.file_type().is_socket() {
                return Err(io::Error::new(
                    ErrorKind::AlreadyExists,
                    format!(
                        "refusing to remove non-socket path at {}",
                        socket_path.display()
                    ),
                ));
            }
            match StdUnixStream::connect(socket_path) {
                Ok(_) => {
                    return Err(io::Error::new(
                        ErrorKind::AddrInUse,
                        format!(
                            "another runtime daemon is already listening on {}",
                            socket_path.display()
                        ),
                    ));
                }
                Err(err)
                    if matches!(
                        err.kind(),
                        ErrorKind::ConnectionRefused | ErrorKind::NotFound
                    ) =>
                {
                    std::fs::remove_file(socket_path)?;
                }
                Err(err) => return Err(err),
            }
        }
        Err(err) if err.kind() == ErrorKind::NotFound => {}
        Err(err) => return Err(err),
    }

    Ok(())
}

pub fn bind_uds_listener(socket_path: &Path) -> io::Result<UnixListener> {
    prepare_socket_path(socket_path)?;
    let listener = UnixListener::bind(socket_path)?;
    std::fs::set_permissions(socket_path, std::fs::Permissions::from_mode(0o600))?;
    Ok(listener)
}

pub async fn run_server_with_shutdown(
    config: IpcServerConfig,
    backend: Arc<dyn RuntimeBackend>,
    shutdown: impl Future<Output = ()>,
) -> io::Result<()> {
    let expected_uid = current_process_uid()?;
    let listener = bind_uds_listener(&config.socket_path)?;
    tokio::pin!(shutdown);

    loop {
        tokio::select! {
            _ = &mut shutdown => {
                break;
            }
            accepted = listener.accept() => {
                let (stream, _) = match accepted {
                    Ok(pair) => pair,
                    Err(err) => {
                        eprintln!("uds accept error: {err}");
                        continue;
                    }
                };

                let Ok(cred) = stream.peer_cred() else {
                    continue;
                };
                if verify_peer_uid(cred.uid(), expected_uid).is_err() {
                    continue;
                }

                let backend = Arc::clone(&backend);
                let default_timeout_ms = config.default_timeout_ms;
                tokio::spawn(async move {
                    handle_connection(stream, backend, default_timeout_ms).await;
                });
            }
        }
    }

    drop(listener);
    let _ = std::fs::remove_file(&config.socket_path);
    Ok(())
}

async fn handle_connection(
    stream: UnixStream,
    backend: Arc<dyn RuntimeBackend>,
    default_timeout_ms: u64,
) {
    let (reader, mut writer) = stream.into_split();
    let mut reader = BufReader::new(reader);
    let mut line = String::new();

    loop {
        line.clear();
        match reader.read_line(&mut line).await {
            Ok(0) => break,
            Ok(_) => {
                let response = process_raw_line(&line, backend.as_ref(), default_timeout_ms).await;
                let Ok(mut payload) = serde_json::to_string(&response) else {
                    break;
                };
                payload.push('\n');
                if writer.write_all(payload.as_bytes()).await.is_err() {
                    break;
                }
                if writer.flush().await.is_err() {
                    break;
                }
            }
            Err(_) => break,
        }
    }
}

fn extract_request_id(raw: &str) -> String {
    serde_json::from_str::<Value>(raw)
        .ok()
        .and_then(|v| v.get("id").and_then(Value::as_str).map(str::to_string))
        .unwrap_or_default()
}

async fn process_raw_line(
    raw: &str,
    backend: &dyn RuntimeBackend,
    default_timeout_ms: u64,
) -> RpcResponse {
    let trimmed = raw.trim();
    let req: RpcRequest = match serde_json::from_str(trimmed) {
        Ok(req) => req,
        Err(err) => {
            return RpcResponse::err(
                extract_request_id(trimmed),
                RpcError::invalid_argument(format!("invalid JSON-RPC request: {err}")),
            );
        }
    };

    let timeout_ms = req.timeout_ms.unwrap_or(default_timeout_ms);
    if timeout_ms == 0 {
        return RpcResponse::err(
            req.id,
            RpcError::invalid_argument("timeout_ms must be greater than 0"),
        );
    }

    match tokio::time::timeout(
        Duration::from_millis(timeout_ms),
        dispatch_request(backend, &req),
    )
    .await
    {
        Ok(Ok(data)) => RpcResponse::ok(req.id, data),
        Ok(Err(err)) => RpcResponse::err(req.id, err),
        Err(_) => RpcResponse::err(
            req.id,
            RpcError::timeout(format!(
                "request '{}' timed out after {timeout_ms}ms",
                req.method
            )),
        ),
    }
}

fn parse_params<T: DeserializeOwned>(params: &Value) -> Result<T, RpcError> {
    let normalized = if params.is_null() {
        json!({})
    } else {
        params.clone()
    };
    serde_json::from_value(normalized)
        .map_err(|err| RpcError::invalid_argument(format!("invalid params: {err}")))
}

fn to_json_value<T: Serialize>(result: Result<T, RpcError>) -> Result<Value, RpcError> {
    let value = result?;
    serde_json::to_value(value)
        .map_err(|err| RpcError::internal_error(format!("failed to serialize response: {err}")))
}

async fn dispatch_request(backend: &dyn RuntimeBackend, req: &RpcRequest) -> Result<Value, RpcError> {
    match req.method.as_str() {
        "system.get_info" => {
            let _: EmptyParams = parse_params(&req.params)?;
            to_json_value(backend.get_info().await)
        }
        "system.get_capabilities" => {
            let _: EmptyParams = parse_params(&req.params)?;
            to_json_value(backend.get_capabilities().await)
        }
        "screen.list_displays" => {
            let _: EmptyParams = parse_params(&req.params)?;
            to_json_value(backend.list_displays().await)
        }
        "computer.screenshot" => {
            let params: CaptureScreenParams = parse_params(&req.params)?;
            to_json_value(backend.capture_screen(params).await)
        }
        "window.list" => {
            let _: EmptyParams = parse_params(&req.params)?;
            to_json_value(backend.get_windows().await)
        }
        "accessibility.get_tree" => {
            let params: AccessibilityTreeParams = parse_params(&req.params)?;
            to_json_value(backend.get_accessibility_tree(params).await)
        }
        "accessibility.click_element" => {
            let params: ClickElementParams = parse_params(&req.params)?;
            to_json_value(backend.click_element(params).await)
        }
        "computer.click" => {
            let params: ClickParams = parse_params(&req.params)?;
            to_json_value(backend.click(params).await)
        }
        "computer.move_mouse" => {
            let params: MoveMouseParams = parse_params(&req.params)?;
            to_json_value(backend.move_mouse(params).await)
        }
        "computer.type_text" => {
            let params: TypeTextParams = parse_params(&req.params)?;
            to_json_value(backend.type_text(params).await)
        }
        "computer.press_key" => {
            let params: PressKeyParams = parse_params(&req.params)?;
            to_json_value(backend.press_key(params).await)
        }
        "computer.scroll" => {
            let params: ScrollParams = parse_params(&req.params)?;
            to_json_value(backend.scroll(params).await)
        }
        "computer.drag" => {
            let params: DragParams = parse_params(&req.params)?;
            to_json_value(backend.drag(params).await)
        }
        "window.focus" => {
            let params: FocusWindowParams = parse_params(&req.params)?;
            to_json_value(backend.focus_window(params).await)
        }
        "process.launch" => {
            let params: LaunchAppParams = parse_params(&req.params)?;
            to_json_value(backend.launch_app(params).await)
        }
        other => Err(RpcError::invalid_argument(format!(
            "unknown RPC method '{other}'"
        ))),
    }
}
