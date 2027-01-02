//! What she sits on, as a box with soft edges that cloth lies on.
use crate::math::*;

#[derive(Clone, Copy)]
pub struct Seat { pub at: V, pub axes: [V; 3], pub half: [f32; 3] }

/// Of two ways out the one upwards is taken, unless another side is this much nearer.
const UPWARDS: f32 = 0.25;
/// Cloth runs straight from point to point, so near an edge it keeps this much further away, in metres, and from so far on.
const ROUND: f32 = 0.009;
const EDGE: f32 = 0.03;

impl Seat {
    pub fn from(numbers: &[f32; 10]) -> Seat {
        let [px, py, pz, qx, qy, qz, qw, a, b, c] = *numbers;
        let axis = |to: V| {
            let q = v(qx, qy, qz, 0.0);
            let twice = scale(cross(q, to), 2.0);
            add(add(to, scale(twice, qw)), cross(q, twice))
        };
        Seat { at: v(px, py, pz, 0.0), axes: [axis(v(1.0, 0.0, 0.0, 0.0)), axis(v(0.0, 1.0, 0.0, 0.0)), axis(v(0.0, 0.0, 1.0, 0.0))], half: [a, b, c] }
    }

    /// The way out of it for a point that has to stay `apart` from it, and how far that is. Nothing for one that is outside.
    pub fn out(&self, point: V, apart: f32) -> Option<(V, f32)> {
        let from = sub(point, self.at);
        let [x, y, z] = [0, 1, 2].map(|axis| dot(from, self.axes[axis]));
        let [a, b, c] = self.half;
        let near = |inside: f32| ROUND * (1.0 - inside / EDGE).clamp(0.0, 1.0);
        let (beside_x, beside_z) = (a - x.abs(), c - z.abs());
        let up = b - y + apart + near(beside_x.min(beside_z));
        let aside = apart + near(b - y);
        let (out_x, out_z) = (beside_x + aside, beside_z + aside);
        let side = out_x.min(out_z);
        if up <= 0.0 || side <= 0.0 || y < -b { return None; }
        if up * UPWARDS <= side { return Some((self.axes[1], up)); }
        let (axis, along) = if out_x < out_z { (self.axes[0], x) } else { (self.axes[2], z) };
        Some((scale(axis, along.signum()), side))
    }
}
