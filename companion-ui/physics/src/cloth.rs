//! One piece of clothing. Its points follow the skin where it sits tight, and fall, swing and crease where it is loose.
use crate::surface::{along, Surface};
use crate::capsules::{on_arm, Capsule};
use crate::links::{Link, Links};
use crate::math::*;
use crate::mesh;
use crate::skin::Skin;
use crate::flesh::write;
use crate::tissue::{Inside, Tissue};
use crate::World;

/// As they arrive from the page, in this order.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Settings {
    /// Metres the loosest point may leave the place its bones give it.
    pub reach: f32,
    /// How far threads give, and how easily the cloth folds. Zero does not give at all.
    pub stretch: f32,
    pub fold: f32,
    /// Share of its speed the cloth loses in a second, as an exponent; the air takes more where the cloth faces it.
    pub damping: f32,
    pub drag: f32,
    pub friction: f32,
    pub thickness: f32,
    /// Separate pieces closer than this are sewn together.
    pub stitch: f32,
    pub gravity: f32,
}

/// A jump this long between two pictures is a new place, not a movement.
const JUMP: f32 = 0.4;
/// The skin below a point counts when the spots around know it this well, from 0 to 1.
const KNOWN: f32 = 0.3;
/// So far an arm that comes from below may push cloth in one small step to get on top of it, in metres.
const PUSHES: f32 = 0.004;
/// So far a point may be flung between two pictures and still find what it hits, in metres. Any less, and single points get through her.
const FLUNG: f32 = 0.03;
/// What pushes this much downwards presses cloth onto a seat, as the height of a direction.
const DOWN: f32 = -0.3;
/// How much further a skirt may leave its bones on a seat, as a share of `reach`.
const LYING: f32 = 8.0;
/// How much of that way it takes back in a second while she sits down or gets up, so that it goes along instead of getting caught.
const LED: f32 = 6.0;
/// And how strongly it is drawn back, as a share of that way for each second squared, so that it keeps in order afterwards.
const GUIDED: f32 = 2500.0;
/// The share of its speed that it loses there on top, in a second as an exponent: what lies does not swing.
const CALM: f32 = 12.0;
/// Cloth never hangs further from what holds it than along its threads, and this much give.
const GIVE: f32 = 1.02;

pub struct Cloth {
    set: Settings,
    rest: Vec<V>,
    /// Away from her body, on both sides of a lining.
    rest_normal: Vec<V>,
    skin: Vec<Skin>,
    loose: Vec<f32>,
    /// How deep below the place its bones give it a point may sink before it meets skin.
    sink: Vec<f32>,
    /// How much of a skirt each point is, from 0 to 1. That part lies freely on a seat.
    hangs: Vec<f32>,
    /// Soft tissue this cloth is worn over, and its cell for each point.
    under: Vec<Option<Inside>>,
    frames: Vec<Frame>,
    /// Where the bones alone would put each point; `goal` adds what lies soft below it.
    held: Vec<V>,
    from: Vec<V>,
    goal: Vec<V>,
    normal: Vec<V>,
    /// `w` is the inverse mass; 0 holds a point to its goal. Eight spare points follow for the links.
    pos: Vec<V>,
    speed: Vec<V>,
    /// How far from its goal each point hung when no hand was on her.
    hung: Vec<V>,
    links: Links,
    tethers: Vec<(u32, u32, f32)>,
    free: Vec<u32>,
    triangles: Vec<[u32; 3]>,
    /// Area normals where the bones alone hold the cloth, to tell how far it has turned.
    flat: Vec<V>,
    turned: Vec<V>,
    shown: Vec<V>,
    /// Vertices of the drawn mesh that change, and the point each belongs to.
    pub vertices: Vec<u32>,
    /// For every rod, how far each point has to stay outside of it. Where a rod is thicker than she is, the
    /// dress she was fitted with is right and the rod is wrong.
    apart: Vec<Vec<f32>>,
    /// Points that belong to a sleeve. Arms are inside of it, and lie on all other cloth from outside.
    sleeve: Vec<bool>,
    /// Points that she presses down onto what is below her in this small step.
    pressed: Vec<bool>,
    arms: core::ops::Range<usize>,
    /// The same for her skin, for each free point; and where that skin is during this step: a place, the way out, and
    /// in `w` how far out of that place the point has to be at its end.
    above: Vec<f32>,
    backstop: Vec<Option<(V, V)>>,
    of: Vec<u32>,
    drawn_normal: Vec<V>,
    pub positions: Vec<f32>,
    pub normals: Vec<f32>,
    fresh: bool,
}

