use danzz_runtime_linux::backend::{
    live_backend_from_probe, CaptureScreenParams, ClickElementParams, FocusWindowParams,
    LaunchAppParams, RuntimeBackend,
};
use danzz_runtime_linux::gnome::atspi_tree::{
    normalize_atspi_tree, plan_atspi_element_action, AtspiActionPlan, AtspiAdapter, RawAtspiNode,
    MAX_ATSPI_NODES,
};
use danzz_runtime_linux::gnome::pipewire_capture::{
    encode_frame_bytes, PipeWireStreamHandle, RawVideoFrame, SharedFrameState,
};
use danzz_runtime_linux::gnome::portal::{
    compute_mutter_displays, key_name_to_keysym, match_streams_to_displays, resolve_display_point,
    validate_cursor_mode_flag, PortalStreamInfo, RawMutterDisplayInput,
};
use danzz_runtime_linux::gnome::GnomeWaylandBackend;
use danzz_runtime_linux::session::SessionProbe;
use danzz_runtime_proto::{clamp_display_point, DisplayGeometry, ErrorCode, LinuxSession};
use image::{GenericImageView, ImageFormat};
use std::sync::Arc;
use std::time::Duration;

fn sample_displays() -> Vec<DisplayGeometry> {
    vec![
        DisplayGeometry {
            id: "DP-1".to_string(),
            name: "Primary".to_string(),
            origin_x: 0,
            origin_y: 0,
            width: 1920,
            height: 1080,
            scale_factor: 1.0,
            rotation: 0,
            is_primary: true,
        },
        DisplayGeometry {
            id: "DP-2".to_string(),
            name: "Left HiDPI".to_string(),
            origin_x: -1920,
            origin_y: 0,
            width: 1280,
            height: 720,
            scale_factor: 1.5,
            rotation: 0,
            is_primary: false,
        },
    ]
}

#[test]
fn pipewire_encode_bgra_with_stride_to_png_preserves_rgba_pixels() {
    // 2x2 BGRA image with 12-byte stride (8 pixel bytes + 4 padding bytes per row).
    let width = 2;
    let height = 2;
    let stride = 12;
    let bgra = vec![
        // Row 0: (B=10, G=20, R=30, A=255), (B=40, G=50, R=60, A=255), pad(4)
        10, 20, 30, 255, 40, 50, 60, 255, 0xAA, 0xBB, 0xCC, 0xDD,
        // Row 1: (B=70, G=80, R=90, A=255), (B=100, G=110, R=120, A=255), pad(4)
        70, 80, 90, 255, 100, 110, 120, 255, 0x11, 0x22, 0x33, 0x44,
    ];

    let png_bytes =
        encode_frame_bytes(&bgra, width, height, stride, true, ImageFormat::Png, 80)
            .expect("BGRA to PNG encoding should succeed");
    assert_eq!(&png_bytes[..8], b"\x89PNG\r\n\x1a\n");

    let decoded = image::load_from_memory_with_format(&png_bytes, ImageFormat::Png)
        .expect("encoded PNG should decode cleanly");
    assert_eq!(decoded.dimensions(), (2, 2));
    let rgba = decoded.to_rgba8();
    assert_eq!(rgba.get_pixel(0, 0).0, [30, 20, 10, 255]);
    assert_eq!(rgba.get_pixel(1, 0).0, [60, 50, 40, 255]);
    assert_eq!(rgba.get_pixel(0, 1).0, [90, 80, 70, 255]);
    assert_eq!(rgba.get_pixel(1, 1).0, [120, 110, 100, 255]);
}

