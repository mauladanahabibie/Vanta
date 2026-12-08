use crate::rpc::RpcError;
use serde::{Deserialize, Serialize};

/// Display bounds and scaling metadata for a single monitor.
/// `width` and `height` are unrotated logical pixels; `rotation` (0, 90, 180, 270)
/// swaps them for 90/270 before scaling by `scale_factor`.
/// `origin_x` and `origin_y` are physical desktop pixel offsets (may be negative).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DisplayGeometry {
    pub id: String,
    pub name: String,
    pub origin_x: i32,
    pub origin_y: i32,
    pub width: u32,
    pub height: u32,
    pub scale_factor: f64,
    pub rotation: u16,
    pub is_primary: bool,
}

// Map normalized display coordinates into physical desktop pixels and validate bounds.
fn effective_physical_dimensions(display: &DisplayGeometry) -> Result<(i64, i64), RpcError> {
    if display.width == 0 || display.height == 0 {
        return Err(RpcError::invalid_argument(
            "display width and height must be positive",
        ));
    }
    if !display.scale_factor.is_finite() || display.scale_factor <= 0.0 {
        return Err(RpcError::invalid_argument(
            "display scale_factor must be finite and positive",
        ));
    }

    let (logical_w, logical_h) = match display.rotation {
        0 | 180 => (display.width, display.height),
        90 | 270 => (display.height, display.width),
        other => {
            return Err(RpcError::invalid_argument(format!(
                "unsupported display rotation: {other}"
            )));
        }
    };

    let phys_w = (f64::from(logical_w) * display.scale_factor).round();
    let phys_h = (f64::from(logical_h) * display.scale_factor).round();
    if !phys_w.is_finite()
        || !phys_h.is_finite()
        || phys_w < 1.0
        || phys_h < 1.0
        || phys_w > i32::MAX as f64
        || phys_h > i32::MAX as f64
    {
        return Err(RpcError::invalid_argument(
            "effective physical display dimensions are out of supported range",
        ));
    }

    Ok((phys_w as i64, phys_h as i64))
}

pub fn normalized_to_physical(
    display: &DisplayGeometry,
    x_norm: f64,
    y_norm: f64,
) -> Result<(i32, i32), RpcError> {
    if !x_norm.is_finite() || !y_norm.is_finite() {
        return Err(RpcError::invalid_argument(
            "normalized coordinates must be finite",
        ));
    }
    if !(0.0..=1.0).contains(&x_norm) || !(0.0..=1.0).contains(&y_norm) {
        return Err(RpcError::out_of_bounds(format!(
            "normalized coordinates ({x_norm}, {y_norm}) must be within [0.0, 1.0]"
        )));
    }

    let (phys_w, phys_h) = effective_physical_dimensions(display)?;
    // Clamp upper edge (1.0) to phys - 1 so normalized endpoints stay inside [origin, origin + phys).
    let local_x = ((x_norm * phys_w as f64).round() as i64).clamp(0, phys_w - 1);
    let local_y = ((y_norm * phys_h as f64).round() as i64).clamp(0, phys_h - 1);

    let x = i32::try_from(i64::from(display.origin_x) + local_x)
        .map_err(|_| RpcError::out_of_bounds("computed physical x overflows i32"))?;
    let y = i32::try_from(i64::from(display.origin_y) + local_y)
        .map_err(|_| RpcError::out_of_bounds("computed physical y overflows i32"))?;

    Ok((x, y))
}