impl Cloth {
    pub fn new(set: Settings, vertices: &[V], normals: &[V], outs: &[V], skins: &[Skin], loose: &[f32], sink: &[f32], hangs: &[f32], index: &[u32], resting: &[Capsule], arms: &core::ops::Range<usize>, tissue: Option<(&Tissue, &[f32])>, surface: Option<&Surface>) -> Cloth {
        let (all_of, first) = mesh::weld(vertices);
        let all_loose: Vec<f32> = first.iter().map(|&vertex| loose[vertex as usize]).collect();
        // Only triangles with a loose corner matter; their other corners hold them.
        let touched: Vec<[u32; 3]> = index.chunks_exact(3).map(|t| [all_of[t[0] as usize], all_of[t[1] as usize], all_of[t[2] as usize]])
            .filter(|&[a, b, c]| a != b && b != c && c != a && [a, b, c].iter().any(|&p| all_loose[p as usize] > 0.0)).collect();
        let mut point_of = vec![u32::MAX; first.len()];
        let mut kept: Vec<u32> = Vec::new();
        let triangles: Vec<[u32; 3]> = touched.iter().map(|corners| corners.map(|old| {
            if point_of[old as usize] == u32::MAX { point_of[old as usize] = kept.len() as u32; kept.push(first[old as usize]); }
            point_of[old as usize]
        })).collect();
        let count = kept.len();
        let rest: Vec<V> = kept.iter().map(|&vertex| vertices[vertex as usize]).collect();
        let loose: Vec<f32> = kept.iter().map(|&vertex| loose[vertex as usize]).collect();
        let mut drawn = Vec::new();
        let mut of = Vec::new();
        for (vertex, &old) in all_of.iter().enumerate() {
            let point = point_of[old as usize];
            if point != u32::MAX { drawn.push(vertex as u32); of.push(point); }
        }

        let outs: Vec<V> = kept.iter().map(|&vertex| outs[vertex as usize]).collect();
        let faces: Vec<V> = kept.iter().map(|&vertex| normals[vertex as usize]).collect();
        let fabric = mesh::fabric(&triangles);
        let piece = mesh::pieces(count, &fabric.edges);
        let sewn = if set.stitch > 0.0 { mesh::stitches(&rest, &faces, &piece, set.stitch) } else { Vec::new() };
        let held: Vec<bool> = loose.iter().map(|&share| share <= 0.0).collect();
        let threads: Vec<(u32, u32)> = fabric.edges.iter().chain(&sewn).copied().collect();
        let ways = mesh::distances(&rest, &threads, &held);
        let mut links: Vec<Link> = threads.iter().map(|&pair| mesh::link(&rest, pair, set.stretch))
            .chain(fabric.folds.iter().map(|&pair| mesh::link(&rest, pair, set.fold)))
            .filter(|link| !(held[link.a as usize] && held[link.b as usize])).collect();
        let order = |link: &Link| ways[link.a as usize].0.min(ways[link.b as usize].0);
        links.sort_by(|one, two| order(one).total_cmp(&order(two)));
        let tethers = (0..count as u32).filter_map(|point| {
            let (far, anchor) = ways[point as usize];
            (far > 0.0 && far.is_finite()).then_some((point, anchor, far * GIVE))
        }).collect();

        let mut pos: Vec<V> = rest.iter().zip(&held).map(|(&p, &is)| with_w(p, if is { 0.0 } else { 1.0 })).collect();
        pos.extend([all(0.0); 8]);
        let apart = resting.iter().map(|rod| rest.iter().map(|&p| rod.near(p).2.min(set.thickness)).collect()).collect();
        let sleeve: Vec<bool> = rest.iter().map(|&p| on_arm(p, resting, arms)).collect();
        let free: Vec<u32> = (0..count as u32).filter(|&point| !held[point as usize]).collect();
        let above = free.iter().map(|&point| {
            let skin = surface.and_then(|surface| surface.outside(rest[point as usize], outs[point as usize], Some(sleeve[point as usize])));
            skin.map_or(set.thickness, |(far, ..)| far.min(set.thickness))
        }).collect();
        Cloth {
            set, loose, pos, tethers, of, apart, sleeve, arms: arms.clone(), pressed: vec![false; count], above, backstop: Vec::with_capacity(free.len()),
            sink: kept.iter().map(|&vertex| sink[vertex as usize]).collect(),
            hangs: kept.iter().map(|&vertex| hangs[vertex as usize]).collect(),
            skin: kept.iter().map(|&vertex| skins[vertex as usize]).collect(),
            rest_normal: outs,
            drawn_normal: drawn.iter().map(|&vertex| normals[vertex as usize]).collect(),
            under: match tissue {
                Some((tissue, soft)) => kept.iter().map(|&vertex| tissue.inside(vertices[vertex as usize], soft[vertex as usize])).collect(),
                None => vec![None; count],
            },
            held: rest.clone(),
            frames: vec![Frame::zero(); count],
            from: rest.clone(), goal: rest.clone(), normal: vec![all(0.0); count],
            speed: vec![all(0.0); count], hung: vec![all(0.0); count],
            links: Links::new(&links, count as u32),
            free,
            flat: vec![all(0.0); count], turned: vec![all(0.0); count], shown: rest.clone(),
            positions: vec![0.0; drawn.len() * 3], normals: vec![0.0; drawn.len() * 3],
            vertices: drawn, triangles, rest, fresh: true,
        }
    }