#[test]
fn pipewire_encode_rgba_with_stride_to_jpeg_and_rejects_bad_inputs() {
    let width = 2;
    let height = 2;
    let stride = 12;
    let rgba = vec![
        200, 100, 50, 255, 10, 20, 30, 255, 0, 0, 0, 0, // row 0
        40, 80, 120, 255, 255, 255, 255, 255, 0, 0, 0, 0, // row 1
    ];

    let jpeg_bytes =
        encode_frame_bytes(&rgba, width, height, stride, false, ImageFormat::Jpeg, 85)
            .expect("RGBA to JPEG encoding should succeed");
    assert_eq!(&jpeg_bytes[..2], &[0xFF, 0xD8]);

    let decoded = image::load_from_memory_with_format(&jpeg_bytes, ImageFormat::Jpeg)
        .expect("encoded JPEG should decode cleanly");
    assert_eq!(decoded.dimensions(), (2, 2));

    let bad_stride = encode_frame_bytes(&rgba, 2, 2, 4, false, ImageFormat::Png, 80).unwrap_err();
    assert_eq!(bad_stride.code, ErrorCode::InvalidArgument);

    let bad_quality =
        encode_frame_bytes(&rgba, 2, 2, 12, false, ImageFormat::Jpeg, 10).unwrap_err();
    assert_eq!(bad_quality.code, ErrorCode::InvalidArgument);

    let short_buf =
        encode_frame_bytes(&rgba[..8], 2, 2, 12, false, ImageFormat::Png, 80).unwrap_err();
    assert_eq!(short_buf.code, ErrorCode::InvalidArgument);
}

#[test]
fn key_name_mapping_covers_modifiers_navigation_and_chars() {
    assert_eq!(key_name_to_keysym("ctrl"), Ok(0xffe3));
    assert_eq!(key_name_to_keysym("ALT"), Ok(0xffe9));
    assert_eq!(key_name_to_keysym("shift"), Ok(0xffe1));
    assert_eq!(key_name_to_keysym("super"), Ok(0xffeb));
    assert_eq!(key_name_to_keysym("Return"), Ok(0xff0d));
    assert_eq!(key_name_to_keysym("enter"), Ok(0xff0d));
    assert_eq!(key_name_to_keysym("Escape"), Ok(0xff1b));
    assert_eq!(key_name_to_keysym("tab"), Ok(0xff09));
    assert_eq!(key_name_to_keysym("BackSpace"), Ok(0xff08));
    assert_eq!(key_name_to_keysym("space"), Ok(0x0020));
    assert_eq!(key_name_to_keysym("up"), Ok(0xff52));
    assert_eq!(key_name_to_keysym("down"), Ok(0xff54));
    assert_eq!(key_name_to_keysym("left"), Ok(0xff51));
    assert_eq!(key_name_to_keysym("right"), Ok(0xff53));
    assert_eq!(key_name_to_keysym("a"), Ok(0x0061));
    assert_eq!(key_name_to_keysym("A"), Ok(0x0041));
    assert_eq!(key_name_to_keysym("F5"), Ok(0xffc2));

    let err = key_name_to_keysym("NonExistentKeyXYZ").unwrap_err();
    assert_eq!(err.code, ErrorCode::InvalidArgument);
}

