//! Four numbers at once. A point is `x y z w`; `w` holds its inverse mass where that matters.
use core::arch::wasm32::*;

pub type V = v128;

#[inline(always)]
pub fn v(x: f32, y: f32, z: f32, w: f32) -> V { f32x4(x, y, z, w) }
#[inline(always)]
pub fn all(x: f32) -> V { f32x4_splat(x) }
#[inline(always)]
pub fn add(a: V, b: V) -> V { f32x4_add(a, b) }
#[inline(always)]
pub fn sub(a: V, b: V) -> V { f32x4_sub(a, b) }
#[inline(always)]
pub fn mul(a: V, b: V) -> V { f32x4_mul(a, b) }
#[inline(always)]
pub fn scale(a: V, s: f32) -> V { f32x4_mul(a, f32x4_splat(s)) }
#[inline(always)]
pub fn smaller(a: V, b: V) -> V { f32x4_pmin(a, b) }
#[inline(always)]
pub fn larger(a: V, b: V) -> V { f32x4_pmax(a, b) }
#[inline(always)]
pub fn mix(a: V, b: V, t: f32) -> V { add(a, scale(sub(b, a), t)) }
#[inline(always)]
pub fn x(a: V) -> f32 { f32x4_extract_lane::<0>(a) }
#[inline(always)]
pub fn y(a: V) -> f32 { f32x4_extract_lane::<1>(a) }
#[inline(always)]
pub fn z(a: V) -> f32 { f32x4_extract_lane::<2>(a) }
#[inline(always)]
pub fn w(a: V) -> f32 { f32x4_extract_lane::<3>(a) }
#[inline(always)]
pub fn with_w(a: V, w: f32) -> V { f32x4_replace_lane::<3>(a, w) }

#[inline(always)]
pub fn dot(a: V, b: V) -> f32 {
    let m = mul(a, b);
    x(m) + y(m) + z(m)
}
#[inline(always)]
pub fn length(a: V) -> f32 { dot(a, a).sqrt() }
#[inline(always)]
pub fn cross(a: V, b: V) -> V {
    let a1 = i32x4_shuffle::<1, 2, 0, 3>(a, a);
    let b1 = i32x4_shuffle::<1, 2, 0, 3>(b, b);
    let c = sub(mul(a, b1), mul(a1, b));
    i32x4_shuffle::<1, 2, 0, 3>(c, c)
}
#[inline(always)]
pub fn unit(a: V) -> V {
    let long = length(a);
    if long > 1e-12 { scale(a, 1.0 / long) } else { all(0.0) }
}
/// Rows become columns.
#[inline(always)]
pub fn turn(a: V, b: V, c: V, d: V) -> (V, V, V, V) {
    let ab = i32x4_shuffle::<0, 4, 1, 5>(a, b);
    let cd = i32x4_shuffle::<0, 4, 1, 5>(c, d);
    let ef = i32x4_shuffle::<2, 6, 3, 7>(a, b);
    let gh = i32x4_shuffle::<2, 6, 3, 7>(c, d);
    (
        i64x2_shuffle::<0, 2>(ab, cd), i64x2_shuffle::<1, 3>(ab, cd),
        i64x2_shuffle::<0, 2>(ef, gh), i64x2_shuffle::<1, 3>(ef, gh),
    )
}

/// Three axes and an origin, as a bone carries its skin.
#[derive(Clone, Copy)]
pub struct Frame { pub x: V, pub y: V, pub z: V, pub at: V }

impl Frame {
    pub fn zero() -> Self { Frame { x: all(0.0), y: all(0.0), z: all(0.0), at: all(0.0) } }
    #[inline(always)]
    pub fn add(&mut self, other: &Frame, share: f32) {
        self.x = add(self.x, scale(other.x, share));
        self.y = add(self.y, scale(other.y, share));
        self.z = add(self.z, scale(other.z, share));
        self.at = add(self.at, scale(other.at, share));
    }
    #[inline(always)]
    pub fn turn(&self, a: V) -> V { add(add(scale(self.x, x(a)), scale(self.y, y(a))), scale(self.z, z(a))) }
    #[inline(always)]
    pub fn place(&self, a: V) -> V { add(self.turn(a), self.at) }
    /// The way back, for a direction.
    #[inline(always)]
    pub fn back(&self, a: V) -> V {
        let (cx, cy, cz) = (cross(self.y, self.z), cross(self.z, self.x), cross(self.x, self.y));
        let size = dot(self.x, cx);
        if size.abs() < 1e-12 { return all(0.0); }
        let s = 1.0 / size;
        v(dot(cx, a) * s, dot(cy, a) * s, dot(cz, a) * s, 0.0)
    }
}