    pub fn points(&self) -> usize { self.free.len() }

    pub fn reset(&mut self) { self.fresh = true; }

    /// How far along a ray a hand meets this cloth. It stops where the cloth hung before the hand came: a hand
    /// that followed the cloth it pushes would push it ever further.
    pub fn meets(&self, from: V, way: V) -> Option<f32> {
        (0..self.goal.len()).filter(|&point| along(from, way, self.pos[point], 0.02).is_some())
            .map(|point| dot(sub(add(self.goal[point], self.hung[point]), from), way)).filter(|&far| far > 0.0).reduce(f32::min)
    }

    /// Moves the cloth on by `dt` and returns how far, in metres, the point that moved most over the body went.
    pub fn step(&mut self, world: &World, tissue: Option<&Tissue>, surface: Option<&Surface>, dt: f32, substeps: u32, touched: bool) -> f32 {
        core::mem::swap(&mut self.from, &mut self.goal);
        let mut furthest = 0.0f32;
        for point in 0..self.goal.len() {
            let frame = self.skin[point].frame(&world.bones);
            self.frames[point] = frame;
            self.held[point] = frame.place(self.rest[point]);
            self.goal[point] = match (tissue, &self.under[point]) {
                (Some(tissue), Some(inside)) => add(self.held[point], tissue.carried(inside)),
                _ => self.held[point],
            };
            self.normal[point] = unit(frame.turn(self.rest_normal[point]));
            // Cloth that lies on a lap faces up, whatever its bones say.
            if world.lying * self.hangs[point] > 0.5 {
                let out = dot(self.flat[point], self.normal[point]);
                self.normal[point] = if out < 0.0 { scale(self.turned[point], -1.0) } else { self.turned[point] };
            }
            furthest = furthest.max(length(sub(self.goal[point], self.from[point])));
        }
        if self.fresh || furthest > JUMP {
            self.fresh = false;
            self.from.copy_from_slice(&self.goal);
            for (point, goal) in self.goal.iter().enumerate() {
                self.pos[point] = with_w(*goal, w(self.pos[point]));
                self.speed[point] = all(0.0);
            }
        }
        if dt > 0.0 {
            self.find_skin(surface);
            self.simulate(world, dt, substeps);
        }
        for point in 0..self.goal.len() {
            if w(self.pos[point]) == 0.0 { self.pos[point] = with_w(self.goal[point], 0.0); }
            if !touched { self.hung[point] = sub(self.pos[point], self.goal[point]); }
        }
        self.show()
    }

    /// Where her skin will be below each loose point when this step ends. The bones of the cloth are not those of the
    /// skin below it: a thigh that rises would come through a hem that hangs on the hips.
    fn find_skin(&mut self, surface: Option<&Surface>) {
        self.backstop.clear();
        let Some(surface) = surface else { return };
        for (&point, &above) in self.free.iter().zip(&self.above) {
            let point = point as usize;
            // It goes along with its bones at least; only what is left then is for the skin to push.
            let here = add(self.pos[point], sub(self.goal[point], self.from[point]));
            self.backstop.push(match surface.outside(here, self.normal[point], Some(self.sleeve[point])) {
                Some((far, out, known)) if known > KNOWN => Some((with_w(here, above - far), out)),
                _ => None,
            });
        }
    }