#[test]
fn atspi_tree_normalizes_and_truncates_by_depth_and_node_cap() {
    let deep_tree = vec![RawAtspiNode {
        id: "el_0".into(),
        role: "Frame".into(),
        name: Some("App Window".into()),
        value: Some("".into()),
        bounds: None,
        actions: vec![],
        focused: Some(true),
        enabled: Some(true),
        children: vec![RawAtspiNode {
            id: "el_1".into(),
            role: "panel".into(),
            name: Some("".into()),
            value: None,
            bounds: None,
            actions: vec![],
            focused: Some(false),
            enabled: Some(true),
            children: vec![RawAtspiNode {
                id: "el_2".into(),
                role: "push button".into(),
                name: Some("Save".into()),
                value: None,
                bounds: None,
                actions: vec!["click".into()],
                focused: Some(false),
                enabled: Some(true),
                children: vec![],
            }],
        }],
    }];

    let depth1 = normalize_atspi_tree(&deep_tree, Some(1)).expect("depth 1 should succeed");
    assert_eq!(depth1.len(), 1);
    assert_eq!(depth1[0].role, "frame");
    assert_eq!(depth1[0].value, None);
    assert!(depth1[0].children.is_none());

    let depth2 = normalize_atspi_tree(&deep_tree, Some(2)).expect("depth 2 should succeed");
    let level1 = depth2[0].children.as_ref().expect("level 1 children expected");
    assert_eq!(level1.len(), 1);
    assert_eq!(level1[0].name, None);
    assert!(level1[0].children.is_none());

    let depth3 = normalize_atspi_tree(&deep_tree, Some(3)).expect("depth 3 should succeed");
    let level2 = depth3[0].children.as_ref().unwrap()[0]
        .children
        .as_ref()
        .expect("level 2 children expected");
    assert_eq!(level2[0].role, "push-button");
    assert_eq!(level2[0].name.as_deref(), Some("Save"));

    assert_eq!(
        normalize_atspi_tree(&deep_tree, Some(0)).unwrap_err().code,
        ErrorCode::InvalidArgument
    );
    assert_eq!(
        normalize_atspi_tree(&deep_tree, Some(21)).unwrap_err().code,
        ErrorCode::InvalidArgument
    );

    // Verify 500-node cap stops before emitting all 650 nodes.
    let many_children: Vec<RawAtspiNode> = (0..650)
        .map(|idx| RawAtspiNode {
            id: format!("el_{idx}"),
            role: "list item".into(),
            name: Some(format!("Item {idx}")),
            value: None,
            bounds: None,
            actions: vec![],
            focused: None,
            enabled: Some(true),
            children: vec![],
        })
        .collect();
    let capped = normalize_atspi_tree(&many_children, Some(8)).expect("cap should succeed");
    assert_eq!(capped.len(), MAX_ATSPI_NODES);
}

#[tokio::test]
async fn gnome_wayland_backend_reports_no_window_management_and_rejects_focus() {
    let probe = SessionProbe {
        session: LinuxSession::GnomeWayland,
        portal_available: true,
        atspi_available: true,
        desktop: "GNOME".to_string(),
        session_type: "wayland".to_string(),
    };
    let backend = GnomeWaylandBackend::from_probe(probe);

    let caps = backend.get_capabilities().await.unwrap();
    assert!(!caps.capabilities.window_management);
    assert!(caps.capabilities.screen_capture);
    assert!(caps.capabilities.accessibility);

    let err = backend
        .focus_window(FocusWindowParams {
            window_id: "win_1".to_string(),
        })
        .await
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::CapabilityUnavailable);
}

#[test]
fn display_bounds_validation_rejects_out_of_bounds_and_maps_stream_coords() {
    let displays = sample_displays();

    let (disp, sx, sy) =
        resolve_display_point(&displays, Some("DP-1"), 960, 540).expect("point on DP-1 is valid");
    assert_eq!(disp.id, "DP-1");
    assert!((sx - 960.0).abs() < f64::EPSILON);
    assert!((sy - 540.0).abs() < f64::EPSILON);

    // On DP-2: origin (-1920, 0), logical 1280x720 at scale 1.5 => physical 1920x1080 => [-1920, 0) x [0, 1080).
    let (disp2, sx2, sy2) =
        resolve_display_point(&displays, None, -960, 540).expect("point on DP-2 is valid");
    assert_eq!(disp2.id, "DP-2");
    assert!((sx2 - 640.0).abs() < 1e-6);
    assert!((sy2 - 360.0).abs() < 1e-6);

    let oob_x = resolve_display_point(&displays, Some("DP-1"), 1920, 540).unwrap_err();
    assert_eq!(oob_x.code, ErrorCode::OutOfBounds);

    let oob_any = resolve_display_point(&displays, None, 5000, 5000).unwrap_err();
    assert_eq!(oob_any.code, ErrorCode::OutOfBounds);
}

