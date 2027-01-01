//! The outside of her figure, skin or clothes, as spots that know which way is out. Between them it is smooth.
use crate::capsules::{on_arm, Capsule};
use crate::math::*;
use crate::skin::Skin;
use crate::tissue::{Inside, Tissue};
use crate::World;

/// How far a spot is heard, in metres. Spots lie closer together than half of this.
pub const HEARD: f32 = 0.055;
const NONE: u32 = u32::MAX;
/// A figure with an arm far out still fits; what lies beyond is not found and not touched.
const MOST_CELLS: usize = 120_000;

struct Spot { rest: V, normal: V, skin: Skin, inside: Option<Inside>, arm: bool }

pub struct Surface {
    spots: Vec<Spot>,
    place: Vec<V>,
    out: Vec<V>,
    low: V,
    size: [usize; 3],
    first: Vec<u32>,
    next: Vec<u32>,
}

impl Surface {
    pub fn new(points: &[V], normals: &[V], skins: &[Skin], soft: &[f32], tissue: Option<&Tissue>, resting: &[Capsule], arms: &core::ops::Range<usize>) -> Surface {
        let spots: Vec<Spot> = (0..points.len()).map(|at| Spot {
            rest: points[at], normal: normals[at], skin: skins[at], inside: tissue.and_then(|tissue| tissue.inside(points[at], soft[at])), arm: on_arm(points[at], resting, arms),
        }).collect();
        let count = spots.len();
        let mut surface = Surface { spots, place: points.to_vec(), out: normals.to_vec(), low: all(0.0), size: [0; 3], first: Vec::new(), next: vec![NONE; count] };
        surface.sort();
        surface
    }

    /// Goes along with her pose.
    pub fn update(&mut self, world: &World, tissue: Option<&Tissue>) {
        for (at, spot) in self.spots.iter().enumerate() {
            let frame = spot.skin.frame(&world.bones);
            let mut place = frame.place(spot.rest);
            if let (Some(tissue), Some(inside)) = (tissue, &spot.inside) { place = add(place, tissue.carried(inside)); }
            self.place[at] = with_w(place, 0.0);
            self.out[at] = unit(frame.turn(spot.normal));
        }
        self.sort();
    }

    /// Puts every spot into its cell.
    fn sort(&mut self) {
        let (low, high) = self.place.iter().fold((all(f32::INFINITY), all(f32::NEG_INFINITY)), |(low, high), &place| (smaller(low, place), larger(high, place)));
        self.low = low;
        self.size = [x(sub(high, low)), y(sub(high, low)), z(sub(high, low))].map(|long| if long.is_finite() && long >= 0.0 { (long / HEARD) as usize + 1 } else { 0 });
        let cells = self.size.iter().fold(1usize, |all, &one| all.saturating_mul(one));
        if cells > MOST_CELLS { self.size = [0; 3]; }
        self.first.clear();
        self.first.resize(if cells > MOST_CELLS { 0 } else { cells }, NONE);
        if self.first.is_empty() { return; }
        for at in 0..self.place.len() {
            let [cx, cy, cz] = self.cell(self.place[at]);
            let cell = (cz as usize * self.size[1] + cy as usize) * self.size[0] + cx as usize;
            self.next[at] = self.first[cell];
            self.first[cell] = at as u32;
        }
    }

    #[inline(always)]
    fn cell(&self, p: V) -> [i32; 3] {
        let from = sub(p, self.low);
        [x(from), y(from), z(from)].map(|value| (value / HEARD).floor() as i32)
    }

    /// Metres outside of her, the way out, and how well the spots around know it, from 0 to 1. `side` is where the
    /// point came from: in the middle of an arm every way leads out, and only that one is right. `arms` asks for nothing
    /// but her arms, or for everything else.
    pub fn outside(&self, p: V, side: V, arms: Option<bool>) -> Option<(f32, V, f32)> {
        let [cx, cy, cz] = self.cell(p);
        let [sx, sy, sz] = self.size.map(|long| long as i32);
        if cx < -1 || cy < -1 || cz < -1 || cx > sx || cy > sy || cz > sz { return None; }
        let (mut far, mut out, mut total) = (0.0f32, all(0.0), 0.0f32);
        for iz in (cz - 1).max(0)..(cz + 2).min(sz) { for iy in (cy - 1).max(0)..(cy + 2).min(sy) { for ix in (cx - 1).max(0)..(cx + 2).min(sx) {
            let mut at = self.first[((iz * sy + iy) * sx + ix) as usize];
            while at != NONE {
                let spot = at as usize;
                let away = sub(p, self.place[spot]);
                let near = 1.0 - dot(away, away) / (HEARD * HEARD);
                if near > 0.0 && arms.is_none_or(|arm| arm == self.spots[spot].arm) {
                    let fits = 0.5 + 0.5 * dot(self.out[spot], side);
                    let weight = near * near * (0.02 + fits * fits);
                    far += weight * dot(away, self.out[spot]);
                    out = add(out, scale(self.out[spot], weight));
                    total += weight;
                }
                at = self.next[spot];
            }
        } } }
        (total > 1e-5).then(|| (far / total, unit(out), (total / 0.15).min(1.0)))
    }

    /// How far along a ray it first meets her.
    pub fn meets(&self, from: V, way: V) -> Option<f32> {
        self.place.iter().zip(&self.out).filter(|(_, &out)| dot(out, way) < 0.0).filter_map(|(&place, _)| along(from, way, place, 0.02)).reduce(f32::min)
    }
}

/// How far along a ray a point lies that it passes within `wide`.
#[inline(always)]
pub fn along(from: V, way: V, point: V, wide: f32) -> Option<f32> {
    let to = sub(point, from);
    let far = dot(to, way);
    let beside = sub(to, scale(way, far));
    (far > 0.0 && dot(beside, beside) < wide * wide).then_some(far)
}
