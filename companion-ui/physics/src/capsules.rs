//! Arms, legs and trunk as rods with two round ends of their own size.
use crate::math::*;

#[derive(Clone, Copy)]
pub struct Capsule { pub a: V, pub b: V }

impl Capsule {
    pub fn between(from: &Capsule, to: &Capsule, t: f32) -> Capsule {
        Capsule { a: mix(from.a, to.a, t), b: mix(from.b, to.b, t) }
    }
    /// How far along the rod the point is, and how far outside its surface.
    #[inline(always)]
    pub fn near(&self, point: V) -> (f32, V, f32) {
        let rod = sub(self.b, self.a);
        let long = dot(rod, rod);
        let t = if long > 1e-12 { (dot(sub(point, self.a), rod) / long).clamp(0.0, 1.0) } else { 0.0 };
        let centre = mix(self.a, self.b, t);
        let away = sub(point, centre);
        (t, away, length(away) - w(centre))
    }
}