#[tokio::test]
async fn live_backend_from_probe_wires_gnome_wayland_and_validates_inputs() {
    let gnome_probe = SessionProbe {
        session: LinuxSession::GnomeWayland,
        portal_available: true,
        atspi_available: true,
        desktop: "GNOME".to_string(),
        session_type: "wayland".to_string(),
    };
    let backend = live_backend_from_probe(gnome_probe);
    let info = backend.get_info().await.unwrap();
    assert_eq!(info.session, LinuxSession::GnomeWayland);
    assert!(!info.capabilities.window_management);

    let focus_err = backend
        .focus_window(FocusWindowParams {
            window_id: "win_1".into(),
        })
        .await
        .unwrap_err();
    assert_eq!(focus_err.code, ErrorCode::CapabilityUnavailable);
    assert!(focus_err.message.contains("GNOME Wayland"));

    let missing_el = backend
        .click_element(ClickElementParams {
            element_id: "el_missing".into(),
            action: "invoke".into(),
        })
        .await
        .unwrap_err();
    assert_eq!(missing_el.code, ErrorCode::ElementNotFound);

    let empty_cmd = backend
        .launch_app(LaunchAppParams {
            command: "   ".into(),
            args: vec![],
            cwd: None,
            env: None,
        })
        .await
        .unwrap_err();
    assert_eq!(empty_cmd.code, ErrorCode::InvalidArgument);
}

#[tokio::test]
async fn live_backend_from_probe_enables_portal_backend_on_kde_and_hyprland_wayland() {
    let kde_probe = SessionProbe {
        session: LinuxSession::OtherWayland,
        portal_available: true,
        atspi_available: true,
        desktop: "KDE".to_string(),
        session_type: "wayland".to_string(),
    };
    let kde_backend = live_backend_from_probe(kde_probe);
    let kde_info = kde_backend.get_info().await.unwrap();
    assert_eq!(kde_info.desktop, "KDE");
    assert!(kde_info.capabilities.screen_capture);
    assert!(kde_info.capabilities.mouse_input);
    // Live portal backend validates empty command as InvalidArgument (fallback returns CapabilityUnavailable).
    let kde_err = kde_backend
        .launch_app(LaunchAppParams {
            command: " ".into(),
            args: vec![],
            cwd: None,
            env: None,
        })
        .await
        .unwrap_err();
    assert_eq!(kde_err.code, ErrorCode::InvalidArgument);

    let hypr_probe = SessionProbe {
        session: LinuxSession::HyprlandWayland,
        portal_available: true,
        atspi_available: false,
        desktop: "Hyprland".to_string(),
        session_type: "wayland".to_string(),
    };
    let hypr_backend = live_backend_from_probe(hypr_probe);
    let hypr_err = hypr_backend
        .launch_app(LaunchAppParams {
            command: "".into(),
            args: vec![],
            cwd: None,
            env: None,
        })
        .await
        .unwrap_err();
    assert_eq!(hypr_err.code, ErrorCode::InvalidArgument);
}

#[tokio::test]
async fn pipewire_stream_error_after_prior_frame_surfaces_error_instead_of_stale_frame() {
    let shared = Arc::new(SharedFrameState::new());
    let handle = PipeWireStreamHandle::from_shared(Arc::clone(&shared));

    // Verify async wakeup delivers initial frame without losing notifications.
    let writer = Arc::clone(&shared);
    let waiter = tokio::spawn(async move {
        handle
            .grab_encoded(ImageFormat::Png, 80, Duration::from_secs(2))
            .await
            .map(|res| (res, handle))
    });
    tokio::time::sleep(Duration::from_millis(20)).await;
    writer.push_frame(RawVideoFrame {
        bytes: vec![10, 20, 30, 255, 40, 50, 60, 255, 70, 80, 90, 255, 100, 110, 120, 255],
        width: 2,
        height: 2,
        stride: 8,
        is_bgra: true,
        seq: 1,
    });
    let ((encoded, rect), handle) = waiter
        .await
        .expect("join should succeed")
        .expect("first frame should succeed");
    assert_eq!(rect.width, 2);
    assert_eq!(rect.height, 2);
    assert!(!encoded.is_empty());
    assert!(!handle.is_errored());

    // Simulate stream dying with an error while a stale frame is still in the slot.
    shared.set_error("PipeWire stream error: stream disconnected".to_string());
    assert!(handle.is_errored());

    let err = handle
        .grab_encoded(ImageFormat::Png, 80, Duration::from_millis(200))
        .await
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::InternalError);
    assert!(err.message.contains("disconnected"));
}