    fn simulate(&mut self, world: &World, dt: f32, substeps: u32) {
        let Settings { reach, damping, drag, friction, thickness, gravity, .. } = self.set;
        let h = dt / substeps as f32;
        let contacts = self.contacts(world);
        for substep in 0..substeps {
            let before = substep as f32 / substeps as f32;
            let now = (substep + 1) as f32 / substeps as f32;
            let keep = (-damping * h).exp();
            let calm = 1.0 - (-CALM * world.lying * (1.0 - world.led) * h).exp();
            for point in 0..self.goal.len() {
                if w(self.pos[point]) == 0.0 {
                    self.pos[point] = with_w(mix(self.from[point], self.goal[point], now), 0.0);
                    continue;
                }
                let here = self.pos[point];
                let mut speed = scale(self.speed[point], keep * (1.0 - calm * self.hangs[point]));
                // Air pushes most where the cloth stands across it.
                let air = sub(world.wind(here), speed);
                let faces = dot(unit(air), self.normal[point]).abs();
                let taken = 1.0 - (-drag * (0.25 + 0.75 * faces) * h).exp();
                speed = add(speed, scale(air, taken));
                speed = sub(speed, v(0.0, gravity * h, 0.0, 0.0));
                self.speed[point] = here;
                self.pos[point] = with_w(add(here, scale(speed, h)), 1.0);
            }
            // `speed` holds the place before this step until it becomes a speed again below.
            self.links.solve(&mut self.pos, 1.0 / (h * h));
            for &(point, anchor, far) in &self.tethers {
                let away = sub(self.pos[point as usize], self.pos[anchor as usize]);
                let long = length(away);
                if long > far {
                    let place = add(self.pos[anchor as usize], scale(away, far / long));
                    self.pos[point as usize] = with_w(place, 1.0);
                }
            }
            self.pressed.fill(false);
            for (rod, points) in &contacts {
                let was = Capsule::between(&world.capsules_before[*rod], &world.capsules[*rod], before);
                let is = Capsule::between(&world.capsules_before[*rod], &world.capsules[*rod], now);
                for &point in points {
                    let here = self.pos[point as usize];
                    let (t, away, outside) = is.near(here);
                    let inside = self.apart[*rod][point as usize] - outside;
                    if inside <= 0.0 { continue; }
                    let mut out = unit(away);
                    let mut push = inside;
                    let normal = self.normal[point as usize];
                    // A hand that the hem has swung over belongs on top of it, so the cloth goes back in under the hand.
                    if self.arms.contains(rod) && !self.sleeve[point as usize] && dot(out, normal) > 0.0 {
                        let axis = unit(sub(is.b, is.a));
                        out = unit(sub(scale(axis, dot(axis, normal)), normal));
                        push = (w(mix(is.a, is.b, t)) + self.apart[*rod][point as usize] - dot(away, out)).clamp(0.0, PUSHES);
                    }
                    self.pressed[point as usize] |= y(out) < DOWN;
                    let mut place = add(here, scale(out, push));
                    // Cloth that rests on an arm goes along with it.
                    let carried = sub(mix(is.a, is.b, t), mix(was.a, was.b, t));
                    let slid = sub(sub(place, self.speed[point as usize]), carried);
                    let along = sub(slid, scale(out, dot(slid, out)));
                    let long = length(along);
                    if long > 1e-9 { place = sub(place, scale(along, (friction * push / long).min(1.0))); }
                    self.pos[point as usize] = with_w(place, 1.0);
                }
            }
            for (at, &point) in self.free.iter().enumerate() {
                let point = point as usize;
                let goal = mix(self.from[point], self.goal[point], now);
                let normal = self.normal[point];
                let mut away = sub(self.pos[point], goal);
                let free = world.lying * self.hangs[point];
                let deep = dot(away, normal) + self.sink[point];
                if deep < 0.0 { away = sub(away, scale(normal, deep * (1.0 - free))); }
                let far = length(away);
                let most = reach * (self.loose[point] + free * LYING);
                if far > most { away = scale(away, most / far); }
                away = scale(away, 1.0 - free * (LED * world.led + GUIDED * h) * h);
                let mut place = add(goal, away);
                if let Some(&Some((skin, out))) = self.backstop.get(at) {
                    let need = w(skin);
                    // What lies too deep comes out evenly over the whole step instead of jumping.
                    let skin = sub(skin, scale(sub(self.goal[point], self.from[point]), 1.0 - now));
                    let short = (if need > 0.0 { need * now } else { need }) - dot(sub(place, skin), out);
                    if short > 0.0 { place = add(place, scale(out, short)); self.pressed[point] |= y(out) < DOWN; }
                }
                // A seat does not give way, so what is caught between it and her lies on it and stays there.
                if let Some((out, push)) = world.seat.as_ref().and_then(|seat| seat.out(place, thickness)) {
                    let before = self.speed[point];
                    place = if self.pressed[point] && y(out) > 0.5 { sub(before, scale(out, dot(sub(before, add(place, scale(out, push))), out))) } else { add(place, scale(out, push)) };
                    let slid = sub(place, self.speed[point]);
                    let along = sub(slid, scale(out, dot(slid, out)));
                    let long = length(along);
                    if long > 1e-9 { place = sub(place, scale(along, (friction * push / long).min(1.0))); }
                }
                let place = with_w(place, 1.0);
                self.speed[point] = scale(sub(place, self.speed[point]), 1.0 / h);
                self.pos[point] = place;
            }
        }
    }

