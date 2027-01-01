//! XShape geometry split for rounded X11/XWayland client windows.
//!
//! XShape owns only the straight-edge cross outside the corner squares.
//! The 1-bit ShapeBounding protocol cannot antialias a rounded edge, so the
//! proxy renders the full corner coverage analytically. Keeping whole corner
//! squares out of XShape avoids stair-stepped client pixels and prevents the
//! proxy from having to fill only a 1-pixel eroded gap.

use x11rb::protocol::xproto::Rectangle;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub(crate) enum CornerStyle {
    #[default]
    Round,
    Squircle,
    Continuous,
}

impl CornerStyle {
    pub(crate) fn parse(value: &str) -> Option<Self> {
        match value {
            "round" => Some(Self::Round),
            "squircle" => Some(Self::Squircle),
            "continuous" => Some(Self::Continuous),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct ShapeSpec {
    /// Visible client/frame rectangle inside the X11 window.
    pub(crate) x: i32,
    pub(crate) y: i32,
    pub(crate) width: i32,
    pub(crate) height: i32,
    /// Top-left, top-right, bottom-right, bottom-left radii in X pixels.
    pub(crate) radii: [u16; 4],
    pub(crate) style: CornerStyle,
}

fn clamped_radii(width: i32, height: i32, radii: [u16; 4]) -> [f64; 4] {
    let limit = (width.min(height).max(0) as f64) * 0.5;
    radii.map(|radius| f64::from(radius).min(limit))
}

fn inside_window(rect: Rectangle, window_width: u16, window_height: u16) -> Option<Rectangle> {
    let max_x = i32::from(window_width);
    let max_y = i32::from(window_height);
    let left = i32::from(rect.x).clamp(0, max_x);
    let top = i32::from(rect.y).clamp(0, max_y);
    let right = (i32::from(rect.x) + i32::from(rect.width)).clamp(left, max_x);
    let bottom = (i32::from(rect.y) + i32::from(rect.height)).clamp(top, max_y);
    if right <= left || bottom <= top {
        return None;
    }
    Some(Rectangle {
        x: left as i16,
        y: top as i16,
        width: (right - left) as u16,
        height: (bottom - top) as u16,
    })
}

/// Conservative cross-shaped bounding region, clipped to the X11 window.
///
/// The result contains the vertical and horizontal straight-edge bands and
/// deliberately excludes all four corner squares. The proxy texture supplies
/// the antialiased corner edge and outline for those squares.
pub(crate) fn shape_rectangles(
    window_width: u16,
    window_height: u16,
    spec: ShapeSpec,
) -> Vec<Rectangle> {
    if spec.width <= 0 || spec.height <= 0 {
        return Vec::new();
    }
    if is_full_window_rectangle(window_width, window_height, spec) {
        return vec![Rectangle {
            x: 0,
            y: 0,
            width: window_width,
            height: window_height,
        }];
    }
    opaque_rectangles(window_width, window_height, spec)
        .into_iter()
        .filter_map(|rect| inside_window(rect, window_width, window_height))
        .collect()
}

/// Conservative fully opaque interior of the decorated frame.
///
/// The union of a vertical and a horizontal rectangle avoids all four corner
/// squares. It is intentionally smaller than the visual mask; the remaining
/// strips near the rounded corners stay available for lower windows.
pub(crate) fn opaque_rectangles(
    window_width: u16,
    window_height: u16,
    spec: ShapeSpec,
) -> Vec<Rectangle> {
    if spec.width <= 0 || spec.height <= 0 {
        return Vec::new();
    }
    let radii = clamped_radii(spec.width, spec.height, spec.radii);
    let left = spec.x;
    let top = spec.y;
    let right = spec.x + spec.width;
    let bottom = spec.y + spec.height;
    let mut rects = Vec::with_capacity(2);

    let vertical_left = left as f64 + radii[0].max(radii[3]);
    let vertical_right = right as f64 - radii[1].max(radii[2]);
    let vertical = Rectangle {
        x: vertical_left.round() as i16,
        y: top as i16,
        width: (vertical_right - vertical_left).round().max(0.0) as u16,
        height: spec.height as u16,
    };
    if let Some(rect) = inside_window(vertical, window_width, window_height) {
        rects.push(rect);
    }

    let horizontal_top = top as f64 + radii[0].max(radii[1]);
    let horizontal_bottom = bottom as f64 - radii[2].max(radii[3]);
    let horizontal = Rectangle {
        x: left as i16,
        y: horizontal_top.round() as i16,
        width: spec.width as u16,
        height: (horizontal_bottom - horizontal_top).round().max(0.0) as u16,
    };
    if let Some(rect) = inside_window(horizontal, window_width, window_height) {
        rects.push(rect);
    }

    if rects.is_empty() {
        if let Some(rect) = inside_window(
            Rectangle {
                x: left as i16,
                y: top as i16,
                width: spec.width as u16,
                height: spec.height as u16,
            },
            window_width,
            window_height,
        ) {
            rects.push(rect);
        }
    }
    rects
}

pub(crate) fn is_full_window_rectangle(
    window_width: u16,
    window_height: u16,
    spec: ShapeSpec,
) -> bool {
    spec.x == 0
        && spec.y == 0
        && spec.width == i32::from(window_width)
        && spec.height == i32::from(window_height)
        && spec.radii.iter().all(|radius| *radius == 0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bbox(rects: &[Rectangle]) -> (u16, u16) {
        let max_x = rects
            .iter()
            .map(|r| u16::from(r.x as u16) + r.width)
            .max()
            .unwrap_or(0);
        let max_y = rects
            .iter()
            .map(|r| r.y as u16 + r.height)
            .max()
            .unwrap_or(0);
        (max_x, max_y)
    }

    fn contains(rects: &[Rectangle], x: u16, y: u16) -> bool {
        rects.iter().any(|rect| {
            let left = rect.x as u16;
            let top = rect.y as u16;
            x >= left && x < left + rect.width && y >= top && y < top + rect.height
        })
    }

    #[test]
    fn zero_radius_shape_is_whole_frame() {
        let spec = ShapeSpec {
            x: 0,
            y: 0,
            width: 100,
            height: 80,
            radii: [0; 4],
            style: CornerStyle::Round,
        };
        let rects = shape_rectangles(100, 80, spec);
        assert_eq!(rects.len(), 1);
        assert_eq!(
            (rects[0].x, rects[0].y, rects[0].width, rects[0].height),
            (0, 0, 100, 80)
        );
        assert!(is_full_window_rectangle(100, 80, spec));
    }

    #[test]
    fn rounded_shape_keeps_straight_cross_and_excludes_corners() {
        let spec = ShapeSpec {
            x: 0,
            y: 0,
            width: 100,
            height: 80,
            radii: [12; 4],
            style: CornerStyle::Round,
        };
        let rects = shape_rectangles(100, 80, spec);
        assert!(!rects.is_empty());
        let (max_x, max_y) = bbox(&rects);
        assert_eq!((max_x, max_y), (100, 80));
        // Straight edges stay exact.
        assert!(contains(&rects, 0, 40));
        assert!(contains(&rects, 99, 40));
        assert!(contains(&rects, 50, 0));
        assert!(contains(&rects, 50, 79));
        // Entire corner squares are excluded from XShape.
        assert!(!contains(&rects, 0, 0));
        assert!(!contains(&rects, 99, 0));
        assert!(!contains(&rects, 0, 79));
        assert!(!contains(&rects, 99, 79));
        assert!(!contains(&rects, 1, 1));
    }

    #[test]
    fn top_zero_bottom_rounded_keeps_top_edge() {
        let spec = ShapeSpec {
            x: 0,
            y: 0,
            width: 200,
            height: 100,
            radii: [0, 0, 15, 15],
            style: CornerStyle::Round,
        };
        let rects = shape_rectangles(200, 100, spec);
        assert!(contains(&rects, 0, 0));
        assert!(contains(&rects, 199, 0));
        assert!(!contains(&rects, 0, 99));
        assert!(!contains(&rects, 199, 99));
    }

    #[test]
    fn frame_offset_clips_csd_shadow_margin() {
        let spec = ShapeSpec {
            x: 10,
            y: 8,
            width: 100,
            height: 80,
            radii: [8; 4],
            style: CornerStyle::Round,
        };
        let rects = shape_rectangles(120, 100, spec);
        assert!(rects.iter().all(|r| r.x >= 10 && r.y >= 8));
        assert!(!contains(&rects, 0, 0));
        assert!(!contains(&rects, 10, 8));
    }

    #[test]
    fn opaque_region_excludes_corner_squares() {
        let spec = ShapeSpec {
            x: 0,
            y: 0,
            width: 100,
            height: 80,
            radii: [12; 4],
            style: CornerStyle::Squircle,
        };
        let opaque = opaque_rectangles(100, 80, spec);
        assert_eq!(opaque.len(), 2);
        assert!(contains(&opaque, 50, 40));
        assert!(contains(&opaque, 12, 40));
        assert!(contains(&opaque, 50, 12));
        assert!(!contains(&opaque, 0, 0));
        assert!(!contains(&opaque, 0, 5));
        assert!(contains(&opaque, 0, 40));
    }

    #[test]
    fn parses_style_names() {
        assert_eq!(CornerStyle::parse("round"), Some(CornerStyle::Round));
        assert_eq!(CornerStyle::parse("squircle"), Some(CornerStyle::Squircle));
        assert_eq!(
            CornerStyle::parse("continuous"),
            Some(CornerStyle::Continuous)
        );
        assert_eq!(CornerStyle::parse("other"), None);
    }
}
