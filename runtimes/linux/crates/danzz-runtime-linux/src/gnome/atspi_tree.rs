use crate::backend::{AccessibilityTreeParams, ActionResult, ClickElementParams};
use atspi::proxy::accessible::{AccessibleProxy, ObjectRefExt};
use atspi::proxy::proxy_ext::ProxyExt;
use atspi::zbus::fdo::DBusProxy as AtspiDBusProxy;
use atspi::zbus::names::BusName as AtspiBusName;
use atspi::zbus::proxy::CacheProperties;
use atspi::zbus::zvariant::ObjectPath as AtspiObjectPath;
use atspi::{AccessibilityConnection, CoordType, Interface, Role, State};
use danzz_runtime_proto::{AccessibilityNode, Rectangle, RpcError, WindowInfo};
use serde_json::json;
use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use tokio::sync::RwLock;

pub const DEFAULT_ATSPI_DEPTH: u32 = 8;
pub const MAX_ATSPI_DEPTH: u32 = 20;
// shortcut: max 500 nodes per query, upgrade to streaming cursor if needed
pub const MAX_ATSPI_NODES: usize = 500;
const MAX_TEXT_VALUE_CHARS: i32 = 256;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RawAtspiNode {
    pub id: String,
    pub role: String,
    pub name: Option<String>,
    pub value: Option<String>,
    pub bounds: Option<Rectangle>,
    pub actions: Vec<String>,
    pub focused: Option<bool>,
    pub enabled: Option<bool>,
    pub children: Vec<RawAtspiNode>,
}

/// Normalize raw AT-SPI nodes into `AccessibilityNode` trees bounded by `max_depth` and `MAX_ATSPI_NODES`.
pub fn normalize_atspi_tree(
    roots: &[RawAtspiNode],
    max_depth: Option<u32>,
) -> Result<Vec<AccessibilityNode>, RpcError> {
    let depth_limit = max_depth.unwrap_or(DEFAULT_ATSPI_DEPTH);
    if !(1..=MAX_ATSPI_DEPTH).contains(&depth_limit) {
        return Err(RpcError::invalid_argument(format!(
            "max_depth must be between 1 and {MAX_ATSPI_DEPTH}"
        )));
    }

    let mut remaining = MAX_ATSPI_NODES;
    Ok(normalize_level(roots, 1, depth_limit, &mut remaining))
}

fn normalize_level(
    nodes: &[RawAtspiNode],
    depth: u32,
    max_depth: u32,
    remaining: &mut usize,
) -> Vec<AccessibilityNode> {
    let mut out = Vec::new();
    for raw in nodes {
        if *remaining == 0 {
            break;
        }
        *remaining -= 1;

        let children = if depth < max_depth && !raw.children.is_empty() && *remaining > 0 {
            let normalized = normalize_level(&raw.children, depth + 1, max_depth, remaining);
            if normalized.is_empty() {
                None
            } else {
                Some(normalized)
            }
        } else {
            None
        };

        out.push(AccessibilityNode {
            id: raw.id.clone(),
            role: normalize_role_name(&raw.role),
            name: normalize_optional_text(raw.name.as_deref()),
            value: normalize_optional_text(raw.value.as_deref()),
            bounds: raw.bounds,
            actions: raw.actions.clone(),
            focused: raw.focused,
            enabled: raw.enabled,
            children,
        });
    }
    out
}

fn normalize_role_name(role: &str) -> String {
    role.trim().to_ascii_lowercase().replace(' ', "-")
}