#[test]
fn mutter_mixed_dpi_dual_monitor_layout_computes_non_overlapping_bounds() {
    // 2x primary (3840x2160 -> 1920x1080 logical) at (0,0) + 1x secondary (1920x1080) to its right.
    let logical_inputs = vec![
        RawMutterDisplayInput {
            connector: "DP-1".into(),
            phys_width: 3840,
            phys_height: 2160,
            x: 0,
            y: 0,
            scale: 2.0,
            transform: 0,
            is_primary: true,
        },
        RawMutterDisplayInput {
            connector: "HDMI-1".into(),
            phys_width: 1920,
            phys_height: 1080,
            x: 1920,
            y: 0,
            scale: 1.0,
            transform: 0,
            is_primary: false,
        },
    ];
    let displays = compute_mutter_displays(true, &logical_inputs);
    assert_eq!(displays.len(), 2);
    assert_eq!(displays[0].origin_x, 0);
    assert_eq!(displays[0].origin_y, 0);
    assert_eq!(displays[0].width, 1920);
    assert_eq!(displays[0].height, 1080);
    // Secondary physical origin must start at 3840 (not 1920), avoiding overlap with 2x primary [0, 3840).
    assert_eq!(displays[1].origin_x, 3840);
    assert_eq!(displays[1].origin_y, 0);
    assert_eq!(displays[1].width, 1920);
    assert_eq!(displays[1].height, 1080);

    // Points on boundary (3839 -> DP-1, 3840 -> HDMI-1) must route unambiguously without overlap.
    assert_eq!(clamp_display_point(&displays[0], 3839, 100), Ok((3839, 100)));
    assert_eq!(
        clamp_display_point(&displays[0], 3840, 100).unwrap_err().code,
        ErrorCode::OutOfBounds
    );
    assert_eq!(clamp_display_point(&displays[1], 3840, 100), Ok((3840, 100)));

    let (d1, sx1, _) = resolve_display_point(&displays, None, 1920, 500).unwrap();
    assert_eq!(d1.id, "DP-1");
    assert!((sx1 - 960.0).abs() < 1e-6);

    let (d2, sx2, _) = resolve_display_point(&displays, None, 4800, 540).unwrap();
    assert_eq!(d2.id, "HDMI-1");
    assert!((sx2 - 960.0).abs() < 1e-6);

    // Physical layout mode (layout_mode == 2): Mutter already provides physical (3840, 0).
    let physical_inputs = vec![
        RawMutterDisplayInput {
            connector: "DP-1".into(),
            phys_width: 3840,
            phys_height: 2160,
            x: 0,
            y: 0,
            scale: 2.0,
            transform: 0,
            is_primary: true,
        },
        RawMutterDisplayInput {
            connector: "HDMI-1".into(),
            phys_width: 1920,
            phys_height: 1080,
            x: 3840,
            y: 0,
            scale: 1.0,
            transform: 0,
            is_primary: false,
        },
    ];
    let phys_displays = compute_mutter_displays(false, &physical_inputs);
    assert_eq!(phys_displays[0].origin_x, 0);
    assert_eq!(phys_displays[1].origin_x, 3840);
}

#[test]
fn out_of_order_portal_streams_match_displays_by_geometry_before_index() {
    let displays = vec![
        DisplayGeometry {
            id: "DP-1".into(),
            name: "DP-1".into(),
            origin_x: 0,
            origin_y: 0,
            width: 1920,
            height: 1080,
            scale_factor: 2.0,
            rotation: 0,
            is_primary: true,
        },
        DisplayGeometry {
            id: "HDMI-1".into(),
            name: "HDMI-1".into(),
            origin_x: 3840,
            origin_y: 0,
            width: 1920,
            height: 1080,
            scale_factor: 1.0,
            rotation: 0,
            is_primary: false,
        },
        DisplayGeometry {
            id: "DP-2".into(),
            name: "DP-2".into(),
            origin_x: -1280,
            origin_y: 0,
            width: 1280,
            height: 720,
            scale_factor: 1.0,
            rotation: 0,
            is_primary: false,
        },
    ];

    // Streams arrive in shuffled order without mapping_id; matching must use position/size, not index.
    let streams = vec![
        PortalStreamInfo {
            node_id: 101,
            id: Some("s0".into()),
            mapping_id: None,
            position: Some((-1280, 0)),
            size: Some((1280, 720)),
        },
        PortalStreamInfo {
            node_id: 102,
            id: Some("s1".into()),
            mapping_id: Some("stale-unmatched-id".into()),
            position: Some((3840, 0)),
            size: Some((1920, 1080)),
        },
        PortalStreamInfo {
            node_id: 103,
            id: Some("s2".into()),
            mapping_id: None,
            position: Some((0, 0)),
            size: Some((1920, 1080)),
        },
    ];

    let matched = match_streams_to_displays(&streams, &displays);
    assert_eq!(matched[0].id, "DP-2");
    assert_eq!(matched[1].id, "HDMI-1");
    assert_eq!(matched[2].id, "DP-1");
}

