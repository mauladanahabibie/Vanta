use std::fs;
use std::io::{ErrorKind, Write};
use std::net::{SocketAddr, TcpStream};
#[cfg(unix)]
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::Duration;

#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GatewayBootstrap {
    pub base_url: String,
    pub ws_url: String,
    pub token: Option<String>,
    pub token_warning: Option<String>,
}

#[derive(Debug, Default)]
pub struct ChildSupervisor {
    runtime_child: Option<Child>,
    agent_server_child: Option<Child>,
}

impl ChildSupervisor {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn set_runtime_child(&mut self, child: Child) {
        Self::terminate_child(&mut self.runtime_child);
        self.runtime_child = Some(child);
    }

    pub fn set_agent_server_child(&mut self, child: Child) {
        Self::terminate_child(&mut self.agent_server_child);
        self.agent_server_child = Some(child);
    }

    pub fn has_children(&self) -> bool {
        self.runtime_child.is_some() || self.agent_server_child.is_some()
    }

    pub fn shutdown_all(&mut self) {
        // Stop agent-server before the runtime daemon it connects to.
        Self::terminate_child(&mut self.agent_server_child);
        Self::terminate_child(&mut self.runtime_child);
    }

    fn terminate_child(slot: &mut Option<Child>) {
        if let Some(mut child) = slot.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

impl Drop for ChildSupervisor {
    fn drop(&mut self) {
        self.shutdown_all();
    }
}

pub fn resolve_auth_token_path_from(
    xdg_data_home: Option<&str>,
    home: Option<&str>,
) -> Option<PathBuf> {
    let base_dir = xdg_data_home
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            home.map(str::trim)
                .filter(|value| !value.is_empty())
                .map(|dir| PathBuf::from(dir).join(".local").join("share"))
        })?;

    Some(base_dir.join("danzz-computer").join("auth.token"))
}

pub fn resolve_auth_token_path_with_override(
    danzz_token_path: Option<&str>,
    xdg_data_home: Option<&str>,
    home: Option<&str>,
) -> Option<PathBuf> {
    if let Some(explicit) = danzz_token_path
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        return Some(PathBuf::from(explicit));
    }
    resolve_auth_token_path_from(xdg_data_home, home)
}

pub fn resolve_auth_token_path() -> Option<PathBuf> {
    let token_override = std::env::var("DANZZ_TOKEN_PATH").ok();
    let xdg = std::env::var("XDG_DATA_HOME").ok();
    let home = std::env::var("HOME").ok();
    resolve_auth_token_path_with_override(
        token_override.as_deref(),
        xdg.as_deref(),
        home.as_deref(),
    )
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SpawnOutcome {
    pub runtime_spawned: bool,
    pub agent_server_spawned: bool,
}

pub fn is_gateway_listening(port: u16) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    TcpStream::connect_timeout(&addr, Duration::from_millis(100)).is_ok()
}

pub fn resolve_auto_spawn_from(auto_spawn_env: Option<&str>, gateway_listening: bool) -> bool {
    match auto_spawn_env.map(str::trim) {
        Some("1") | Some("true") | Some("TRUE") => true,
        Some("0") | Some("false") | Some("FALSE") => false,
        _ => !gateway_listening,
    }
}

pub fn resolve_auto_spawn(port: u16) -> bool {
    let env_val = std::env::var("DANZZ_AUTO_SPAWN").ok();
    resolve_auto_spawn_from(env_val.as_deref(), is_gateway_listening(port))
}

fn resolve_binary_path_from(
    env_override: Option<&str>,
    exe_dir: Option<&Path>,
    sibling_name: &str,
    workspace_rel_paths: &[&str],
) -> Option<PathBuf> {
    if let Some(raw) = env_override
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        let path = PathBuf::from(raw);
        return path.is_file().then_some(path);
    }

    let dir = exe_dir?;
    let sibling = dir.join(sibling_name);
    if sibling.is_file() {
        return Some(sibling);
    }

    for ancestor in dir.ancestors().take(8) {
        for rel in workspace_rel_paths {
            let candidate = ancestor.join(rel);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }

    None
}

pub fn resolve_node_binary_from(
    env_override: Option<&str>,
    path_env: Option<&str>,
    home: Option<&str>,
) -> PathBuf {
    if let Some(raw) = env_override
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        let path = PathBuf::from(raw);
        if path.is_file() {
            return path;
        }
    }

    if let Some(raw_path) = path_env {
        for dir in std::env::split_paths(raw_path) {
            let candidate = dir.join("node");
            if candidate.is_file() {
                return candidate;
            }
        }
    }

    if let Some(home_dir) = home.map(str::trim).filter(|value| !value.is_empty()) {
        let local_node = PathBuf::from(home_dir).join(".local/bin/node");
        if local_node.is_file() {
            return local_node;
        }
    }

    for system_path in ["/usr/local/bin/node", "/usr/bin/node"] {
        let candidate = PathBuf::from(system_path);
        if candidate.is_file() {
            return candidate;
        }
    }

    PathBuf::from("node")
}