fn normalize_optional_text(text: Option<&str>) -> Option<String> {
    text.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AtspiActionPlan {
    DoAction(i32),
    GrabFocus,
}

/// Resolve how to execute an accessibility action without blindly falling back to action index 0.
pub fn plan_atspi_element_action(
    action: &str,
    has_action_iface: bool,
    available_actions: &[String],
    has_component_iface: bool,
) -> Result<AtspiActionPlan, RpcError> {
    let preferred: &[&str] = match action {
        "invoke" => &["click", "press", "activate", "open", "jump"],
        "select" => &["select", "activate", "click"],
        "toggle" => &["toggle", "check", "click", "activate"],
        other => {
            return Err(RpcError::invalid_argument(format!(
                "unsupported element action '{other}'"
            )));
        }
    };

    if has_action_iface {
        for pref in preferred {
            if let Some(idx) = available_actions
                .iter()
                .position(|a| a.to_ascii_lowercase().contains(pref))
            {
                return Ok(AtspiActionPlan::DoAction(idx as i32));
            }
        }
    }

    if action == "select" && has_component_iface {
        return Ok(AtspiActionPlan::GrabFocus);
    }

    Err(RpcError::capability_unavailable(format!(
        "element does not support a matching AT-SPI action for '{action}'"
    )))
}

#[derive(Debug, Clone)]
struct ElementTarget {
    bus_name: String,
    object_path: String,
}

pub struct AtspiAdapter {
    elements: RwLock<HashMap<String, ElementTarget>>,
    generation: AtomicU64,
}

impl Default for AtspiAdapter {
    fn default() -> Self {
        Self::new()
    }
}

impl AtspiAdapter {
    pub fn new() -> Self {
        Self {
            elements: RwLock::new(HashMap::new()),
            generation: AtomicU64::new(0),
        }
    }

    fn allocate_generation(&self) -> u64 {
        self.generation.fetch_add(1, Ordering::Relaxed) + 1
    }

    /// Replace the active element registry with synthetic targets (used in unit tests).
    pub async fn replace_snapshot_for_test(&self, targets: Vec<(&str, &str)>) -> Vec<String> {
        let generation = self.allocate_generation();
        let mut new_map = HashMap::with_capacity(targets.len());
        let mut ids = Vec::with_capacity(targets.len());
        for (idx, (bus_name, object_path)) in targets.into_iter().enumerate() {
            let id = format!("el_{generation}_{idx}");
            new_map.insert(
                id.clone(),
                ElementTarget {
                    bus_name: bus_name.to_string(),
                    object_path: object_path.to_string(),
                },
            );
            ids.push(id);
        }
        let mut guard = self.elements.write().await;
        *guard = new_map;
        ids
    }

    pub async fn get_windows(&self) -> Result<Vec<WindowInfo>, RpcError> {
        let conn = connect_atspi().await?;
        let root = conn
            .root_accessible_on_registry()
            .await
            .map_err(|err| RpcError::internal_error(format!("AT-SPI root lookup failed: {err}")))?;
        let apps = root
            .get_children()
            .await
            .map_err(|err| RpcError::internal_error(format!("AT-SPI registry list failed: {err}")))?;
        let dbus = AtspiDBusProxy::new(conn.connection()).await.ok();

        let mut windows = Vec::new();
        for app_ref in apps {
            if app_ref.is_null() {
                continue;
            }
            let Ok(app_proxy) = app_ref.as_accessible_proxy(conn.connection()).await else {
                continue;
            };
            let app_name = app_proxy
                .name()
                .await
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "unknown".to_string());
            let bus_name = app_ref.name_as_str().unwrap_or_default().to_string();
            let pid = lookup_bus_pid(dbus.as_ref(), &bus_name).await;

            let Ok(children) = app_proxy.get_children().await else {
                continue;
            };
            for child_ref in children {
                if child_ref.is_null() {
                    continue;
                }
                let Ok(win_proxy) = child_ref.as_accessible_proxy(conn.connection()).await else {
                    continue;
                };
                let Ok(role) = win_proxy.get_role().await else {
                    continue;
                };
                if !is_window_role(role) {
                    continue;
                }
                let title = win_proxy.name().await.unwrap_or_default();
                let state = win_proxy.get_state().await.ok();
                let focused = state
                    .as_ref()
                    .is_some_and(|s| s.contains(State::Active) || s.contains(State::Focused));
                let minimized = state.as_ref().map(|s| s.contains(State::Iconified));
                let bounds = read_component_bounds(&win_proxy)
                    .await
                    .unwrap_or(Rectangle {
                        x: 0,
                        y: 0,
                        width: 0,
                        height: 0,
                    });
                let child_bus = child_ref.name_as_str().unwrap_or(&bus_name);
                let child_path = child_ref.path_as_str();
                windows.push(WindowInfo {
                    id: format!("{child_bus}:{child_path}"),
                    title,
                    app_name: app_name.clone(),
                    pid,
                    bounds,
                    focused,
                    minimized,
                    display_id: None,
                });
            }
        }
        Ok(windows)
    }

    pub async fn get_accessibility_tree(
        &self,
        params: AccessibilityTreeParams,
    ) -> Result<Vec<AccessibilityNode>, RpcError> {
        let depth_limit = params.max_depth.unwrap_or(DEFAULT_ATSPI_DEPTH);
        if !(1..=MAX_ATSPI_DEPTH).contains(&depth_limit) {
            return Err(RpcError::invalid_argument(format!(
                "max_depth must be between 1 and {MAX_ATSPI_DEPTH}"
            )));
        }

        let conn = connect_atspi().await?;
        let generation = self.allocate_generation();
        let mut next_id: usize = 0;
        let mut remaining = MAX_ATSPI_NODES;
        let mut new_map = HashMap::new();
        let mut raw_roots = Vec::new();

        if let Some(window_id) = params.window_id.as_deref() {
            let (bus_name, object_path) = parse_window_id(window_id)?;
            let proxy = build_accessible_proxy(conn.connection(), bus_name, object_path).await?;
            if let Some(node) = collect_raw_node(
                &conn,
                &proxy,
                bus_name,
                object_path,
                1,
                depth_limit,
                generation,
                &mut remaining,
                &mut next_id,
                &mut new_map,
            )
            .await
            {
                raw_roots.push(node);
            }
        } else {
            let root = conn.root_accessible_on_registry().await.map_err(|err| {
                RpcError::internal_error(format!("AT-SPI root lookup failed: {err}"))
            })?;
            let apps = root.get_children().await.map_err(|err| {
                RpcError::internal_error(format!("AT-SPI registry list failed: {err}"))
            })?;
            for app_ref in apps {
                if remaining == 0 {
                    break;
                }
                if app_ref.is_null() {
                    continue;
                }
                let Some(bus) = app_ref.name_as_str() else {
                    continue;
                };
                let path = app_ref.path_as_str();
                let Ok(app_proxy) = app_ref.as_accessible_proxy(conn.connection()).await else {
                    continue;
                };
                if let Some(node) = collect_raw_node(
                    &conn,
                    &app_proxy,
                    bus,
                    path,
                    1,
                    depth_limit,
                    generation,
                    &mut remaining,
                    &mut next_id,
                    &mut new_map,
                )
                .await
                {
                    raw_roots.push(node);
                }
            }
        }

        let normalized = normalize_atspi_tree(&raw_roots, Some(depth_limit))?;
        let mut guard = self.elements.write().await;
        *guard = new_map;
        Ok(normalized)
    }

    pub async fn click_element(&self, params: ClickElementParams) -> Result<ActionResult, RpcError> {
        if params.element_id.is_empty() {
            return Err(RpcError::invalid_argument("element_id must not be empty"));
        }
        if !matches!(params.action.as_str(), "invoke" | "select" | "toggle") {
            return Err(RpcError::invalid_argument(format!(
                "unsupported element action '{}'",
                params.action
            )));
        }

        let target = {
            let guard = self.elements.read().await;
            guard.get(&params.element_id).cloned()
        }
        .ok_or_else(|| {
            RpcError::element_not_found(format!(
                "accessibility element '{}' was not found",
                params.element_id
            ))
        })?;

        let conn = connect_atspi().await?;
        let proxy =
            build_accessible_proxy(conn.connection(), &target.bus_name, &target.object_path)
                .await?;
        let proxies = proxy.proxies().await.map_err(|err| {
            RpcError::element_not_found(format!(
                "accessibility element '{}' is no longer reachable: {err}",
                params.element_id
            ))
        })?;

        let action_proxy = proxies.action().await.ok();
        let component_proxy = proxies.component().await.ok();
        let action_names = if let Some(ref ap) = action_proxy {
            ap.get_actions()
                .await
                .map_err(|err| {
                    RpcError::element_not_found(format!(
                        "accessibility element '{}' actions are no longer reachable: {err}",
                        params.element_id
                    ))
                })?
                .into_iter()
                .map(|a| a.name)
                .collect()
        } else {
            Vec::new()
        };

        let plan = plan_atspi_element_action(
            &params.action,
            action_proxy.is_some(),
            &action_names,
            component_proxy.is_some(),
        )?;

        let executed = match plan {
            AtspiActionPlan::DoAction(idx) => action_proxy
                .ok_or_else(|| RpcError::capability_unavailable("AT-SPI Action proxy missing"))?
                .do_action(idx)
                .await
                .map_err(|err| {
                    RpcError::internal_error(format!("AT-SPI do_action failed: {err}"))
                })?,
            AtspiActionPlan::GrabFocus => component_proxy
                .ok_or_else(|| RpcError::capability_unavailable("AT-SPI Component proxy missing"))?
                .grab_focus()
                .await
                .map_err(|err| {
                    RpcError::internal_error(format!("AT-SPI grab_focus failed: {err}"))
                })?,
        };

        Ok(ActionResult::with_details(json!({
            "element_id": params.element_id,
            "action": params.action,
            "executed": executed
        })))
    }
}

