//! Soft parts of a body: a lattice of cells that wants to stay where the bones hold it and to keep its volume.
//! Everything drawn inside it, skin and whatever is worn over it, moves with the lattice, so nothing pokes through.
use crate::capsules::Capsule;
use crate::links::{Link, Links};
use crate::math::*;
use crate::skin::Skin;
use crate::World;
use std::collections::HashMap;

/// As they arrive from the page, in this order.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Settings {
    /// Width of a cell, and how far the softest part may go, in metres.
    pub cell: f32,
    pub reach: f32,
    /// How often a second the softest part would swing, and how soon that fades: 1 does not swing at all.
    pub pace: f32,
    pub fade: f32,
    /// How far lengths inside give.
    pub stretch: f32,
    /// How far the softest part gives way to a limb that presses it, in metres.
    pub press: f32,
}

/// Eight corners of a cell and how much of each a point inside takes, with the slopes of those shares.
#[derive(Clone, Copy)]
pub struct Inside { corners: [u32; 8], shares: [f32; 8], slopes: [V; 8], pub soft: f32 }

struct Tet { corners: [u32; 4], six: f32 }

/// A cube as six wedges around its diagonal. Neighbouring cubes share the same cut on their common side.
const WEDGES: [[usize; 4]; 6] = [[0, 1, 3, 7], [0, 3, 2, 7], [0, 2, 6, 7], [0, 6, 4, 7], [0, 4, 5, 7], [0, 5, 1, 7]];
const JUMP: f32 = 0.4;
/// Seconds in which a dent loses most of the room it was given once nothing presses any more.
const REFILLS: f32 = 0.16;

pub struct Tissue {
    set: Settings,
    nodes: HashMap<[i32; 3], u32>,
    rest: Vec<V>,
    skin: Vec<Skin>,
    soft: Vec<f32>,
    /// For every corner, 1 while a limb presses it and then less and less.
    pressed: Vec<f32>,
    from: Vec<V>,
    goal: Vec<V>,
    pos: Vec<V>,
    speed: Vec<V>,
    /// How far each corner is from its goal now.
    lift: Vec<V>,
    links: Links,
    tets: Vec<Tet>,
    /// Skin that a hand can press: its place at rest, its bones, its cell.
    surface: Vec<(V, Skin, Inside)>,
    /// For every rod, the spots that lie within it at rest: that limb is part of the soft one and never presses it.
    own: Vec<Vec<bool>>,
    fresh: bool,
}