    /// Who can touch what before the next picture. Most points are far from most rods.
    fn contacts(&self, world: &World) -> Vec<(usize, Vec<u32>)> {
        world.capsules.iter().enumerate().filter_map(|(rod, capsule)| {
            let moved = length(sub(capsule.a, world.capsules_before[rod].a)).max(length(sub(capsule.b, world.capsules_before[rod].b)));
            let margin = self.set.thickness + moved + FLUNG;
            let points: Vec<u32> = self.free.iter().copied().filter(|&point| {
                let moved = length(sub(self.goal[point as usize], self.from[point as usize]));
                !(world.lying * self.hangs[point as usize] > 0.5 && self.arms.contains(&rod)) && capsule.near(self.pos[point as usize]).2 < margin + moved
            }).collect();
            (!points.is_empty()).then_some((rod, points))
        }).collect()
    }

    /// Takes the cloth back into the resting pose. The graphics card then moves it with the bones of its own
    /// picture, so that what sits tight never lags behind, also when this result arrives one picture late.
    fn show(&mut self) -> f32 {
        let mut most = 0.0f32;
        for point in 0..self.rest.len() {
            let frame = &self.frames[point];
            let moved = frame.back(sub(self.pos[point], self.held[point]));
            let place = add(self.rest[point], moved);
            most = most.max(length(sub(place, self.shown[point])));
            self.shown[point] = place;
        }
        area_normals(&self.triangles, &self.goal, &mut self.flat);
        area_normals(&self.triangles, &self.pos, &mut self.turned);
        for (at, &point) in self.of.iter().enumerate() {
            let point = point as usize;
            // The card will carry the normal along with the bones, so it gets one that arrives where it belongs.
            let frame = &self.frames[point];
            let normal = frame.back(swing(self.flat[point], self.turned[point], unit(frame.turn(self.drawn_normal[at]))));
            write(&mut self.positions, at, self.shown[point]);
            write(&mut self.normals, at, normal);
        }
        most
    }
}

fn area_normals(triangles: &[[u32; 3]], points: &[V], normals: &mut [V]) {
    normals.fill(all(0.0));
    for &[a, b, c] in triangles {
        let (a, b, c) = (a as usize, b as usize, c as usize);
        let normal = cross(sub(points[b], points[a]), sub(points[c], points[a]));
        for corner in [a, b, c] { normals[corner] = add(normals[corner], normal); }
    }
    for normal in normals { *normal = unit(*normal); }
}

/// Turns `what` by the shortest way that takes `from` to `to`. Hand-made normals keep their shape that way.
fn swing(from: V, to: V, what: V) -> V {
    let cosine = dot(from, to);
    if cosine < -0.999 { return scale(what, -1.0); }
    let axis = cross(from, to);
    add(add(what, cross(axis, what)), scale(cross(axis, cross(axis, what)), 1.0 / (1.0 + cosine)))
}
