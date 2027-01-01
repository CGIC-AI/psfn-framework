//! Turns triangles made for drawing into a piece of cloth that hangs together.
use crate::links::Link;
use crate::math::*;
use std::cmp::Ordering;
use std::collections::{BinaryHeap, HashMap};

/// Corners split for the texture become one point again. Returns the point of each vertex, and a vertex of each point.
pub fn weld(vertices: &[V]) -> (Vec<u32>, Vec<u32>) {
    let mut known: HashMap<[i32; 3], u32> = HashMap::with_capacity(vertices.len());
    let mut first = Vec::new();
    let of = vertices.iter().enumerate().map(|(index, &p)| {
        // A quarter of a millimetre would join threads; this only joins what compression has rounded apart.
        let key = [x(p), y(p), z(p)].map(|value| (value * 20_000.0).round() as i32);
        *known.entry(key).or_insert_with(|| { first.push(index as u32); first.len() as u32 - 1 })
    }).collect();
    (of, first)
}

pub struct Fabric {
    /// Neighbours along an edge, and across it.
    pub edges: Vec<(u32, u32)>,
    pub folds: Vec<(u32, u32)>,
}

pub fn fabric(triangles: &[[u32; 3]]) -> Fabric {
    let mut sides: HashMap<(u32, u32), Vec<u32>> = HashMap::with_capacity(triangles.len() * 2);
    let mut edges = Vec::new();
    for &[a, b, c] in triangles {
        for (p, q, other) in [(a, b, c), (b, c, a), (c, a, b)] {
            let key = (p.min(q), p.max(q));
            let side = sides.entry(key).or_insert_with(|| { edges.push(key); Vec::new() });
            if !side.contains(&other) { side.push(other); }
        }
    }
    let folds = edges.iter().filter_map(|key| match sides[key][..] {
        [p, q] if p != q => Some((p, q)),
        _ => None,
    }).collect();
    Fabric { edges, folds }
}

#[derive(PartialEq)]
struct Reached { far: f32, point: u32 }
impl Eq for Reached {}
impl PartialOrd for Reached { fn partial_cmp(&self, other: &Self) -> Option<Ordering> { Some(self.cmp(other)) } }
impl Ord for Reached { fn cmp(&self, other: &Self) -> Ordering { other.far.total_cmp(&self.far) } }

/// The way along the cloth from each point to the nearest one that is held, and which one that is.
pub fn distances(points: &[V], links: &[(u32, u32)], held: &[bool]) -> Vec<(f32, u32)> {
    let mut near: Vec<Vec<(u32, f32)>> = vec![Vec::new(); points.len()];
    for &(a, b) in links {
        let long = length(sub(points[a as usize], points[b as usize]));
        near[a as usize].push((b, long));
        near[b as usize].push((a, long));
    }
    let mut best = vec![(f32::INFINITY, u32::MAX); points.len()];
    let mut queue = BinaryHeap::new();
    for (point, &is) in held.iter().enumerate() {
        if is { best[point] = (0.0, point as u32); queue.push(Reached { far: 0.0, point: point as u32 }); }
    }
    while let Some(Reached { far, point }) = queue.pop() {
        if far > best[point as usize].0 { continue; }
        for &(next, long) in &near[point as usize] {
            if far + long < best[next as usize].0 {
                best[next as usize] = (far + long, best[point as usize].1);
                queue.push(Reached { far: far + long, point: next });
            }
        }
    }
    best
}

/// Which piece each point belongs to.
pub fn pieces(count: usize, links: &[(u32, u32)]) -> Vec<u32> {
    let mut parent: Vec<u32> = (0..count as u32).collect();
    fn root(parent: &mut [u32], mut at: u32) -> u32 {
        while parent[at as usize] != at {
            parent[at as usize] = parent[parent[at as usize] as usize];
            at = parent[at as usize];
        }
        at
    }
    for &(a, b) in links {
        let (a, b) = (root(&mut parent, a), root(&mut parent, b));
        parent[a.max(b) as usize] = a.min(b);
    }
    (0..count as u32).map(|point| root(&mut parent, point)).collect()
}

/// Sews buttons, seams and linings to the cloth they lie on: each point to the nearest one within `reach` that
/// belongs to another piece or to the other side of a fold.
pub fn stitches(points: &[V], faces: &[V], piece: &[u32], reach: f32) -> Vec<(u32, u32)> {
    let cell = |p: V| [x(p), y(p), z(p)].map(|value| (value / reach).floor() as i32);
    let mut grid: HashMap<[i32; 3], Vec<u32>> = HashMap::new();
    for (index, &p) in points.iter().enumerate() { grid.entry(cell(p)).or_default().push(index as u32); }
    let mut found = Vec::new();
    for (index, &p) in points.iter().enumerate() {
        let [cx, cy, cz] = cell(p);
        let mut best = (reach, u32::MAX);
        for dx in -1..=1 { for dy in -1..=1 { for dz in -1..=1 {
            for &other in grid.get(&[cx + dx, cy + dy, cz + dz]).into_iter().flatten() {
                if piece[other as usize] == piece[index] && dot(faces[other as usize], faces[index]) > -0.3 { continue; }
                let far = length(sub(points[other as usize], p));
                if far < best.0 { best = (far, other); }
            }
        } } }
        if best.1 != u32::MAX { found.push((index as u32, best.1)); }
    }
    found
}

pub fn link(points: &[V], (a, b): (u32, u32), soft: f32) -> Link {
    Link { a, b, rest: length(sub(points[a as usize], points[b as usize])), soft }
}
