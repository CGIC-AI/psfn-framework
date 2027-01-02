//! Cloth and soft tissue for one figure (extended position-based dynamics with small steps).
//!
//! The page writes bones and capsules into this memory, calls `step`, and reads the vertices that changed.
//! Nothing here allocates after the figure is built, except short lists of contacts.
mod capsules;
mod cloth;
mod drape;
mod flesh;
mod links;
mod math;
mod mesh;
mod seat;
mod skin;
mod surface;
mod tissue;

use capsules::Capsule;
use cloth::Cloth;
use drape::{Drape, Hand};
use flesh::Flesh;
use math::*;
use seat::Seat;
use skin::Skin;
use surface::Surface;
use tissue::Tissue;

pub struct World {
    pub bones: Vec<Frame>,
    pub capsules: Vec<Capsule>,
    pub capsules_before: Vec<Capsule>,
    /// Which of them are arms and hands. They lie on what she wears elsewhere, and never below it.
    pub arms: core::ops::Range<usize>,
    /// What she sits on, and how much of a skirt lies there freely, from 0 to 1, instead of keeping near its bones.
    pub seat: Option<Seat>,
    pub lying: f32,
    /// How much her bones lead it there: fully on her way down and up, not at all when she sits.
    pub led: f32,
    sat: f32,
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

/// Everything of which the page draws something, in the order in which it was added.
enum Part { Cloth(Cloth), Flesh(Flesh), Drape(Drape) }

/// The ray under a finger, and the hand it holds there. It comes and goes softly.
struct Touch { ray: Option<(V, V)>, hand: Hand }
/// A palm as a ball, how deep it is pushed in, and how fast it follows and comes, in seconds.
const BALL: f32 = 0.045;
const PUSHED: f32 = 0.02;
const FOLLOWS: f32 = 0.05;
const COMES: f32 = 0.12;
/// How soon a skirt is free to lie on a seat, and how soon it hangs on its bones again, in seconds.
const LIES: f32 = 0.1;
const HANGS: f32 = 0.5;
/// How soon the bones of a skirt let go of it when she sits, in seconds.
const LETS_GO: f32 = 0.3;
/// Where a hand waits that touches nobody.
const AWAY: Capsule = Capsule { a: FAR, b: FAR };
const FAR: V = core::arch::wasm32::f32x4(0.0, -99.0, 0.0, 0.01);

pub struct Scene { world: World, tissue: Option<Tissue>, surface: Option<Surface>, touch: Touch, parts: Vec<Part>, bones_in: Vec<f32>, capsules_in: Vec<f32>, rate: f32, started: bool }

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
            capsules: vec![AWAY; capsules + 1],
            capsules_before: vec![AWAY; capsules + 1],
            arms: 0..0,
            seat: None, lying: 0.0, led: 1.0, sat: 0.0,
            breeze: all(0.0), time: 0.0,
        },
        tissue: None, surface: None, touch: Touch { ray: None, hand: Hand { at: all(0.0), way: all(0.0), there: 0.0 } }, parts: Vec::new(), bones_in: vec![0.0; bones * 16], capsules_in: vec![0.0; capsules * 8], rate, started: false,
    }))
}

/// Fewer small steps a second are cheaper, and make everything a little softer.
#[no_mangle]
pub extern "C" fn scene_rate(scene: &mut Scene, rate: f32) { scene.rate = rate; }

/// Sixteen numbers for each bone, column after column.
#[no_mangle]
pub extern "C" fn scene_bones(scene: &mut Scene) -> *mut f32 { scene.bones_in.as_mut_ptr() }

/// Eight numbers for each capsule: one end and its radius, then the other.
#[no_mangle]
pub extern "C" fn scene_capsules(scene: &mut Scene) -> *mut f32 { scene.capsules_in.as_mut_ptr() }

#[no_mangle]
pub extern "C" fn scene_breeze(scene: &mut Scene, x: f32, y: f32, z: f32) { scene.world.breeze = v(x, y, z, 0.0); }