impl Tissue {
    /// `soft` tells for every vertex how much of it belongs to soft parts.
    pub fn new(set: Settings, vertices: &[V], skins: &[Skin], soft: &[f32], resting: &[Capsule]) -> Tissue {
        let mut nodes: HashMap<[i32; 3], u32> = HashMap::new();
        let mut cells: Vec<[u32; 8]> = Vec::new();
        let mut known: HashMap<[i32; 3], ()> = HashMap::new();
        let mut rest: Vec<V> = Vec::new();
        for (&p, &share) in vertices.iter().zip(soft) {
            if share < 0.02 { continue; }
            let at = cell_of(p, set.cell);
            if known.insert(at, ()).is_some() { continue; }
            cells.push(core::array::from_fn(|corner| {
                let key = [at[0] + (corner & 1) as i32, at[1] + (corner >> 1 & 1) as i32, at[2] + (corner >> 2) as i32];
                *nodes.entry(key).or_insert_with(|| {
                    rest.push(v(key[0] as f32 * set.cell, key[1] as f32 * set.cell, key[2] as f32 * set.cell, 0.0));
                    rest.len() as u32 - 1
                })
            }));
        }
        // A corner goes with the bones of the vertices around it and is as soft as they are.
        let mut sums: Vec<(HashMap<u16, f32>, f32, f32)> = vec![(HashMap::new(), 0.0, 0.0); rest.len()];
        for ((&p, skin), &share) in vertices.iter().zip(skins).zip(soft) {
            let at = cell_of(p, set.cell);
            for corner in 0..8 {
                let key = [at[0] + (corner & 1), at[1] + (corner >> 1 & 1), at[2] + (corner >> 2)];
                let Some(&node) = nodes.get(&key) else { continue };
                let weight = 1.0 / (0.1 * set.cell + length(sub(rest[node as usize], p))).powi(2);
                let (bones, softness, total) = &mut sums[node as usize];
                for lane in 0..4 { *bones.entry(skin.bones[lane]).or_insert(0.0) += skin.shares[lane] * weight; }
                *softness += share * weight;
                *total += weight;
            }
        }
        let mut skin = Vec::with_capacity(rest.len());
        let mut node_soft = Vec::with_capacity(rest.len());
        for (bones, softness, total) in sums {
            let mut order: Vec<(u16, f32)> = bones.into_iter().collect();
            order.sort_by(|a, b| b.1.total_cmp(&a.1).then(a.0.cmp(&b.0)));
            order.truncate(4);
            let all: f32 = order.iter().map(|one| one.1).sum::<f32>().max(1e-9);
            let mut own = Skin { bones: [0; 4], shares: [0.0; 4] };
            for (lane, (bone, weight)) in order.into_iter().enumerate() { own.bones[lane] = bone; own.shares[lane] = weight / all; }
            skin.push(own);
            let share = softness / total.max(1e-9);
            node_soft.push(if share < 0.05 { 0.0 } else { share.min(1.0) });
        }
        let mut pairs: HashMap<(u32, u32), ()> = HashMap::new();
        let mut links = Vec::new();
        let mut tets = Vec::new();
        for cell in &cells {
            for wedge in WEDGES {
                let corners = wedge.map(|corner| cell[corner]);
                for (one, other) in [(0, 1), (0, 2), (0, 3), (1, 2), (1, 3), (2, 3)] {
                    let (a, b) = (corners[one].min(corners[other]), corners[one].max(corners[other]));
                    if node_soft[a as usize] + node_soft[b as usize] == 0.0 || pairs.insert((a, b), ()).is_some() { continue; }
                    links.push(Link { a, b, rest: length(sub(rest[a as usize], rest[b as usize])), soft: set.stretch });
                }
                if corners.iter().all(|&corner| node_soft[corner as usize] == 0.0) { continue; }
                tets.push(Tet { corners, six: six_volumes(corners.map(|corner| rest[corner as usize])) });
            }
        }
        let count = rest.len();
        let mut pos: Vec<V> = rest.iter().zip(&node_soft).map(|(&p, &share)| with_w(p, if share > 0.0 { 1.0 } else { 0.0 })).collect();
        pos.extend([all(0.0); 8]);
        let mut tissue = Tissue {
            set, nodes, skin, soft: node_soft, pos, tets, links: Links::new(&links, count as u32),
            from: rest.clone(), goal: rest.clone(), rest, speed: vec![all(0.0); count], pressed: vec![0.0; count], lift: vec![all(0.0); count],
            surface: Vec::new(), own: Vec::new(), fresh: true,
        };
        tissue.surface = vertices.iter().zip(skins).zip(soft)
            .filter_map(|((&p, &skin), &share)| (share > 0.1).then(|| tissue.inside(p, share).map(|cell| (p, skin, cell))).flatten()).collect();
        tissue.own = resting.iter().map(|rod| tissue.surface.iter().map(|one| rod.near(one.0).2 < 0.0).collect()).collect();
        tissue
    }

    pub fn points(&self) -> usize { self.soft.iter().filter(|&&share| share > 0.0).count() }

    pub fn reset(&mut self) { self.fresh = true; }

    /// Which cell a resting point lies in; none where nothing is soft.
    pub fn inside(&self, p: V, soft: f32) -> Option<Inside> {
        if soft <= 0.0 { return None; }
        let size = self.set.cell;
        let at = cell_of(p, size);
        let part = [x(p) / size - at[0] as f32, y(p) / size - at[1] as f32, z(p) / size - at[2] as f32];
        let mut inside = Inside { corners: [0; 8], shares: [0.0; 8], slopes: [all(0.0); 8], soft };
        for corner in 0..8usize {
            let bits = [corner & 1, corner >> 1 & 1, corner >> 2];
            let key = [at[0] + bits[0] as i32, at[1] + bits[1] as i32, at[2] + bits[2] as i32];
            inside.corners[corner] = *self.nodes.get(&key)?;
            let [a, b, c] = core::array::from_fn(|axis| if bits[axis] == 1 { part[axis] } else { 1.0 - part[axis] });
            let [da, db, dc] = bits.map(|bit| if bit == 1 { 1.0 / size } else { -1.0 / size });
            inside.shares[corner] = a * b * c;
            inside.slopes[corner] = v(da * b * c, a * db * c, a * b * dc, 0.0);
        }
        Some(inside)
    }