#[allow(clippy::too_many_arguments)]
fn collect_raw_node<'a>(
    conn: &'a AccessibilityConnection,
    proxy: &'a AccessibleProxy<'a>,
    bus_name: &'a str,
    object_path: &'a str,
    depth: u32,
    max_depth: u32,
    generation: u64,
    remaining: &'a mut usize,
    next_id: &'a mut usize,
    element_map: &'a mut HashMap<String, ElementTarget>,
) -> Pin<Box<dyn Future<Output = Option<RawAtspiNode>> + Send + 'a>> {
    Box::pin(async move {
        if *remaining == 0 {
            return None;
        }
        *remaining -= 1;

        let element_id = format!("el_{generation}_{}", *next_id);
        *next_id += 1;
        element_map.insert(
            element_id.clone(),
            ElementTarget {
                bus_name: bus_name.to_string(),
                object_path: object_path.to_string(),
            },
        );

        let role_enum = proxy.get_role().await.unwrap_or(Role::Invalid);
        let role = role_enum.name().to_string();
        let name = proxy.name().await.ok();
        let state = proxy.get_state().await.ok();
        let focused = state.as_ref().map(|s| s.contains(State::Focused));
        let enabled = state.as_ref().map(|s| s.contains(State::Enabled));

        let mut bounds = None;
        let mut actions = Vec::new();
        let mut value = None;

        if let Ok(proxies) = proxy.proxies().await {
            if let Ok(component) = proxies.component().await {
                if let Ok((x, y, w, h)) = component.get_extents(CoordType::Screen).await {
                    if w >= 0 && h >= 0 {
                        bounds = Some(Rectangle {
                            x,
                            y,
                            width: w as u32,
                            height: h as u32,
                        });
                    }
                }
            }
            if let Ok(action_proxy) = proxies.action().await {
                if let Ok(list) = action_proxy.get_actions().await {
                    actions = list.into_iter().map(|a| a.name).collect();
                }
            }
            if role_enum != Role::PasswordText {
                if let Ok(value_proxy) = proxies.value().await {
                    if let Ok(num) = value_proxy.current_value().await {
                        value = Some(num.to_string());
                    }
                } else if let Ok(text_proxy) = proxies.text().await {
                    if let Ok(count) = text_proxy.character_count().await {
                        let end = count.clamp(0, MAX_TEXT_VALUE_CHARS);
                        if end > 0 {
                            if let Ok(txt) = text_proxy.get_text(0, end).await {
                                value = Some(txt);
                            }
                        }
                    }
                }
            }
        }

        let mut children = Vec::new();
        if depth < max_depth && *remaining > 0 {
            if let Ok(child_refs) = proxy.get_children().await {
                for child_ref in child_refs {
                    if *remaining == 0 {
                        break;
                    }
                    if child_ref.is_null() {
                        continue;
                    }
                    let Some(child_bus) = child_ref.name_as_str() else {
                        continue;
                    };
                    let child_path = child_ref.path_as_str();
                    let Ok(child_proxy) = child_ref.as_accessible_proxy(conn.connection()).await
                    else {
                        continue;
                    };
                    if let Some(child_node) = collect_raw_node(
                        conn,
                        &child_proxy,
                        child_bus,
                        child_path,
                        depth + 1,
                        max_depth,
                        generation,
                        remaining,
                        next_id,
                        element_map,
                    )
                    .await
                    {
                        children.push(child_node);
                    }
                }
            }
        }

        Some(RawAtspiNode {
            id: element_id,
            role,
            name,
            value,
            bounds,
            actions,
            focused,
            enabled,
            children,
        })
    })
}

