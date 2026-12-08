use danzz_runtime_linux::backend::{live_backend_from_probe, RuntimeBackend};
use danzz_runtime_linux::ipc::{default_socket_path, run_server_with_shutdown, IpcServerConfig};
use danzz_runtime_linux::session::{detect_session, SessionProbe};
use danzz_runtime_proto::CapabilityMatrix;
use serde::Serialize;
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;
use tokio::signal::unix::{signal, SignalKind};

#[derive(Serialize)]
struct ProbeOutput {
    session_probe: SessionProbe,
    capability_matrix: CapabilityMatrix,
}

enum CliCommand {
    Probe,
    Serve { socket: Option<PathBuf> },
    Help,
}

fn usage() -> &'static str {
    "Usage:\n  danzz-runtime-linux --probe\n  danzz-runtime-linux --serve [--socket PATH]"
}

fn parse_args(args: impl IntoIterator<Item = String>) -> Result<CliCommand, String> {
    let mut iter = args.into_iter().skip(1);
    let mut probe = false;
    let mut serve = false;
    let mut socket: Option<PathBuf> = None;

    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "--probe" => probe = true,
            "--serve" => serve = true,
            "--socket" => {
                let value = iter
                    .next()
                    .ok_or_else(|| "--socket requires a path argument".to_string())?;
                socket = Some(PathBuf::from(value));
            }
            "--help" | "-h" => return Ok(CliCommand::Help),
            other => return Err(format!("unknown argument '{other}'")),
        }
    }

    match (probe, serve) {
        (true, false) => {
            if socket.is_some() {
                return Err("--socket is only valid with --serve".to_string());
            }
            Ok(CliCommand::Probe)
        }
        (false, true) => Ok(CliCommand::Serve { socket }),
        (true, true) => Err("--probe and --serve cannot be used together".to_string()),
        (false, false) => Err("specify either --probe or --serve".to_string()),
    }
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };

    let terminate = async {
        if let Ok(mut sigterm) = signal(SignalKind::terminate()) {
            sigterm.recv().await;
        } else {
            std::future::pending::<()>().await;
        }
    };

    tokio::select! {
        _ = ctrl_c => {}
        _ = terminate => {}
    }
}

#[tokio::main]
async fn main() -> ExitCode {
    let command = match parse_args(std::env::args()) {
        Ok(cmd) => cmd,
        Err(err) => {
            eprintln!("error: {err}\n{}", usage());
            return ExitCode::from(2);
        }
    };

    match command {
        CliCommand::Help => {
            println!("{}", usage());
            ExitCode::SUCCESS
        }
        CliCommand::Probe => {
            let session_probe = detect_session().await;
            let capability_matrix = session_probe.capability_matrix();
            let output = ProbeOutput {
                session_probe,
                capability_matrix,
            };
            match serde_json::to_string_pretty(&output) {
                Ok(json) => {
                    println!("{json}");
                    ExitCode::SUCCESS
                }
                Err(err) => {
                    eprintln!("failed to serialize probe output: {err}");
                    ExitCode::FAILURE
                }
            }
        }
        CliCommand::Serve { socket } => {
            let socket_path = match socket {
                Some(path) => path,
                None => match default_socket_path() {
                    Ok(path) => path,
                    Err(err) => {
                        eprintln!("failed to determine socket path: {err}");
                        return ExitCode::FAILURE;
                    }
                },
            };

            let probe = detect_session().await;
            let backend: Arc<dyn RuntimeBackend> = live_backend_from_probe(probe);
            let config = IpcServerConfig::new(socket_path.clone());
            eprintln!(
                "danzz-runtime-linux listening on {}",
                socket_path.display()
            );

            match run_server_with_shutdown(config, backend, shutdown_signal()).await {
                Ok(()) => ExitCode::SUCCESS,
                Err(err) => {
                    eprintln!("server error: {err}");
                    ExitCode::FAILURE
                }
            }
        }
    }
}