/// What she sits on: its middle, its turn and half its size, and in `lying` how far she has sat down, from 0 to 1. None when `on` is 0.
#[no_mangle]
pub extern "C" fn scene_seat(scene: &mut Scene, on: u32, x: f32, y: f32, z: f32, qx: f32, qy: f32, qz: f32, qw: f32, a: f32, b: f32, c: f32, lying: f32) {
    scene.world.sat = lying;
    scene.world.seat = (on != 0).then(|| Seat::from(&[x, y, z, qx, qy, qz, qw, a, b, c]));
}

/// Says which capsules are arms and hands. Comes before the garments.
#[no_mangle]
pub extern "C" fn scene_arms(scene: &mut Scene, first: usize, end: usize) { scene.world.arms = first..end; }

/// Her limbs, and the hand as the last of them.
fn rods(numbers: &[f32], hand: Capsule) -> Vec<Capsule> {
    numbers.chunks_exact(8).map(|c| Capsule { a: v(c[0], c[1], c[2], c[3]), b: v(c[4], c[5], c[6], c[7]) }).chain([hand]).collect()
}

/// The ray through a finger on the picture, or none (`on` is 0) when nobody touches her.
#[no_mangle]
pub extern "C" fn scene_touch(scene: &mut Scene, on: u32, x: f32, y: f32, z: f32, to_x: f32, to_y: f32, to_z: f32) {
    scene.touch.ray = (on != 0).then(|| (v(x, y, z, 0.0), unit(v(to_x, to_y, to_z, 0.0))));
}

impl Touch {
    /// Finds the hand's place on what was drawn last. Returns it as one more limb.
    fn advance(&mut self, surface: Option<&Surface>, parts: &[Part], dt: f32) -> Capsule {
        let met = self.ray.and_then(|(from, way)| {
            let loose = parts.iter().filter_map(|part| match part {
                Part::Drape(drape) => drape.meets(from, way),
                Part::Cloth(cloth) => cloth.meets(from, way),
                Part::Flesh(_) => None,
            });
            surface.and_then(|surface| surface.meets(from, way)).into_iter().chain(loose).reduce(f32::min).map(|far| (add(from, scale(way, far)), way))
        });
        let goal = if let Some((at, way)) = met {
            let share = if self.hand.there < 0.01 { 1.0 } else { 1.0 - (-dt / FOLLOWS).exp() };
            self.hand.at = mix(self.hand.at, at, share);
            self.hand.way = unit(mix(self.hand.way, way, share));
            1.0
        } else { 0.0 };
        self.hand.there += (goal - self.hand.there) * (1.0 - (-dt / COMES).exp());
        if self.hand.there < 0.01 { return AWAY; }
        let centre = sub(self.hand.at, scale(self.hand.way, BALL - PUSHED * self.hand.there));
        Capsule { a: with_w(centre, BALL), b: with_w(centre, BALL) }
    }
}

/// The vertices of one mesh as the page hands them over.
///
/// # Safety
/// The pointers must lead to `count` points, normals, bone numbers (four each) and bone shares (four each).
#[repr(C)]
pub struct Mesh { count: usize, points: *const f32, normals: *const f32, bones: *const u16, shares: *const f32 }

struct Read { points: Vec<V>, normals: Vec<V>, skins: Vec<Skin> }

unsafe fn three(from: *const f32, count: usize) -> Vec<V> {
    core::slice::from_raw_parts(from, count * 3).chunks_exact(3).map(|p| v(p[0], p[1], p[2], 0.0)).collect()
}

impl Mesh {
    unsafe fn read(&self, known: usize) -> Read {
        let most = known.saturating_sub(1) as u16;
        let bones = core::slice::from_raw_parts(self.bones, self.count * 4);
        let shares = core::slice::from_raw_parts(self.shares, self.count * 4);
        let skins = bones.chunks_exact(4).zip(shares.chunks_exact(4)).map(|(bones, shares)| Skin {
            bones: core::array::from_fn(|lane| bones[lane].min(most)), shares: core::array::from_fn(|lane| shares[lane]),
        }).collect();
        Read { points: three(self.points, self.count), normals: three(self.normals, self.count), skins }
    }
}