async fn connect_atspi() -> Result<AccessibilityConnection, RpcError> {
    AccessibilityConnection::new().await.map_err(|err| {
        RpcError::capability_unavailable(format!("AT-SPI2 accessibility bus unavailable: {err}"))
    })
}

async fn build_accessible_proxy<'a>(
    conn: &'a atspi::zbus::Connection,
    bus_name: &str,
    object_path: &str,
) -> Result<AccessibleProxy<'a>, RpcError> {
    let dest = AtspiBusName::try_from(bus_name.to_string()).map_err(|err| {
        RpcError::invalid_argument(format!("invalid AT-SPI bus name '{bus_name}': {err}"))
    })?;
    let path = AtspiObjectPath::try_from(object_path.to_string()).map_err(|err| {
        RpcError::invalid_argument(format!("invalid AT-SPI object path '{object_path}': {err}"))
    })?;

    AccessibleProxy::builder(conn)
        .destination(dest)
        .and_then(|b| b.path(path))
        .map_err(|err| RpcError::internal_error(format!("AT-SPI proxy path error: {err}")))?
        .cache_properties(CacheProperties::No)
        .build()
        .await
        .map_err(|err| RpcError::internal_error(format!("AT-SPI proxy build failed: {err}")))
}

fn parse_window_id(window_id: &str) -> Result<(&str, &str), RpcError> {
    let Some((bus, path)) = window_id.rsplit_once(':') else {
        return Err(RpcError::invalid_argument(format!(
            "invalid AT-SPI window_id '{window_id}'"
        )));
    };
    if bus.is_empty() || !path.starts_with('/') {
        return Err(RpcError::invalid_argument(format!(
            "invalid AT-SPI window_id '{window_id}'"
        )));
    }
    Ok((bus, path))
}

async fn read_component_bounds(proxy: &AccessibleProxy<'_>) -> Option<Rectangle> {
    let ifaces = proxy.get_interfaces().await.ok()?;
    if !ifaces.contains(Interface::Component) {
        return None;
    }
    let proxies = proxy.proxies().await.ok()?;
    let comp = proxies.component().await.ok()?;
    let (x, y, w, h) = comp.get_extents(CoordType::Screen).await.ok()?;
    if w < 0 || h < 0 {
        return None;
    }
    Some(Rectangle {
        x,
        y,
        width: w as u32,
        height: h as u32,
    })
}

async fn lookup_bus_pid(dbus: Option<&AtspiDBusProxy<'_>>, bus_name: &str) -> Option<u32> {
    let dbus = dbus?;
    let name = AtspiBusName::try_from(bus_name.to_string()).ok()?;
    dbus.get_connection_unix_process_id(name).await.ok()
}

fn is_window_role(role: Role) -> bool {
    matches!(
        role,
        Role::Frame
            | Role::Dialog
            | Role::Window
            | Role::Alert
            | Role::FileChooser
            | Role::ColorChooser
            | Role::FontChooser
    )
}