#[tokio::test]
async fn capture_screen_rejects_window_id_and_enforces_cursor_mode() {
    let probe = SessionProbe {
        session: LinuxSession::GnomeWayland,
        portal_available: true,
        atspi_available: true,
        desktop: "GNOME".to_string(),
        session_type: "wayland".to_string(),
    };
    let backend = GnomeWaylandBackend::from_probe(probe);

    let err = backend
        .capture_screen(CaptureScreenParams {
            display_id: None,
            window_id: Some("win_1".to_string()),
            include_cursor: None,
            format: Some("png".to_string()),
            quality: Some(80),
            max_width: None,
            redact_rects: None,
        })
        .await
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::CapabilityUnavailable);

    // Active embedded-cursor session must reject include_cursor=false with CapabilityUnavailable.
    assert!(validate_cursor_mode_flag(false, None).is_ok());
    assert!(validate_cursor_mode_flag(false, Some(true)).is_ok());
    let hide_err = validate_cursor_mode_flag(false, Some(false)).unwrap_err();
    assert_eq!(hide_err.code, ErrorCode::CapabilityUnavailable);

    // Active hidden-cursor session allows None or Some(false) and rejects Some(true).
    assert!(validate_cursor_mode_flag(true, None).is_ok());
    assert!(validate_cursor_mode_flag(true, Some(false)).is_ok());
    let show_err = validate_cursor_mode_flag(true, Some(true)).unwrap_err();
    assert_eq!(show_err.code, ErrorCode::CapabilityUnavailable);
}

#[test]
fn atspi_action_planning_never_falls_back_to_index_zero_for_unmatched_actions() {
    let actions = vec!["show-menu".to_string(), "toggle".to_string(), "click".to_string()];

    // Priority selects "toggle" (idx 1) over "click" (idx 2) for "toggle", and "click" (idx 2) for "invoke".
    assert_eq!(
        plan_atspi_element_action("toggle", true, &actions, false),
        Ok(AtspiActionPlan::DoAction(1))
    );
    assert_eq!(
        plan_atspi_element_action("invoke", true, &actions, false),
        Ok(AtspiActionPlan::DoAction(2))
    );

    // Unmatched or empty action lists must NOT fall back to DoAction(0).
    let unmatched = vec!["show-menu".to_string(), "expand".to_string()];
    assert_eq!(
        plan_atspi_element_action("invoke", true, &unmatched, true)
            .unwrap_err()
            .code,
        ErrorCode::CapabilityUnavailable
    );
    assert_eq!(
        plan_atspi_element_action("toggle", true, &[], true)
            .unwrap_err()
            .code,
        ErrorCode::CapabilityUnavailable
    );

    // "select" falls back to Component::grab_focus when Action has no matching entry or is absent.
    assert_eq!(
        plan_atspi_element_action("select", true, &unmatched, true),
        Ok(AtspiActionPlan::GrabFocus)
    );
    assert_eq!(
        plan_atspi_element_action("select", false, &[], true),
        Ok(AtspiActionPlan::GrabFocus)
    );
    assert_eq!(
        plan_atspi_element_action("select", true, &[], false)
            .unwrap_err()
            .code,
        ErrorCode::CapabilityUnavailable
    );
}