/// Makes the soft tissue of the figure from all vertices that are soft, whatever mesh they belong to. Comes first.
///
/// # Safety
/// `mesh` must hold what it says, and `soft` one number for each vertex. The capsules have to be written before, at rest.
#[no_mangle]
pub unsafe extern "C" fn tissue_add(scene: &mut Scene, settings: &tissue::Settings, mesh: &Mesh, soft: *const f32) {
    let Read { points, skins, .. } = mesh.read(scene.world.bones.len());
    scene.tissue = Some(Tissue::new(*settings, &points, &skins, core::slice::from_raw_parts(soft, mesh.count), &rods(&scene.capsules_in, AWAY)));
}

/// Adds a loose garment; returns its number, or the largest number there is when the index leads nowhere.
///
/// # Safety
/// As `tissue_add`; `outs` leads to a direction, `loose`, `sink`, `hangs` and `soft` to a number for each vertex, `index` to `corners` indices.
#[no_mangle]
pub unsafe extern "C" fn cloth_add(
    scene: &mut Scene, settings: &cloth::Settings, mesh: &Mesh, outs: *const f32, loose: *const f32, sink: *const f32, hangs: *const f32, soft: *const f32,
    corners: usize, index: *const u32,
) -> u32 {
    let Read { points, normals, skins } = mesh.read(scene.world.bones.len());
    let index = core::slice::from_raw_parts(index, corners);
    if index.iter().any(|&corner| corner as usize >= mesh.count) { return u32::MAX; }
    let numbers = |from: *const f32| core::slice::from_raw_parts(from, mesh.count);
    let cloth = Cloth::new(
        *settings, &points, &normals, &three(outs, mesh.count), &skins, numbers(loose), numbers(sink), numbers(hangs), index, &rods(&scene.capsules_in, AWAY), &scene.world.arms,
        scene.tissue.as_ref().map(|tissue| (tissue, numbers(soft))), scene.surface.as_ref(),
    );
    scene.parts.push(Part::Cloth(cloth));
    scene.parts.len() as u32 - 1
}

/// Adds what is drawn inside the tissue. `cloth` is the number of a garment of the same mesh, whose vertices stay with it.
///
/// # Safety
/// As `tissue_add`.
#[no_mangle]
pub unsafe extern "C" fn flesh_add(scene: &mut Scene, mesh: &Mesh, soft: *const f32, cloth: usize) -> u32 {
    let Some(tissue) = &scene.tissue else { return u32::MAX };
    let Read { points, normals, skins } = mesh.read(scene.world.bones.len());
    let taken = match scene.parts.get(cloth) { Some(Part::Cloth(cloth)) => &cloth.vertices[..], _ => &[] };
    let flesh = Flesh::new(tissue, &points, &normals, &skins, core::slice::from_raw_parts(soft, mesh.count), taken);
    scene.parts.push(Part::Flesh(flesh));
    scene.parts.len() as u32 - 1
}

/// Tells the outside of her figure by spots all over it. Comes after the tissue.
///
/// # Safety
/// As `tissue_add`.
#[no_mangle]
pub unsafe extern "C" fn surface_add(scene: &mut Scene, mesh: &Mesh, soft: *const f32) {
    let Read { points, normals, skins } = mesh.read(scene.world.bones.len());
    scene.surface = Some(Surface::new(&points, &normals, &skins, core::slice::from_raw_parts(soft, mesh.count), scene.tissue.as_ref(),
        &rods(&scene.capsules_in, AWAY), &scene.world.arms));
}

/// Adds hair that swings on its own bones and shall not sink into her.
///
/// # Safety
/// As `tissue_add`; `free` leads to a number for each vertex, `index` to `corners` indices.
#[no_mangle]
pub unsafe extern "C" fn drape_add(scene: &mut Scene, settings: &drape::Settings, mesh: &Mesh, free: *const f32, corners: usize, index: *const u32) -> u32 {
    let index = core::slice::from_raw_parts(index, corners);
    if index.iter().any(|&corner| corner as usize >= mesh.count) { return u32::MAX; }
    let Read { points, normals, skins } = mesh.read(scene.world.bones.len());
    scene.parts.push(Part::Drape(Drape::new(*settings, &points, &normals, &skins, core::slice::from_raw_parts(free, mesh.count), index)));
    scene.parts.len() as u32 - 1
}

