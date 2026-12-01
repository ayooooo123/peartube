//! Pure 120fps drag & spring-glide physics for floating Desktop mini-players
//! (Music Mini-Player dock and in-app Video Mini-Player).

#![forbid(unsafe_code)]

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum MiniCorner {
    TopLeft,
    TopRight,
    BottomLeft,
    #[default]
    BottomRight,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct MiniBounds {
    pub vp_w: f32,
    pub vp_h: f32,
    pub card_w: f32,
    pub card_h: f32,
    pub left_margin: f32,
    pub right_margin: f32,
    pub top_inset: f32,
    pub bottom_margin: f32,
}

impl MiniBounds {
    pub fn for_window(vp_w: f32, vp_h: f32, card_w: f32, card_h: f32) -> Self {
        Self {
            vp_w: vp_w.max(card_w + 100.0),
            vp_h: vp_h.max(card_h + 90.0),
            card_w,
            card_h,
            left_margin: 76.0,
            right_margin: 24.0,
            top_inset: 64.0,
            bottom_margin: 20.0,
        }
    }
}

/// Clamps a free-floating mini-player top-left `(x, y)` strictly within viewport margins.
pub fn clamp_mini_pos(x: f32, y: f32, b: MiniBounds) -> (f32, f32) {
    let min_x = b.left_margin;
    let max_x = (b.vp_w - b.card_w - b.right_margin).max(min_x);
    let min_y = b.top_inset;
    let max_y = (b.vp_h - b.card_h - b.bottom_margin).max(min_y);
    (x.clamp(min_x, max_x), y.clamp(min_y, max_y))
}

/// Exact top-left `(x, y)` anchor for a settled `MiniCorner` inside `b`.
pub fn corner_anchor_pos(corner: MiniCorner, b: MiniBounds) -> (f32, f32) {
    let left_x = b.left_margin;
    let right_x = (b.vp_w - b.card_w - b.right_margin).max(left_x);
    let top_y = match corner {
        MiniCorner::TopLeft => 58.0_f32.min(b.top_inset),
        MiniCorner::TopRight => 68.0_f32.max(b.top_inset),
        MiniCorner::BottomLeft | MiniCorner::BottomRight => b.top_inset,
    };
    let bottom_y = (b.vp_h - b.card_h - b.bottom_margin).max(b.top_inset);
    match corner {
        MiniCorner::TopLeft => (left_x, top_y),
        MiniCorner::TopRight => (right_x, top_y),
        MiniCorner::BottomLeft => (left_x, bottom_y),
        MiniCorner::BottomRight => (right_x, bottom_y),
    }
}

/// Applies a radial deadzone (`4.0px`) and subtracts it continuously once exceeded
/// so the mini-player begins gliding smoothly from `0px` with zero snap/jump.
pub fn apply_deadzone_delta(dx: f32, dy: f32, deadzone: f32) -> Option<(f32, f32)> {
    let dz = deadzone.max(0.0);
    let dist = dx.hypot(dy);
    if dist <= dz || dist <= f32::EPSILON {
        return None;
    }
    let scale = (dist - dz) / dist;
    Some((dx * scale, dy * scale))
}

/// Exponentially smoothed drag velocity in pixels per second.
pub fn smooth_velocity(prev_vx: f32, prev_vy: f32, dx: f32, dy: f32, dt_secs: f32) -> (f32, f32) {
    let dt = dt_secs.clamp(0.002, 0.12);
    let inst_vx = (dx / dt).clamp(-5000.0, 5000.0);
    let inst_vy = (dy / dt).clamp(-5000.0, 5000.0);
    let alpha = 0.35;
    (
        prev_vx + (inst_vx - prev_vx) * alpha,
        prev_vy + (inst_vy - prev_vy) * alpha,
    )
}

/// Projects the release position forward by `0.14s` of velocity so a gentle flick
/// across the viewport lands smoothly in the intended corner.
pub fn project_corner_with_velocity(x: f32, y: f32, vx: f32, vy: f32, b: MiniBounds) -> MiniCorner {
    let proj_cx = x + b.card_w * 0.5 + vx * 0.14;
    let proj_cy = y + b.card_h * 0.5 + vy * 0.14;
    let left = proj_cx < b.vp_w * 0.5;
    let top = proj_cy < b.vp_h * 0.5;
    match (left, top) {
        (true, true) => MiniCorner::TopLeft,
        (false, true) => MiniCorner::TopRight,
        (true, false) => MiniCorner::BottomLeft,
        (false, false) => MiniCorner::BottomRight,
    }
}

/// Cubic ease-out interpolation (`1 - (1 - t)^3`) for smooth ~200ms corner glide.
pub fn ease_out_cubic_pos(from: (f32, f32), to: (f32, f32), t: f32) -> (f32, f32) {
    let u = t.clamp(0.0, 1.0);
    let ease = 1.0 - (1.0 - u).powi(3);
    (
        from.0 + (to.0 - from.0) * ease,
        from.1 + (to.1 - from.1) * ease,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_bounds() -> MiniBounds {
        MiniBounds::for_window(1280.0, 820.0, 364.0, 68.0)
    }

    #[test]
    fn clamps_mini_pos_within_viewport_margins() {
        let b = sample_bounds();
        assert_eq!(clamp_mini_pos(-200.0, -50.0, b), (b.left_margin, b.top_inset));
        assert_eq!(
            clamp_mini_pos(9999.0, 9999.0, b),
            (b.vp_w - b.card_w - b.right_margin, b.vp_h - b.card_h - b.bottom_margin)
        );
        assert_eq!(clamp_mini_pos(420.0, 310.0, b), (420.0, 310.0));
    }

    #[test]
    fn deadzone_transitions_continuously_without_jump() {
        assert_eq!(apply_deadzone_delta(2.0, 3.0, 4.0), None);
        assert_eq!(apply_deadzone_delta(4.0, 0.0, 4.0), None);
        let just_past = apply_deadzone_delta(4.25, 0.0, 4.0);
        assert!(just_past.is_some());
        if let Some((dx, dy)) = just_past {
            assert!((dx - 0.25).abs() < 1e-4, "expected 0.25, got {dx}");
            assert!(dy.abs() < 1e-4);
        }
    }

    #[test]
    fn projects_corner_snap_using_release_velocity() {
        let b = sample_bounds();
        // Released still in the bottom-right half, but flicked briskly up-left.
        let corner = project_corner_with_velocity(520.0, 420.0, -1800.0, -1600.0, b);
        assert_eq!(corner, MiniCorner::TopLeft);

        // Released in top-left, flicked right.
        let corner_tr = project_corner_with_velocity(240.0, 120.0, 3200.0, 0.0, b);
        assert_eq!(corner_tr, MiniCorner::TopRight);

        // Zero velocity snaps to the quadrant containing the card center.
        let corner_br = project_corner_with_velocity(800.0, 680.0, 0.0, 0.0, b);
        assert_eq!(corner_br, MiniCorner::BottomRight);
    }

    #[test]
    fn ease_out_cubic_glides_monotonically_from_start_to_target() {
        let from = (120.0, 680.0);
        let to = (892.0, 64.0);
        assert_eq!(ease_out_cubic_pos(from, to, 0.0), from);
        assert_eq!(ease_out_cubic_pos(from, to, 1.0), to);

        let mut prev_x = from.0;
        let mut prev_y = from.1;
        for step in 1..=20 {
            let t = step as f32 / 20.0;
            let (x, y) = ease_out_cubic_pos(from, to, t);
            assert!(x >= prev_x, "x must progress monotonically at t={t}");
            assert!(y <= prev_y, "y must progress monotonically at t={t}");
            prev_x = x;
            prev_y = y;
        }
        // Cubic ease-out moves faster in the first half than linear.
        let (mid_x, _) = ease_out_cubic_pos(from, to, 0.5);
        let linear_mid_x = (from.0 + to.0) * 0.5;
        assert!(mid_x > linear_mid_x);
    }
}
