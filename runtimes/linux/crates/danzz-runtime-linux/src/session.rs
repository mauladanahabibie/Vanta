use danzz_runtime_proto::{Capabilities, CapabilityMatrix, LinuxSession};
use serde::{Deserialize, Serialize};
use zbus::fdo::{DBusProxy, PeerProxy};
use zbus::names::BusName;

const PORTAL_BUS_NAME: &str = "org.freedesktop.portal.Desktop";
const PORTAL_OBJECT_PATH: &str = "/org/freedesktop/portal/desktop";
const ATSPI_BUS_NAME: &str = "org.a11y.Bus";
const ATSPI_OBJECT_PATH: &str = "/org/a11y/bus";

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SessionEnv {
    pub xdg_session_type: Option<String>,
    pub xdg_current_desktop: Option<String>,
    pub hyprland_instance_signature: Option<String>,
    pub wayland_display: Option<String>,
    pub display: Option<String>,
}

impl SessionEnv {
    pub fn from_process() -> Self {
        Self {
            xdg_session_type: std::env::var("XDG_SESSION_TYPE").ok(),
            xdg_current_desktop: std::env::var("XDG_CURRENT_DESKTOP").ok(),
            hyprland_instance_signature: std::env::var("HYPRLAND_INSTANCE_SIGNATURE").ok(),
            wayland_display: std::env::var("WAYLAND_DISPLAY").ok(),
            display: std::env::var("DISPLAY").ok(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionProbe {
    pub session: LinuxSession,
    pub portal_available: bool,
    pub atspi_available: bool,
    pub desktop: String,
    pub session_type: String,
}

impl SessionProbe {
    pub fn capability_matrix(&self) -> CapabilityMatrix {
        let capabilities = match self.session {
            LinuxSession::GnomeWayland => Capabilities {
                screen_capture: self.portal_available,
                mouse_input: self.portal_available,
                keyboard_input: self.portal_available,
                accessibility: self.atspi_available,
                window_management: false,
                multi_monitor: true,
                drag_and_drop: self.portal_available,
            },
            LinuxSession::HyprlandWayland => Capabilities {
                screen_capture: self.portal_available,
                mouse_input: self.portal_available,
                keyboard_input: self.portal_available,
                accessibility: self.atspi_available,
                window_management: true,
                multi_monitor: true,
                drag_and_drop: self.portal_available,
            },
            LinuxSession::OtherWayland => Capabilities {
                screen_capture: self.portal_available,
                mouse_input: self.portal_available,
                keyboard_input: self.portal_available,
                accessibility: self.atspi_available,
                window_management: false,
                multi_monitor: self.portal_available,
                drag_and_drop: self.portal_available,
            },
            LinuxSession::X11 => Capabilities {
                screen_capture: true,
                mouse_input: true,
                keyboard_input: true,
                accessibility: self.atspi_available,
                window_management: true,
                multi_monitor: true,
                drag_and_drop: true,
            },
            LinuxSession::Unknown => Capabilities::default(),
        };

        CapabilityMatrix::from_session(self.session, self.desktop.clone(), capabilities)
    }
}

fn non_empty(value: &Option<String>) -> Option<&str> {
    value.as_deref().map(str::trim).filter(|s| !s.is_empty())
}

pub fn classify_session(
    env: &SessionEnv,
    portal_available: bool,
    atspi_available: bool,
) -> SessionProbe {
    let has_hyprland_sig = non_empty(&env.hyprland_instance_signature).is_some();
    let has_wayland_display = non_empty(&env.wayland_display).is_some();
    let has_x_display = non_empty(&env.display).is_some();
    let env_session_type = non_empty(&env.xdg_session_type).map(|s| s.to_ascii_lowercase());
    let desktop_raw = non_empty(&env.xdg_current_desktop);
    let desktop_lower = desktop_raw
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();

    // Prefer live display socket hints over XDG_SESSION_TYPE alone (e.g. XWayland sets DISPLAY too).
    let is_wayland = has_wayland_display
        || has_hyprland_sig
        || (env_session_type.as_deref() == Some("wayland") && !has_x_display);

    let session = if is_wayland {
        if has_hyprland_sig || desktop_lower.contains("hyprland") {
            LinuxSession::HyprlandWayland
        } else if desktop_lower.contains("gnome") {
            LinuxSession::GnomeWayland
        } else {
            LinuxSession::OtherWayland
        }
    } else if has_x_display || env_session_type.as_deref() == Some("x11") {
        LinuxSession::X11
    } else {
        LinuxSession::Unknown
    };

    let desktop = match desktop_raw {
        Some(value) => value.to_string(),
        None if has_hyprland_sig => "Hyprland".to_string(),
        None => "unknown".to_string(),
    };

    SessionProbe {
        session,
        portal_available,
        atspi_available,
        desktop,
        session_type: session.session_type().to_string(),
    }
}

async fn probe_dbus_service(
    conn: &zbus::Connection,
    dbus: &DBusProxy<'_>,
    bus_name: &'static str,
    object_path: &'static str,
) -> bool {
    let Ok(name) = BusName::try_from(bus_name) else {
        return false;
    };

    // Ping triggers D-Bus activation when needed and confirms the service responds.
    if let Ok(peer) = PeerProxy::new(conn, name.clone(), object_path).await {
        if peer.ping().await.is_ok() {
            return true;
        }
    }

    if dbus.name_has_owner(name).await.unwrap_or(false) {
        return true;
    }

    dbus.list_activatable_names()
        .await
        .map(|names| names.iter().any(|n| n.as_str() == bus_name))
        .unwrap_or(false)
}

pub async fn detect_session() -> SessionProbe {
    let env = SessionEnv::from_process();
    let (portal_available, atspi_available) = match zbus::Connection::session().await {
        Ok(conn) => match DBusProxy::new(&conn).await {
            Ok(dbus) => {
                let portal =
                    probe_dbus_service(&conn, &dbus, PORTAL_BUS_NAME, PORTAL_OBJECT_PATH).await;
                let atspi =
                    probe_dbus_service(&conn, &dbus, ATSPI_BUS_NAME, ATSPI_OBJECT_PATH).await;
                (portal, atspi)
            }
            Err(_) => (false, false),
        },
        Err(_) => (false, false),
    };

    classify_session(&env, portal_available, atspi_available)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_gnome_wayland_even_when_xwayland_display_is_present() {
        let env = SessionEnv {
            xdg_session_type: Some("wayland".into()),
            xdg_current_desktop: Some("ubuntu:GNOME".into()),
            hyprland_instance_signature: None,
            wayland_display: Some("wayland-0".into()),
            display: Some(":0".into()),
        };
        let probe = classify_session(&env, true, true);
        assert_eq!(probe.session, LinuxSession::GnomeWayland);
        assert_eq!(probe.session_type, "wayland");
        assert!(probe.portal_available);
        assert!(probe.atspi_available);

        let matrix = probe.capability_matrix();
        assert!(matrix.capabilities.screen_capture);
        assert!(matrix.capabilities.accessibility);
        assert!(!matrix.capabilities.window_management);
    }

    #[test]
    fn classifies_hyprland_by_signature_without_xdg_session_type() {
        let env = SessionEnv {
            xdg_session_type: None,
            xdg_current_desktop: None,
            hyprland_instance_signature: Some("abc123".into()),
            wayland_display: Some("wayland-1".into()),
            display: None,
        };
        let probe = classify_session(&env, true, false);
        assert_eq!(probe.session, LinuxSession::HyprlandWayland);
        assert_eq!(probe.desktop, "Hyprland");
        assert!(probe.capability_matrix().capabilities.window_management);
        assert!(!probe.capability_matrix().capabilities.accessibility);
    }

    #[test]
    fn classifies_x11_when_only_display_is_set() {
        let env = SessionEnv {
            xdg_session_type: None,
            xdg_current_desktop: Some("XFCE".into()),
            hyprland_instance_signature: None,
            wayland_display: None,
            display: Some(":0".into()),
        };
        let probe = classify_session(&env, false, true);
        assert_eq!(probe.session, LinuxSession::X11);
        assert_eq!(probe.session_type, "x11");
    }

    #[test]
    fn classifies_unknown_when_no_session_indicators_exist() {
        let probe = classify_session(&SessionEnv::default(), false, false);
        assert_eq!(probe.session, LinuxSession::Unknown);
        assert_eq!(probe.session_type, "unknown");
        assert_eq!(
            probe.capability_matrix().capabilities,
            Capabilities::default()
        );
    }
}