/// Drawn vertices of a part that change, and the lists that go with them.
#[no_mangle]
pub extern "C" fn part_size(scene: &Scene, part: usize) -> usize { lists(&scene.parts[part]).0.len() }
#[no_mangle]
pub extern "C" fn part_vertices(scene: &Scene, part: usize) -> *const u32 { lists(&scene.parts[part]).0.as_ptr() }
#[no_mangle]
pub extern "C" fn part_positions(scene: &Scene, part: usize) -> *const f32 { lists(&scene.parts[part]).1.as_ptr() }
#[no_mangle]
pub extern "C" fn part_normals(scene: &Scene, part: usize) -> *const f32 { lists(&scene.parts[part]).2.as_ptr() }

fn lists(part: &Part) -> (&[u32], &[f32], &[f32]) {
    match part {
        Part::Cloth(cloth) => (&cloth.vertices, &cloth.positions, &cloth.normals),
        Part::Flesh(flesh) => (&flesh.vertices, &flesh.positions, &flesh.normals),
        Part::Drape(drape) => (&drape.vertices, &drape.positions, &drape.normals),
    }
}

/// How many points are simulated in all.
#[no_mangle]
pub extern "C" fn scene_points(scene: &Scene) -> usize {
    scene.tissue.as_ref().map_or(0, Tissue::points)
        + scene.parts.iter().map(|part| match part { Part::Cloth(cloth) => cloth.points(), Part::Drape(drape) => drape.points(), Part::Flesh(_) => 0 }).sum::<usize>()
}

/// Puts everything back to where the bones hold it, at the next step.
#[no_mangle]
pub extern "C" fn scene_reset(scene: &mut Scene) {
    scene.started = false;
    if let Some(tissue) = &mut scene.tissue { tissue.reset(); }
    for part in &mut scene.parts {
        match part { Part::Cloth(cloth) => cloth.reset(), Part::Drape(drape) => drape.reset(), Part::Flesh(_) => {} }
    }
}

/// Returns how far the point that moved most over the body went, in metres.
#[no_mangle]
pub extern "C" fn step(scene: &mut Scene, dt: f32) -> f32 {
    let Scene { world, tissue, surface, touch, parts, bones_in, capsules_in, rate, started } = scene;
    for (bone, m) in world.bones.iter_mut().zip(bones_in.chunks_exact(16)) {
        *bone = Frame { x: v(m[0], m[1], m[2], 0.0), y: v(m[4], m[5], m[6], 0.0), z: v(m[8], m[9], m[10], 0.0), at: v(m[12], m[13], m[14], 0.0) };
    }
    core::mem::swap(&mut world.capsules, &mut world.capsules_before);
    let dt = dt.clamp(0.0, 1.0 / 15.0);
    let before = touch.hand.there >= 0.01;
    world.capsules = rods(capsules_in, touch.advance(surface.as_ref(), parts, dt));
    if !*started { world.capsules_before.clone_from(&world.capsules); *started = true; }
    // A hand that has just come did not fly in from afar, and one that leaves does not sweep through her.
    if !before || touch.hand.there < 0.01 { *world.capsules_before.last_mut().unwrap() = *world.capsules.last().unwrap(); }
    let hand = (touch.hand.there >= 0.01).then_some(touch.hand);
    world.time = (world.time + dt) % 1000.0;
    let (lies, soon) = if world.seat.is_some() && world.sat > 0.0 { (1.0, LIES) } else { (0.0, HANGS) };
    world.lying += (lies - world.lying) * (1.0 - (-dt / soon).exp());
    world.led = if world.sat < 1.0 { 1.0 } else { world.led * (-dt / LETS_GO).exp() };
    if world.lying < 0.01 && lies == 0.0 { world.lying = 0.0; }
    let substeps = ((dt * *rate).round() as u32).clamp(1, 16);
    if let Some(tissue) = tissue { tissue.step(world, dt, substeps); }
    if let Some(surface) = surface { surface.update(world, tissue.as_ref()); }
    parts.iter_mut().map(|part| match part {
        Part::Drape(drape) => drape.step(world, surface.as_ref(), hand),
        Part::Cloth(cloth) => cloth.step(world, tissue.as_ref(), surface.as_ref(), dt, substeps, hand.is_some()),
        Part::Flesh(flesh) => tissue.as_ref().map_or(0.0, |tissue| flesh.show(world, tissue)),
    }).fold(0.0, f32::max)
}
