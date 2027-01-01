//! Cloth and soft tissue for one figure (extended position-based dynamics with small steps).
//!
//! The page writes bones and capsules into this memory, calls `step`, and reads the vertices that changed.
//! Nothing here allocates after the figure is built, except short lists of contacts.
mod capsules;
mod cloth;
mod links;
mod math;
mod mesh;
mod skin;

use capsules::Capsule;
use cloth::{Cloth, Settings};
use math::*;
use skin::Skin;

pub struct World {
    pub bones: Vec<Frame>,
    pub capsules: Vec<Capsule>,
    pub capsules_before: Vec<Capsule>,
    breeze: V,
    time: f32,
}

impl World {
    /// A light draught that comes and goes and is not the same everywhere.
    #[inline(always)]
    pub fn wind(&self, at: V) -> V {
        let t = self.time;
        let gust = 0.55 + 0.3 * (t * 0.9 + x(at) * 1.7).sin() + 0.25 * (t * 2.3 + z(at) * 3.1 + y(at) * 2.0).sin();
        scale(self.breeze, gust)
    }
}

pub struct Scene { world: World, cloths: Vec<Cloth>, bones_in: Vec<f32>, capsules_in: Vec<f32>, rate: f32, started: bool }

#[no_mangle]
pub extern "C" fn take(bytes: usize) -> *mut u8 {
    let mut memory: Vec<u128> = Vec::with_capacity(bytes.div_ceil(16).max(1));
    let pointer = memory.as_mut_ptr().cast();
    core::mem::forget(memory);
    pointer
}

/// # Safety
/// `pointer` must come from `take` with the same size.
#[no_mangle]
pub unsafe extern "C" fn give(pointer: *mut u8, bytes: usize) {
    drop(Vec::<u128>::from_raw_parts(pointer.cast(), 0, bytes.div_ceil(16).max(1)));
}

/// `rate` is how many small steps a second has.
#[no_mangle]
pub extern "C" fn scene_new(bones: usize, capsules: usize, rate: f32) -> *mut Scene {
    Box::into_raw(Box::new(Scene {
        world: World {
            bones: vec![Frame::zero(); bones],
            capsules: vec![Capsule { a: all(0.0), b: all(0.0) }; capsules],
            capsules_before: vec![Capsule { a: all(0.0), b: all(0.0) }; capsules],
            breeze: all(0.0), time: 0.0,
        },
        cloths: Vec::new(), bones_in: vec![0.0; bones * 16], capsules_in: vec![0.0; capsules * 8], rate, started: false,
    }))
}

/// Sixteen numbers for each bone, column after column.
#[no_mangle]
pub extern "C" fn scene_bones(scene: &mut Scene) -> *mut f32 { scene.bones_in.as_mut_ptr() }

/// Eight numbers for each capsule: one end and its radius, then the other.
#[no_mangle]
pub extern "C" fn scene_capsules(scene: &mut Scene) -> *mut f32 { scene.capsules_in.as_mut_ptr() }

#[no_mangle]
pub extern "C" fn scene_breeze(scene: &mut Scene, x: f32, y: f32, z: f32) { scene.world.breeze = v(x, y, z, 0.0); }

fn rods(numbers: &[f32]) -> Vec<Capsule> {
    numbers.chunks_exact(8).map(|c| Capsule { a: v(c[0], c[1], c[2], c[3]), b: v(c[4], c[5], c[6], c[7]) }).collect()
}

/// Adds a garment. The capsules have to be written before, as they are at rest.
///
/// # Safety
/// The pointers must lead to `vertices` points, normals, ways out, bone numbers, bone shares, looseness and sink, and `corners` indices.
#[no_mangle]
pub unsafe extern "C" fn cloth_add(
    scene: &mut Scene, settings: &Settings, vertices: usize, points: *const f32, normals: *const f32, outs: *const f32,
    bones: *const u16, shares: *const f32, loose: *const f32, sink: *const f32, corners: usize, index: *const u32,
) -> u32 {
    let three = |from: *const f32| -> Vec<V> {
        core::slice::from_raw_parts(from, vertices * 3).chunks_exact(3).map(|p| v(p[0], p[1], p[2], 0.0)).collect()
    };
    let most = scene.world.bones.len().saturating_sub(1) as u16;
    let skins: Vec<Skin> = (0..vertices).map(|vertex| {
        let bones = core::slice::from_raw_parts(bones.add(vertex * 4), 4);
        let shares = core::slice::from_raw_parts(shares.add(vertex * 4), 4);
        Skin { bones: [bones[0].min(most), bones[1].min(most), bones[2].min(most), bones[3].min(most)], shares: [shares[0], shares[1], shares[2], shares[3]] }
    }).collect();
    let index = core::slice::from_raw_parts(index, corners);
    if index.iter().any(|&corner| corner as usize >= vertices) { return u32::MAX; }
    let resting = rods(&scene.capsules_in);
    scene.cloths.push(Cloth::new(
        *settings, &three(points), &three(normals), &three(outs), &skins, core::slice::from_raw_parts(loose, vertices), core::slice::from_raw_parts(sink, vertices), index, &resting,
    ));
    scene.cloths.len() as u32 - 1
}

/// Drawn vertices that change, and the lists that go with them.
#[no_mangle]
pub extern "C" fn cloth_size(scene: &Scene, cloth: usize) -> usize { scene.cloths[cloth].vertices.len() }
#[no_mangle]
pub extern "C" fn cloth_points(scene: &Scene, cloth: usize) -> usize { scene.cloths[cloth].points() }
#[no_mangle]
pub extern "C" fn cloth_vertices(scene: &Scene, cloth: usize) -> *const u32 { scene.cloths[cloth].vertices.as_ptr() }
#[no_mangle]
pub extern "C" fn cloth_positions(scene: &Scene, cloth: usize) -> *const f32 { scene.cloths[cloth].positions.as_ptr() }
#[no_mangle]
pub extern "C" fn cloth_normals(scene: &Scene, cloth: usize) -> *const f32 { scene.cloths[cloth].normals.as_ptr() }

/// Puts everything back to where the bones hold it, at the next step.
#[no_mangle]
pub extern "C" fn scene_reset(scene: &mut Scene) {
    scene.started = false;
    for cloth in &mut scene.cloths { cloth.reset(); }
}

/// Returns how far the point that moved most over the body went, in metres.
#[no_mangle]
pub extern "C" fn step(scene: &mut Scene, dt: f32) -> f32 {
    let Scene { world, cloths, bones_in, capsules_in, rate, started } = scene;
    for (bone, m) in world.bones.iter_mut().zip(bones_in.chunks_exact(16)) {
        *bone = Frame { x: v(m[0], m[1], m[2], 0.0), y: v(m[4], m[5], m[6], 0.0), z: v(m[8], m[9], m[10], 0.0), at: v(m[12], m[13], m[14], 0.0) };
    }
    core::mem::swap(&mut world.capsules, &mut world.capsules_before);
    world.capsules = rods(capsules_in);
    if !*started { world.capsules_before.clone_from(&world.capsules); *started = true; }
    let dt = dt.clamp(0.0, 1.0 / 15.0);
    world.time = (world.time + dt) % 1000.0;
    let substeps = ((dt * *rate).round() as u32).clamp(1, 16);
    cloths.iter_mut().map(|cloth| cloth.step(world, dt, substeps)).fold(0.0, f32::max)
}
