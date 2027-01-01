//! Hair and whatever else swings on bones of its own. It keeps that movement, but slides off her instead of sinking in.
use crate::flesh::write;
use crate::math::*;
use crate::mesh;
use crate::skin::Skin;
use crate::surface::{along, Surface, HEARD};
use crate::World;

/// As they arrive from the page, in this order.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Settings {
    /// Metres between her and the innermost lock.
    pub gap: f32,
    /// Further out than this nothing changes; what lies closer or inside is pressed into this layer and keeps its order.
    pub layer: f32,
}

/// A hand on her: where it touches, where it pushes, and how much it is there, from 0 to 1.
#[derive(Clone, Copy)]
pub struct Hand { pub at: V, pub way: V, pub there: f32 }
/// How wide and how deep a hand presses hair down.
const PALM: f32 = 0.07;
const PRESS: f32 = 0.012;
/// How much of its side a lock remembers from step to step.
const KEPT: f32 = 0.9;

pub struct Drape {
    set: Settings,
    rest: Vec<V>,
    skin: Vec<Skin>,
    /// How much it gives way to her body; none at the roots.
    free: Vec<f32>,
    /// The lock each point belongs to, and on which side of her each lock hangs. One that cuts through a shoulder
    /// must not come out on both sides.
    lock: Vec<u32>,
    side: Vec<V>,
    votes: Vec<V>,
    place: Vec<V>,
    shown: Vec<V>,
    of: Vec<u32>,
    fresh: bool,
    pub vertices: Vec<u32>,
    pub positions: Vec<f32>,
    pub normals: Vec<f32>,
}

impl Drape {
    pub fn new(set: Settings, vertices: &[V], normals: &[V], skins: &[Skin], free: &[f32], index: &[u32]) -> Drape {
        let (of, first) = mesh::weld(vertices);
        let pick = |vertex: &u32| *vertex as usize;
        let rest: Vec<V> = first.iter().map(|vertex| vertices[pick(vertex)]).collect();
        let edges: Vec<(u32, u32)> = index.chunks_exact(3).flat_map(|t| { let [a, b, c] = [0, 1, 2].map(|corner| of[t[corner] as usize]); [(a, b), (b, c)] }).collect();
        let lock = mesh::pieces(rest.len(), &edges);
        let mut drape = Drape {
            lock, votes: vec![all(0.0); rest.len()],
            set, skin: first.iter().map(|vertex| skins[pick(vertex)]).collect(), free: first.iter().map(|vertex| free[pick(vertex)]).collect(),
            side: vec![all(0.0); rest.len()], place: rest.clone(), shown: rest.clone(), rest, of, fresh: true,
            vertices: (0..vertices.len() as u32).collect(), positions: vec![0.0; vertices.len() * 3], normals: vec![0.0; vertices.len() * 3],
        };
        for (at, &normal) in normals.iter().enumerate() { write(&mut drape.normals, at, normal); }
        drape
    }

    pub fn points(&self) -> usize { self.free.iter().filter(|&&free| free > 0.0).count() }

    pub fn reset(&mut self) { self.fresh = true; }

    pub fn meets(&self, from: V, way: V) -> Option<f32> {
        self.place.iter().filter_map(|&place| along(from, way, place, 0.012)).reduce(f32::min)
    }

    pub fn step(&mut self, world: &World, surface: Option<&Surface>, hand: Option<Hand>) -> f32 {
        let Settings { gap, layer } = self.set;
        let room = layer - gap;
        let mut most = 0.0f32;
        let fresh = core::mem::take(&mut self.fresh);
        for (side, vote) in self.side.iter_mut().zip(&mut self.votes) {
            let kept = if fresh { 0.0 } else { KEPT };
            *side = add(scale(*side, kept), *vote);
            *vote = all(0.0);
        }
        for point in 0..self.rest.len() {
            let frame = self.skin[point].frame(&world.bones);
            let held = frame.place(self.rest[point]);
            let mut place = held;
            let free = self.free[point];
            let lock = self.lock[point] as usize;
            let side = unit(self.side[lock]);
            if let (true, Some(surface)) = (free > 0.0, surface) {
                if let Some((far, out, known)) = surface.outside(held, side, None) {
                    if far > 0.0 { self.votes[lock] = add(self.votes[lock], scale(out, known * (1.0 - far / HEARD).max(0.0))); }
                    if far < layer {
                        // Starts without a kink at `layer` and never lets one lock overtake another.
                        let now = gap + room * ((far - layer) / room).exp();
                        // What would come out on the wrong side is better off hidden inside her.
                        let right = if far > 0.0 || dot(side, side) < 0.5 { 1.0 } else { ((dot(out, side) + 0.3) / 0.5).clamp(0.0, 1.0) };
                        place = add(place, scale(out, (now - far) * free * known * right));
                    }
                }
            }
            if let Some(hand) = hand {
                let to = sub(place, hand.at);
                let deep = dot(to, hand.way);
                let beside = sub(to, scale(hand.way, deep));
                let near = 1.0 - (dot(beside, beside) + deep * deep) / (PALM * PALM);
                if near > 0.0 { place = add(place, scale(hand.way, PRESS * hand.there * near * near)); }
            }
            self.place[point] = place;
            let shown = add(self.rest[point], frame.back(sub(place, held)));
            most = most.max(length(sub(shown, self.shown[point])));
            self.shown[point] = shown;
        }
        for (at, &point) in self.of.iter().enumerate() { write(&mut self.positions, at, self.shown[point as usize]); }
        most
    }
}
