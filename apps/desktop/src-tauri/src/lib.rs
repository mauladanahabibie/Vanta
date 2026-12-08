use std::sync::Mutex;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::Manager;

pub mod bootstrap;

const DEFAULT_GATEWAY_PORT: u16 = 17890;

#[derive(Debug, Clone, serde::Serialize)]
pub struct GatewayBootstrapDto {
    pub base_url: String,
    pub ws_url: String,
    pub token: Option<String>,
    pub token_warning: Option<String>,
}

impl From<bootstrap::GatewayBootstrap> for GatewayBootstrapDto {
    fn from(value: bootstrap::GatewayBootstrap) -> Self {
        Self {
            base_url: value.base_url,
            ws_url: value.ws_url,
            token: value.token,
            token_warning: value.token_warning,
        }
    }
}

fn resolve_gateway_port() -> u16 {
    std::env::var("DANZZ_PORT")
        .ok()
        .and_then(|raw| raw.trim().parse::<u16>().ok())
        .filter(|&port| port > 0)
        .unwrap_or(DEFAULT_GATEWAY_PORT)
}

fn trigger_emergency_stop(port: u16) {
    let token = bootstrap::resolve_auth_token_path()
        .and_then(|p| bootstrap::load_gateway_bootstrap(&p, port).token);
    let Some(token) = token else {
        return;
    };
    std::thread::spawn(move || {
        use std::io::Write;
        if let Ok(mut stream) = std::net::TcpStream::connect(("127.0.0.1", port)) {
            let _ = stream.set_write_timeout(Some(std::time::Duration::from_secs(2)));
            let req = format!(
                "POST /api/v1/emergency-stop HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nX-Danzz-Client: desktop-ui\r\nContent-Length: 2\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{{}}"
            );
            let _ = stream.write_all(req.as_bytes());
        }
    });
}

#[tauri::command]
fn get_gateway_bootstrap() -> GatewayBootstrapDto {
    let port = resolve_gateway_port();
    match bootstrap::resolve_auth_token_path() {
        Some(path) => bootstrap::load_gateway_bootstrap(&path, port).into(),
        None => GatewayBootstrapDto {
            base_url: format!("http://127.0.0.1:{port}"),
            ws_url: format!("ws://127.0.0.1:{port}"),
            token: None,
            token_warning: Some(
                "Unable to resolve DANZZ_TOKEN_PATH, HOME, or XDG_DATA_HOME for auth.token."
                    .to_string(),
            ),
        },
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(unix)]
    let single_instance = bootstrap::resolve_desktop_socket_path().and_then(|sock_path| {
        match bootstrap::acquire_single_instance(&sock_path) {
            Ok(bootstrap::SingleInstanceOutcome::Primary(listener, path)) => Some((listener, path)),
            Ok(bootstrap::SingleInstanceOutcome::ActivatedExisting) => {
                // Existing instance was signaled to raise its window; exit cleanly without spawning a second tray.
                std::process::exit(0);
            }
            Err(err) => {
                eprintln!("[danzz-desktop] single-instance socket unavailable: {err}");
                None
            }
        }
    });

    #[cfg(unix)]
    let (instance_listener, instance_sock_path) = match single_instance {
        Some((l, p)) => (Some(l), Some(p)),
        None => (None, None),
    };
    #[cfg(unix)]
    let listener_slot = Mutex::new(instance_listener);

    let app = tauri::Builder::default()
        .manage(Mutex::new(bootstrap::ChildSupervisor::new()))
        .setup(move |app| {
            #[cfg(unix)]
            if let Ok(mut guard) = listener_slot.lock() {
                if let Some(listener) = guard.take() {
                    let handle = app.handle().clone();
                    std::thread::spawn(move || {
                        for stream in listener.incoming() {
                            if stream.is_ok() {
                                if let Some(window) = handle.get_webview_window("main") {
                                    let _ = window.unminimize();
                                    let _ = window.show();
                                    let _ = window.set_focus();
                                }
                            }
                        }
                    });
                }
            }

            let port = resolve_gateway_port();
            let auto_spawn = bootstrap::resolve_auto_spawn(port);
            let mut spawned_server = false;
            if let Some(supervisor) = app.try_state::<Mutex<bootstrap::ChildSupervisor>>() {
                if let Ok(mut guard) = supervisor.lock() {
                    match bootstrap::maybe_spawn_local_services(&mut guard, port, auto_spawn) {
                        Ok(outcome) => {
                            spawned_server = outcome.agent_server_spawned;
                        }
                        Err(err) => {
                            eprintln!("[danzz-desktop] failed to spawn local services: {err}");
                        }
                    }
                }
            }
            if spawned_server {
                let token_path = bootstrap::resolve_auth_token_path();
                let _ = bootstrap::wait_for_gateway_ready(
                    port,
                    token_path.as_deref(),
                    std::time::Duration::from_secs(5),
                );
            }

            let show_item = MenuItem::with_id(
                app,
                "toggle_window",
                "Show / Hide Vanta",
                true,
                None::<&str>,
            )?;
            let stop_item = MenuItem::with_id(
                app,
                "emergency_stop",
                "Emergency Stop All Tasks",
                true,
                None::<&str>,
            )?;
            let quit_item =
                MenuItem::with_id(app, "quit", "Quit Vanta", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_item, &stop_item, &quit_item])?;

            let mut tray_builder = TrayIconBuilder::with_id("danzz-tray")
                .tooltip("Vanta")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(move |app_handle, event| match event.id().as_ref() {
                    "toggle_window" => {
                        if let Some(window) = app_handle.get_webview_window("main") {
                            if window.is_visible().unwrap_or(false) {
                                let _ = window.hide();
                            } else {
                                let _ = window.show();
                                let _ = window.set_focus();
                            }
                        }
                    }
                    "emergency_stop" => {
                        trigger_emergency_stop(port);
                    }
                    "quit" => {
                        if let Some(supervisor) =
                            app_handle.try_state::<Mutex<bootstrap::ChildSupervisor>>()
                        {
                            if let Ok(mut guard) = supervisor.lock() {
                                guard.shutdown_all();
                            }
                        }
                        app_handle.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        if let Some(window) = tray.app_handle().get_webview_window("main") {
                            if window.is_visible().unwrap_or(false) {
                                let _ = window.hide();
                            } else {
                                let _ = window.show();
                                let _ = window.set_focus();
                            }
                        }
                    }
                });

            if let Some(icon) = app.default_window_icon().cloned() {
                tray_builder = tray_builder.icon(icon);
            }
            if let Err(err) = tray_builder.build(app) {
                eprintln!("[danzz-desktop] tray icon unavailable: {err}");
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            // Keep local gateway and runtime alive in the tray when the operator closes the window.
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let _ = window.hide();
                api.prevent_close();
            }
        })
        .invoke_handler(tauri::generate_handler![get_gateway_bootstrap])
        .build(tauri::generate_context!())
        .expect("error while building Danzz Computer Tauri shell");

    app.run(move |app_handle, event| {
        if let tauri::RunEvent::Exit = event {
            if let Some(supervisor) = app_handle.try_state::<Mutex<bootstrap::ChildSupervisor>>() {
                if let Ok(mut guard) = supervisor.lock() {
                    guard.shutdown_all();
                }
            }
            #[cfg(unix)]
            if let Some(path) = &instance_sock_path {
                let _ = std::fs::remove_file(path);
            }
        }
    });
}
