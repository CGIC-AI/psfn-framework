//! What is drawn inside soft tissue: skin, and clothes that sit tight on it.
use crate::math::*;
use crate::skin::Skin;
use crate::tissue::{Inside, Tissue};
use crate::World;

struct Spot { rest: V, normal: V, skin: Skin, inside: Inside, shown: V }

pub struct Flesh {
    spots: Vec<Spot>,
    pub vertices: Vec<u32>,
    pub positions: Vec<f32>,
    pub normals: Vec<f32>,
}

impl Flesh {
    /// `taken` are vertices that a loose garment already moves.
    pub fn new(tissue: &Tissue, vertices: &[V], normals: &[V], skins: &[Skin], soft: &[f32], taken: &[u32]) -> Flesh {
        let mut free = vec![true; vertices.len()];
        for &vertex in taken { free[vertex as usize] = false; }
        let mut flesh = Flesh { spots: Vec::new(), vertices: Vec::new(), positions: Vec::new(), normals: Vec::new() };
        for vertex in 0..vertices.len() {
            if !free[vertex] { continue; }
            let Some(inside) = tissue.inside(vertices[vertex], soft[vertex]) else { continue };
            flesh.vertices.push(vertex as u32);
            flesh.spots.push(Spot { rest: vertices[vertex], normal: normals[vertex], skin: skins[vertex], inside, shown: vertices[vertex] });
        }
        flesh.positions = vec![0.0; flesh.spots.len() * 3];
        flesh.normals = flesh.positions.clone();
        flesh
    }

    pub fn show(&mut self, world: &World, tissue: &Tissue) -> f32 {
        let mut most = 0.0f32;
        for (at, spot) in self.spots.iter_mut().enumerate() {
            let frame = spot.skin.frame(&world.bones);
            let place = add(spot.rest, frame.back(tissue.carried(&spot.inside)));
            let normal = tissue.bent(&spot.inside, &frame, spot.normal);
            most = most.max(length(sub(place, spot.shown)));
            spot.shown = place;
            write(&mut self.positions, at, place);
            write(&mut self.normals, at, normal);
        }
        most
    }
}

#[inline(always)]
pub fn write(into: &mut [f32], at: usize, value: V) {
    into[at * 3] = x(value);
    into[at * 3 + 1] = y(value);
    into[at * 3 + 2] = z(value);
}