    /// How far a point has been carried from where its bones hold it.
    #[inline(always)]
    pub fn carried(&self, inside: &Inside) -> V {
        let mut sum = all(0.0);
        for corner in 0..8 { sum = add(sum, scale(self.lift[inside.corners[corner] as usize], inside.shares[corner])); }
        with_w(scale(sum, inside.soft), 0.0)
    }

    /// Turns a resting normal as the tissue around it has been bent.
    pub fn bent(&self, inside: &Inside, frame: &Frame, normal: V) -> V {
        let mut bent = normal;
        for corner in 0..8 {
            let lift = frame.back(self.lift[inside.corners[corner] as usize]);
            bent = sub(bent, scale(inside.slopes[corner], dot(lift, normal) * inside.soft));
        }
        unit(bent)
    }

    pub fn step(&mut self, world: &World, dt: f32, substeps: u32) {
        core::mem::swap(&mut self.from, &mut self.goal);
        let count = self.rest.len();
        let mut furthest = 0.0f32;
        for node in 0..count {
            self.goal[node] = self.skin[node].frame(&world.bones).place(self.rest[node]);
            furthest = furthest.max(length(sub(self.goal[node], self.from[node])));
        }
        if self.fresh || furthest > JUMP {
            self.fresh = false;
            self.from.copy_from_slice(&self.goal);
            for node in 0..count {
                self.pos[node] = with_w(self.goal[node], w(self.pos[node]));
                self.speed[node] = all(0.0);
            }
        }
        if dt > 0.0 { self.simulate(world, dt, substeps); }
        for node in 0..count { self.lift[node] = with_w(sub(self.pos[node], self.goal[node]), 0.0); }
    }

    fn simulate(&mut self, world: &World, dt: f32, substeps: u32) {
        let count = self.rest.len();
        let h = dt / substeps as f32;
        let turn = self.set.pace * core::f32::consts::TAU;
        let keep = (-2.0 * self.set.fade * turn * h).exp();
        let contacts = self.contacts(world);
        let refill = (-h / REFILLS).exp();
        for substep in 0..substeps {
            let now = (substep + 1) as f32 / substeps as f32;
            for node in 0..count {
                let goal = mix(self.from[node], self.goal[node], now);
                if self.soft[node] == 0.0 { self.pos[node] = with_w(goal, 0.0); continue; }
                let here = self.pos[node];
                // Only movement against the bones fades; otherwise a walk would leave the soft parts behind.
                let along = scale(sub(self.goal[node], self.from[node]), 1.0 / dt);
                let speed = add(along, scale(sub(self.speed[node], along), keep));
                self.speed[node] = here;
                let free = add(here, scale(speed, h));
                // Less soft parts are held tighter.
                let pull = 1.0 / (1.0 + self.soft[node] / (turn * turn * h * h));
                self.pos[node] = with_w(mix(free, goal, pull), 1.0);
            }
            self.links.solve(&mut self.pos, 1.0 / (h * h));
            self.keep_volume();
            for (rod, points) in &contacts {
                let rod_now = Capsule::between(&world.capsules_before[*rod], &world.capsules[*rod], now);
                for &(point, held) in points { self.press(&rod_now, point as usize, held, now); }
            }
            for node in 0..count {
                if self.soft[node] == 0.0 { continue; }
                let goal = mix(self.from[node], self.goal[node], now);
                let mut away = sub(self.pos[node], goal);
                let room = self.set.reach + (self.set.press - self.set.reach).max(0.0) * self.pressed[node];
                self.pressed[node] *= refill;
                let (far, most) = (length(away), room * self.soft[node]);
                if far > most { away = scale(away, most / far); }
                let place = with_w(add(goal, away), 1.0);
                self.speed[node] = scale(sub(place, self.speed[node]), 1.0 / h);
                self.pos[node] = place;
            }
        }
    }