pub fn resolve_node_binary() -> PathBuf {
    let env_override = std::env::var("DANZZ_NODE_BIN").ok();
    let path_env = std::env::var("PATH").ok();
    let home = std::env::var("HOME").ok();
    resolve_node_binary_from(env_override.as_deref(), path_env.as_deref(), home.as_deref())
}

pub fn wait_for_gateway_ready(port: u16, token_path: Option<&Path>, timeout: Duration) -> bool {
    let start = std::time::Instant::now();
    loop {
        let token_ready = token_path.is_none_or(Path::is_file);
        if is_gateway_listening(port) && token_ready {
            return true;
        }
        if start.elapsed() >= timeout {
            return false;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[cfg(unix)]
pub enum SingleInstanceOutcome {
    Primary(UnixListener, PathBuf),
    ActivatedExisting,
}

#[cfg(unix)]
pub fn resolve_desktop_socket_path() -> Option<PathBuf> {
    if let Some(runtime_dir) = std::env::var("XDG_RUNTIME_DIR")
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
    {
        return Some(PathBuf::from(runtime_dir).join("danzz-computer").join("desktop.sock"));
    }
    resolve_auth_token_path().and_then(|p| p.parent().map(|d| d.join("desktop.sock")))
}

#[cfg(unix)]
pub fn acquire_single_instance(sock_path: &Path) -> std::io::Result<SingleInstanceOutcome> {
    if let Ok(mut stream) = UnixStream::connect(sock_path) {
        let _ = stream.write_all(b"SHOW\n");
        let _ = stream.flush();
        return Ok(SingleInstanceOutcome::ActivatedExisting);
    }

    if let Some(parent) = sock_path.parent() {
        fs::create_dir_all(parent)?;
        let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
    }
    if sock_path.exists() {
        let _ = fs::remove_file(sock_path);
    }
    let listener = UnixListener::bind(sock_path)?;
    let _ = fs::set_permissions(sock_path, fs::Permissions::from_mode(0o600));
    Ok(SingleInstanceOutcome::Primary(
        listener,
        sock_path.to_path_buf(),
    ))
}

pub fn resolve_runtime_binary() -> Option<PathBuf> {
    let env_override = std::env::var("DANZZ_RUNTIME_BIN").ok();
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|path| path.parent().map(Path::to_path_buf));
    resolve_binary_path_from(
        env_override.as_deref(),
        exe_dir.as_deref(),
        "danzz-runtime-linux",
        &[
            "runtimes/linux/target/release/danzz-runtime-linux",
            "runtimes/linux/target/debug/danzz-runtime-linux",
        ],
    )
}

pub fn resolve_server_binary() -> Option<PathBuf> {
    let env_override = std::env::var("DANZZ_SERVER_BIN").ok();
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|path| path.parent().map(Path::to_path_buf));
    resolve_binary_path_from(
        env_override.as_deref(),
        exe_dir.as_deref(),
        "danzz-agent-server",
        &["apps/agent-server/dist/index.js"],
    )
}

pub fn maybe_spawn_local_services_with_bins(
    supervisor: &mut ChildSupervisor,
    port: u16,
    auto_spawn: bool,
    runtime_bin: Option<&Path>,
    server_bin: Option<&Path>,
) -> Result<SpawnOutcome, String> {
    if !auto_spawn || is_gateway_listening(port) {
        return Ok(SpawnOutcome::default());
    }

    let mut outcome = SpawnOutcome::default();

    if let Some(path) = runtime_bin.filter(|p| p.is_file()) {
        let child = Command::new(path)
            .arg("--serve")
            .stdin(Stdio::null())
            .spawn()
            .map_err(|err| format!("spawn runtime '{}': {err}", path.display()))?;
        supervisor.set_runtime_child(child);
        outcome.runtime_spawned = true;
    }

    if let Some(path) = server_bin.filter(|p| p.is_file()) {
        let mut cmd = if path.extension().and_then(|ext| ext.to_str()) == Some("js") {
            let mut node = Command::new(resolve_node_binary());
            node.arg(path);
            node
        } else {
            Command::new(path)
        };
        let child = cmd
            .arg("--port")
            .arg(port.to_string())
            .stdin(Stdio::null())
            .spawn()
            .map_err(|err| format!("spawn agent-server '{}': {err}", path.display()))?;
        supervisor.set_agent_server_child(child);
        outcome.agent_server_spawned = true;
    }

    Ok(outcome)
}

pub fn maybe_spawn_local_services(
    supervisor: &mut ChildSupervisor,
    port: u16,
    auto_spawn: bool,
) -> Result<SpawnOutcome, String> {
    if !auto_spawn {
        return Ok(SpawnOutcome::default());
    }
    let runtime_bin = resolve_runtime_binary();
    let server_bin = resolve_server_binary();
    maybe_spawn_local_services_with_bins(
        supervisor,
        port,
        auto_spawn,
        runtime_bin.as_deref(),
        server_bin.as_deref(),
    )
}

pub fn load_gateway_bootstrap(token_path: &Path, port: u16) -> GatewayBootstrap {
    let base_url = format!("http://127.0.0.1:{port}");
    let ws_url = format!("ws://127.0.0.1:{port}");

    let metadata = match fs::metadata(token_path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == ErrorKind::NotFound => {
            return GatewayBootstrap {
                base_url,
                ws_url,
                token: None,
                token_warning: Some("auth.token not found; start agent-server first.".to_string()),
            };
        }
        Err(err) => {
            return GatewayBootstrap {
                base_url,
                ws_url,
                token: None,
                token_warning: Some(format!("Unable to inspect auth.token: {err}")),
            };
        }
    };

    #[cfg(unix)]
    {
        let mode = metadata.permissions().mode() & 0o777;
        if (mode & 0o077) != 0 {
            return GatewayBootstrap {
                base_url,
                ws_url,
                token: None,
                token_warning: Some(format!(
                    "Refusing auth.token with overly permissive mode {mode:04o}; expected 0600."
                )),
            };
        }
    }

    match fs::read_to_string(token_path) {
        Ok(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                GatewayBootstrap {
                    base_url,
                    ws_url,
                    token: None,
                    token_warning: Some(
                        "auth.token is empty; restart agent-server to regenerate it.".to_string(),
                    ),
                }
            } else {
                GatewayBootstrap {
                    base_url,
                    ws_url,
                    token: Some(trimmed.to_string()),
                    token_warning: None,
                }
            }
        }
        Err(err) => GatewayBootstrap {
            base_url,
            ws_url,
            token: None,
            token_warning: Some(format!("Unable to read auth.token: {err}")),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn unique_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "danzz-bootstrap-test-{}-{}-{}",
            label,
            std::process::id(),
            nanos
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn resolves_token_path_with_xdg_override_and_home_fallback() {
        assert_eq!(
            resolve_auth_token_path_from(Some("/custom/data"), Some("/home/alice")),
            Some(PathBuf::from("/custom/data/danzz-computer/auth.token"))
        );
        assert_eq!(
            resolve_auth_token_path_from(Some("   "), Some("/home/alice")),
            Some(PathBuf::from(
                "/home/alice/.local/share/danzz-computer/auth.token"
            ))
        );
        assert_eq!(
            resolve_auth_token_path_from(None, Some("/home/alice")),
            Some(PathBuf::from(
                "/home/alice/.local/share/danzz-computer/auth.token"
            ))
        );
        assert_eq!(resolve_auth_token_path_from(None, None), None);
    }

    #[test]
    fn loads_valid_0600_auth_token_and_trims_whitespace() {
        let dir = unique_temp_dir("valid");
        let token_path = dir.join("auth.token");
        fs::write(&token_path, "  secret-bearer-token-123  \n").expect("write token");
        fs::set_permissions(&token_path, fs::Permissions::from_mode(0o600)).expect("chmod 0600");

        let boot = load_gateway_bootstrap(&token_path, 17890);
        assert_eq!(boot.base_url, "http://127.0.0.1:17890");
        assert_eq!(boot.ws_url, "ws://127.0.0.1:17890");
        assert_eq!(boot.token.as_deref(), Some("secret-bearer-token-123"));
        assert_eq!(boot.token_warning, None);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn returns_warning_when_token_file_is_missing() {
        let dir = unique_temp_dir("missing");
        let token_path = dir.join("missing.token");

        let boot = load_gateway_bootstrap(&token_path, 17890);
        assert_eq!(boot.token, None);
        assert_eq!(
            boot.token_warning.as_deref(),
            Some("auth.token not found; start agent-server first.")
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn refuses_group_or_world_readable_token_file() {
        let dir = unique_temp_dir("insecure");
        let token_path = dir.join("auth.token");
        fs::write(&token_path, "leaky-token\n").expect("write token");
        fs::set_permissions(&token_path, fs::Permissions::from_mode(0o644)).expect("chmod 0644");

        let boot = load_gateway_bootstrap(&token_path, 17890);
        assert_eq!(boot.token, None);
        let warning = boot.token_warning.expect("expected warning");
        assert!(
            warning.contains("Refusing auth.token with overly permissive mode"),
            "unexpected warning: {warning}"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn child_supervisor_terminates_and_reaps_children_on_shutdown() {
        let mut supervisor = ChildSupervisor::new();
        let runtime = Command::new("sleep")
            .arg("30")
            .spawn()
            .expect("spawn runtime mock");
        let server = Command::new("sleep")
            .arg("30")
            .spawn()
            .expect("spawn server mock");
        let runtime_pid = runtime.id();
        let server_pid = server.id();

        supervisor.set_runtime_child(runtime);
        supervisor.set_agent_server_child(server);
        assert!(supervisor.has_children());

        supervisor.shutdown_all();
        assert!(!supervisor.has_children());

        assert!(!Path::new(&format!("/proc/{runtime_pid}")).exists());
        assert!(!Path::new(&format!("/proc/{server_pid}")).exists());
    }

    #[test]
    fn child_supervisor_drop_cleans_up_children() {
        let runtime_pid;
        {
            let mut supervisor = ChildSupervisor::new();
            let runtime = Command::new("sleep")
                .arg("30")
                .spawn()
                .expect("spawn runtime mock");
            runtime_pid = runtime.id();
            supervisor.set_runtime_child(runtime);
        }

        assert!(!Path::new(&format!("/proc/{runtime_pid}")).exists());
    }

    fn allocate_unused_port() -> u16 {
        std::net::TcpListener::bind("127.0.0.1:0")
            .expect("bind ephemeral port")
            .local_addr()
            .expect("local addr")
            .port()
    }

    fn write_sleep_script(path: &Path) {
        fs::write(path, "#!/bin/sh\nsleep 30\n").expect("write script");
        #[cfg(unix)]
        fs::set_permissions(path, fs::Permissions::from_mode(0o755)).expect("chmod 0755");
    }

    #[test]
    fn resolves_token_path_with_danzz_token_path_override() {
        assert_eq!(
            resolve_auth_token_path_with_override(
                Some("  /custom/override.token  "),
                Some("/custom/data"),
                Some("/home/alice")
            ),
            Some(PathBuf::from("/custom/override.token"))
        );
        assert_eq!(
            resolve_auth_token_path_with_override(
                Some("   "),
                Some("/custom/data"),
                Some("/home/alice")
            ),
            Some(PathBuf::from("/custom/data/danzz-computer/auth.token"))
        );
    }

    #[test]
    fn maybe_spawn_local_services_skips_when_disabled() {
        let dir = unique_temp_dir("spawn-disabled");
        let rt = dir.join("danzz-runtime-linux");
        let srv = dir.join("danzz-agent-server");
        write_sleep_script(&rt);
        write_sleep_script(&srv);

        let port = allocate_unused_port();
        let mut supervisor = ChildSupervisor::new();

        let direct = maybe_spawn_local_services(&mut supervisor, port, false)
            .expect("disabled direct call succeeds");
        assert_eq!(direct, SpawnOutcome::default());
        assert!(!supervisor.has_children());

        let with_bins = maybe_spawn_local_services_with_bins(
            &mut supervisor,
            port,
            false,
            Some(&rt),
            Some(&srv),
        )
        .expect("disabled call with bins succeeds");
        assert_eq!(with_bins, SpawnOutcome::default());
        assert!(!supervisor.has_children());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn maybe_spawn_local_services_skips_when_binaries_missing() {
        let dir = unique_temp_dir("spawn-missing");
        let missing_rt = dir.join("missing-runtime");
        let missing_srv = dir.join("missing-server");

        let port = allocate_unused_port();
        let mut supervisor = ChildSupervisor::new();

        let outcome = maybe_spawn_local_services_with_bins(
            &mut supervisor,
            port,
            true,
            Some(&missing_rt),
            Some(&missing_srv),
        )
        .expect("missing binaries should not error");
        assert_eq!(outcome, SpawnOutcome::default());
        assert!(!supervisor.has_children());

        let none_outcome = maybe_spawn_local_services_with_bins(
            &mut supervisor,
            port,
            true,
            None,
            None,
        )
        .expect("none binaries should not error");
        assert_eq!(none_outcome, SpawnOutcome::default());
        assert!(!supervisor.has_children());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn maybe_spawn_local_services_skips_when_gateway_already_listening() {
        let dir = unique_temp_dir("spawn-listening");
        let rt = dir.join("danzz-runtime-linux");
        let srv = dir.join("danzz-agent-server");
        write_sleep_script(&rt);
        write_sleep_script(&srv);

        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind listener");
        let port = listener.local_addr().expect("local addr").port();

        let mut supervisor = ChildSupervisor::new();
        let outcome = maybe_spawn_local_services_with_bins(
            &mut supervisor,
            port,
            true,
            Some(&rt),
            Some(&srv),
        )
        .expect("listening port skips spawn");
        assert_eq!(outcome, SpawnOutcome::default());
        assert!(!supervisor.has_children());

        drop(listener);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn maybe_spawn_local_services_registers_and_cleans_up_children() {
        let dir = unique_temp_dir("spawn-active");
        let rt = dir.join("danzz-runtime-linux");
        let srv = dir.join("danzz-agent-server");
        write_sleep_script(&rt);
        write_sleep_script(&srv);

        let port = allocate_unused_port();
        let mut supervisor = ChildSupervisor::new();

        let outcome = maybe_spawn_local_services_with_bins(
            &mut supervisor,
            port,
            true,
            Some(&rt),
            Some(&srv),
        )
        .expect("spawns mock services");
        assert_eq!(
            outcome,
            SpawnOutcome {
                runtime_spawned: true,
                agent_server_spawned: true,
            }
        );
        assert!(supervisor.has_children());

        supervisor.shutdown_all();
        assert!(!supervisor.has_children());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn resolves_node_binary_from_override_path_and_home_local_bin() {
        let dir = unique_temp_dir("node-resolve");
        let override_bin = dir.join("custom-node");
        let path_dir = dir.join("bin");
        let path_bin = path_dir.join("node");
        let fake_home = dir.join("home");
        let local_bin = fake_home.join(".local/bin");
        let local_node = local_bin.join("node");

        fs::create_dir_all(&path_dir).expect("create path dir");
        fs::create_dir_all(&local_bin).expect("create local bin dir");
        write_sleep_script(&override_bin);
        write_sleep_script(&path_bin);
        write_sleep_script(&local_node);

        // 1. DANZZ_NODE_BIN override wins when it points to a real file.
        assert_eq!(
            resolve_node_binary_from(
                override_bin.to_str(),
                path_dir.to_str(),
                fake_home.to_str(),
            ),
            override_bin
        );

        // 2. PATH entry is used when no valid override exists.
        assert_eq!(
            resolve_node_binary_from(None, path_dir.to_str(), fake_home.to_str()),
            path_bin
        );

        // 3. $HOME/.local/bin/node fallback works under minimal PATH.
        assert_eq!(
            resolve_node_binary_from(None, Some("/nonexistent/bin"), fake_home.to_str()),
            local_node
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn wait_for_gateway_ready_returns_true_when_listener_and_token_exist() {
        let dir = unique_temp_dir("wait-ready");
        let token_path = dir.join("auth.token");
        fs::write(&token_path, "tok\n").expect("write token");
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind listener");
        let port = listener.local_addr().expect("local addr").port();

        assert!(wait_for_gateway_ready(
            port,
            Some(&token_path),
            Duration::from_millis(250),
        ));

        drop(listener);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn wait_for_gateway_ready_times_out_when_not_ready() {
        let dir = unique_temp_dir("wait-timeout");
        let missing_token = dir.join("missing.token");
        let port = allocate_unused_port();

        assert!(!wait_for_gateway_ready(
            port,
            Some(&missing_token),
            Duration::from_millis(120),
        ));

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn single_instance_activates_existing_listener_instead_of_duplicating() {
        use std::io::Read;

        let dir = unique_temp_dir("single-instance");
        let sock = dir.join("desktop.sock");

        let listener = match acquire_single_instance(&sock).expect("first bind") {
            SingleInstanceOutcome::Primary(l, _) => l,
            SingleInstanceOutcome::ActivatedExisting => panic!("expected primary instance"),
        };

        let second = acquire_single_instance(&sock).expect("second connect");
        assert!(matches!(second, SingleInstanceOutcome::ActivatedExisting));

        let (mut conn, _) = listener.accept().expect("accept activation signal");
        let mut msg = String::new();
        conn.read_to_string(&mut msg).expect("read signal");
        assert_eq!(msg.trim(), "SHOW");

        drop(listener);
        let _ = fs::remove_dir_all(&dir);
    }
}