pub fn clamp_display_point(
    display: &DisplayGeometry,
    x: i32,
    y: i32,
) -> Result<(i32, i32), RpcError> {
    let (phys_w, phys_h) = effective_physical_dimensions(display)?;
    let min_x = i64::from(display.origin_x);
    let max_x = min_x + phys_w;
    let min_y = i64::from(display.origin_y);
    let max_y = min_y + phys_h;

    let xi = i64::from(x);
    let yi = i64::from(y);
    // Reject out-of-bounds targets explicitly instead of wrapping or silently clamping input.
    if xi < min_x || xi >= max_x || yi < min_y || yi >= max_y {
        return Err(RpcError::out_of_bounds(format!(
            "point ({x}, {y}) is outside display '{}' bounds [{min_x}, {max_x}) x [{min_y}, {max_y})",
            display.id
        )));
    }

    Ok((x, y))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rpc::ErrorCode;

    fn sample_display() -> DisplayGeometry {
        DisplayGeometry {
            id: "DP-1".into(),
            name: "Left Monitor".into(),
            origin_x: -1920,
            origin_y: 0,
            width: 1920,
            height: 1080,
            scale_factor: 1.5,
            rotation: 0,
            is_primary: false,
        }
    }

    #[test]
    fn normalized_to_physical_accounts_for_negative_origin_and_scale() {
        let display = sample_display();
        assert_eq!(normalized_to_physical(&display, 0.0, 0.0), Ok((-1920, 0)));
        assert_eq!(normalized_to_physical(&display, 0.5, 0.5), Ok((-480, 810)));
        assert_eq!(normalized_to_physical(&display, 1.0, 1.0), Ok((959, 1619)));
    }

    #[test]
    fn normalized_to_physical_accounts_for_rotation() {
        let mut display = DisplayGeometry {
            id: "DP-2".into(),
            name: "Portrait".into(),
            origin_x: 0,
            origin_y: 0,
            width: 1920,
            height: 1080,
            scale_factor: 1.0,
            rotation: 90,
            is_primary: true,
        };
        assert_eq!(normalized_to_physical(&display, 0.5, 0.5), Ok((540, 960)));
        assert_eq!(normalized_to_physical(&display, 1.0, 1.0), Ok((1079, 1919)));

        display.rotation = 270;
        assert_eq!(normalized_to_physical(&display, 0.5, 0.5), Ok((540, 960)));

        display.rotation = 180;
        assert_eq!(normalized_to_physical(&display, 0.5, 0.5), Ok((960, 540)));
    }

    #[test]
    fn normalized_to_physical_rejects_out_of_bounds_and_non_finite() {
        let display = sample_display();

        for (x, y) in [(-0.01, 0.5), (1.01, 0.5), (0.5, -0.1), (0.5, 1.5)] {
            let err = normalized_to_physical(&display, x, y).unwrap_err();
            assert_eq!(err.code, ErrorCode::OutOfBounds);
        }

        for (x, y) in [
            (f64::NAN, 0.5),
            (0.5, f64::INFINITY),
            (f64::NEG_INFINITY, 0.5),
        ] {
            let err = normalized_to_physical(&display, x, y).unwrap_err();
            assert_eq!(err.code, ErrorCode::InvalidArgument);
        }
    }

    #[test]
    fn normalized_to_physical_rejects_invalid_display_geometry() {
        let mut bad_w = sample_display();
        bad_w.width = 0;
        assert_eq!(
            normalized_to_physical(&bad_w, 0.5, 0.5).unwrap_err().code,
            ErrorCode::InvalidArgument
        );

        let mut bad_h = sample_display();
        bad_h.height = 0;
        assert_eq!(
            normalized_to_physical(&bad_h, 0.5, 0.5).unwrap_err().code,
            ErrorCode::InvalidArgument
        );

        let mut bad_scale = sample_display();
        bad_scale.scale_factor = 0.0;
        assert_eq!(
            normalized_to_physical(&bad_scale, 0.5, 0.5)
                .unwrap_err()
                .code,
            ErrorCode::InvalidArgument
        );

        let mut bad_rot = sample_display();
        bad_rot.rotation = 45;
        assert_eq!(
            normalized_to_physical(&bad_rot, 0.5, 0.5).unwrap_err().code,
            ErrorCode::InvalidArgument
        );
    }

    #[test]
    fn clamp_display_point_validates_bounds_without_wrapping() {
        let display = DisplayGeometry {
            id: "DP-1".into(),
            name: "Left".into(),
            origin_x: -1920,
            origin_y: -1080,
            width: 1920,
            height: 1080,
            scale_factor: 1.0,
            rotation: 0,
            is_primary: false,
        };

        assert_eq!(
            clamp_display_point(&display, -1920, -1080),
            Ok((-1920, -1080))
        );
        assert_eq!(clamp_display_point(&display, -1, -1), Ok((-1, -1)));

        for (x, y) in [(0, -1), (-1921, -500), (-500, 0), (-500, -1081)] {
            assert_eq!(
                clamp_display_point(&display, x, y).unwrap_err().code,
                ErrorCode::OutOfBounds
            );
        }

        let rotated = DisplayGeometry {
            id: "DP-2".into(),
            name: "Rotated Scaled".into(),
            origin_x: 0,
            origin_y: 0,
            width: 1920,
            height: 1080,
            scale_factor: 1.5,
            rotation: 90,
            is_primary: true,
        };
        assert_eq!(
            clamp_display_point(&rotated, 1619, 2879),
            Ok((1619, 2879))
        );
        assert_eq!(
            clamp_display_point(&rotated, 1620, 100).unwrap_err().code,
            ErrorCode::OutOfBounds
        );
        assert_eq!(
            clamp_display_point(&rotated, 100, 2880).unwrap_err().code,
            ErrorCode::OutOfBounds
        );
    }

    #[test]
    fn normalized_points_always_pass_clamp_display_point() {
        for rotation in [0, 90, 180, 270] {
            for scale_factor in [1.0, 1.25, 1.5, 2.0] {
                let display = DisplayGeometry {
                    id: "DP-3".into(),
                    name: "Mixed DPI".into(),
                    origin_x: -1920,
                    origin_y: -540,
                    width: 1920,
                    height: 1080,
                    scale_factor,
                    rotation,
                    is_primary: false,
                };
                for x_norm in [0.0, 0.25, 0.5, 0.75, 1.0] {
                    for y_norm in [0.0, 0.25, 0.5, 0.75, 1.0] {
                        let (x, y) = normalized_to_physical(&display, x_norm, y_norm).unwrap();
                        assert_eq!(clamp_display_point(&display, x, y), Ok((x, y)));
                    }
                }
            }
        }
    }
}