    fn keep_volume(&mut self) {
        for Tet { corners, six } in &self.tets {
            let p = corners.map(|corner| self.pos[corner as usize]);
            let wrong = six_volumes(p) - six;
            let slopes = [
                cross(sub(p[3], p[1]), sub(p[2], p[1])), cross(sub(p[2], p[0]), sub(p[3], p[0])),
                cross(sub(p[3], p[0]), sub(p[1], p[0])), cross(sub(p[1], p[0]), sub(p[2], p[0])),
            ];
            let weight: f32 = (0..4).map(|one| w(p[one]) * dot(slopes[one], slopes[one])).sum();
            if weight < 1e-16 { continue; }
            let share = -wrong / weight;
            for one in 0..4 {
                let mass = w(p[one]);
                self.pos[corners[one] as usize] = with_w(add(p[one], scale(slopes[one], share * mass)), mass);
            }
        }
    }

    /// Pushes a spot of skin out of a limb by moving the corners of its cell.
    fn press(&mut self, rod: &Capsule, point: usize, held: V, now: f32) {
        let inside = self.surface[point].2;
        let mut place = held;
        let mut weight = 0.0;
        for corner in 0..8 {
            let node = inside.corners[corner] as usize;
            let share = inside.shares[corner] * inside.soft;
            place = add(place, scale(sub(self.pos[node], mix(self.from[node], self.goal[node], now)), share));
            weight += share * share * w(self.pos[node]);
        }
        let (_, away, outside) = rod.near(place);
        if outside >= 0.0 || weight < 1e-4 { return; }
        let push = scale(unit(away), -outside / weight);
        for corner in 0..8 {
            let node = inside.corners[corner] as usize;
            let mass = w(self.pos[node]);
            self.pos[node] = with_w(add(self.pos[node], scale(push, inside.shares[corner] * inside.soft * mass)), mass);
            self.pressed[node] = 1.0;
        }
    }

    /// Spots of skin a limb can reach before the next picture, and where the bones hold them.
    fn contacts(&self, world: &World) -> Vec<(usize, Vec<(u32, V)>)> {
        let (mut low, mut high) = (all(f32::MAX), all(f32::MIN));
        for &goal in &self.goal { low = smaller(low, goal); high = larger(high, goal); }
        let reach = self.set.reach.max(self.set.press);
        let near: Vec<usize> = world.capsules.iter().enumerate().filter(|(_, capsule)| {
            let (from, to) = bounds(capsule, reach);
            x(to) > x(low) && y(to) > y(low) && z(to) > z(low) && x(from) < x(high) && y(from) < y(high) && z(from) < z(high)
        }).map(|(rod, _)| rod).collect();
        if near.is_empty() { return Vec::new(); }
        let places: Vec<V> = self.surface.iter().map(|(p, skin, _)| skin.frame(&world.bones).place(*p)).collect();
        let mut found = Vec::new();
        for rod in near {
            let capsule = &world.capsules[rod];
            let (low, high) = bounds(capsule, self.set.reach);
            let points: Vec<(u32, V)> = places.iter().enumerate().filter_map(|(point, &place)| {
                let inside = x(place) > x(low) && y(place) > y(low) && z(place) > z(low) && x(place) < x(high) && y(place) < y(high) && z(place) < z(high);
                (inside && !self.own[rod][point] && capsule.near(place).2 < self.set.reach).then_some((point as u32, place))
            }).collect();
            if !points.is_empty() { found.push((rod, points)); }
        }
        found
    }
}

fn bounds(rod: &Capsule, more: f32) -> (V, V) {
    let around = w(rod.a).max(w(rod.b)) + more;
    let low = v(x(rod.a).min(x(rod.b)) - around, y(rod.a).min(y(rod.b)) - around, z(rod.a).min(z(rod.b)) - around, 0.0);
    let high = v(x(rod.a).max(x(rod.b)) + around, y(rod.a).max(y(rod.b)) + around, z(rod.a).max(z(rod.b)) + around, 0.0);
    (low, high)
}

fn cell_of(p: V, size: f32) -> [i32; 3] { [x(p), y(p), z(p)].map(|value| (value / size).floor() as i32) }

fn six_volumes([a, b, c, d]: [V; 4]) -> f32 { dot(cross(sub(b, a), sub(c, a)), sub(d, a)) }