#[tokio::test]
async fn atspi_stale_element_ids_fail_with_element_not_found_after_new_tree_query() {
    let adapter = AtspiAdapter::new();
    let first_ids = adapter
        .replace_snapshot_for_test(vec![(":1.10", "/org/a11y/atspi/accessible/1")])
        .await;
    let second_ids = adapter
        .replace_snapshot_for_test(vec![(":1.20", "/org/a11y/atspi/accessible/1")])
        .await;

    assert_ne!(first_ids[0], second_ids[0]);

    let err = adapter
        .click_element(ClickElementParams {
            element_id: first_ids[0].clone(),
            action: "invoke".into(),
        })
        .await
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::ElementNotFound);
}

#[test]
fn unshared_display_id_error_lists_active_shared_displays() {
    let shared_only = &sample_displays()[..1];
    let err = resolve_display_point(shared_only, Some("DP-2"), 100, 100).unwrap_err();
    assert_eq!(err.code, ErrorCode::InvalidArgument);
    assert!(
        err.message.contains("is not shared in the active portal session"),
        "unexpected error message: {}",
        err.message
    );
    assert!(
        err.message.contains("shared displays: DP-1"),
        "expected active shared display list in error: {}",
        err.message
    );
}

#[test]
fn assign_window_display_ids_maps_windows_to_matching_displays() {
    let displays = sample_displays();
    let mut windows = vec![
        danzz_runtime_proto::WindowInfo {
            id: "w1".into(),
            title: "Primary App".into(),
            app_name: "app1".into(),
            pid: Some(100),
            bounds: danzz_runtime_proto::Rectangle {
                x: 100,
                y: 100,
                width: 800,
                height: 600,
            },
            focused: true,
            minimized: Some(false),
            display_id: None,
        },
        danzz_runtime_proto::WindowInfo {
            id: "w2".into(),
            title: "Secondary App".into(),
            app_name: "app2".into(),
            pid: Some(101),
            bounds: danzz_runtime_proto::Rectangle {
                x: -1500,
                y: 120,
                width: 1000,
                height: 700,
            },
            focused: false,
            minimized: Some(false),
            display_id: None,
        },
    ];
    danzz_runtime_linux::gnome::assign_window_display_ids(&mut windows, &displays);
    assert_eq!(windows[0].display_id.as_deref(), Some("DP-1"));
    assert_eq!(windows[1].display_id.as_deref(), Some("DP-2"));
}

#[test]
fn pipewire_encode_scaled_downscales_jpeg_preserving_aspect_ratio() {
    let width = 400u32;
    let height = 200u32;
    let stride = width * 4;
    let buf = vec![0x80u8; (stride * height) as usize];

    let (jpeg, out_w, out_h) = danzz_runtime_linux::gnome::pipewire_capture::encode_frame_bytes_scaled(
        &buf,
        width,
        height,
        stride,
        true,
        ImageFormat::Jpeg,
        70,
        Some(200),
    )
    .expect("scaled jpeg encode");
    assert_eq!((out_w, out_h), (200, 100));
    let decoded = image::load_from_memory(&jpeg).expect("decode jpeg");
    assert_eq!(decoded.dimensions(), (200, 100));
}

#[test]
fn pipewire_mask_frame_rects_blacks_out_excluded_region_only() {
    let width = 10u32;
    let height = 10u32;
    let stride = width * 4;
    let mut buf = vec![200u8; (stride * height) as usize];
    danzz_runtime_linux::gnome::pipewire_capture::mask_frame_rects(
        &mut buf,
        width,
        height,
        stride,
        &[danzz_runtime_proto::Rectangle {
            x: 2,
            y: 2,
            width: 4,
            height: 4,
        }],
    );
    // Inside masked rect (3, 3) -> black (0, 0, 0, 255).
    let inside = (3 * stride + 3 * 4) as usize;
    assert_eq!(&buf[inside..inside + 4], &[0, 0, 0, 255]);
    // Outside masked rect (0, 0) -> untouched (200, 200, 200, 200).
    assert_eq!(&buf[0..4], &[200, 200, 200, 200]);
}
