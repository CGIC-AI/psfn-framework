//! Lengths that want to stay what they are, solved four at a time. The four of a group share no point.
use crate::math::*;
use core::arch::wasm32::*;

pub struct Link { pub a: u32, pub b: u32, pub rest: f32, pub soft: f32 }

struct Four { a: [u32; 4], b: [u32; 4], rest: V, soft: V }

pub struct Links { fours: Vec<Four> }

/// Groups that are still looking for members. More give fuller groups but shuffle the order more.
const OPEN: usize = 24;

impl Links {
    /// Keeps the order of `links` as well as it can: from what holds the cloth outwards, a pull travels far in one pass.
    pub fn new(links: &[Link], spare: u32) -> Self {
        let mut open: Vec<Vec<usize>> = Vec::new();
        let mut done: Vec<Vec<usize>> = Vec::new();
        for (index, link) in links.iter().enumerate() {
            let free = |group: &Vec<usize>| group.iter().all(|&other| {
                let o = &links[other];
                o.a != link.a && o.a != link.b && o.b != link.a && o.b != link.b
            });
            match open.iter().position(free) {
                Some(at) => {
                    open[at].push(index);
                    if open[at].len() == 4 { done.push(open.remove(at)); }
                }
                None => {
                    if open.len() == OPEN { done.push(open.remove(0)); }
                    open.push(vec![index]);
                }
            }
        }
        done.extend(open);
        let fours = done.iter().map(|group| {
            // An empty place links two spare points that never move and belong to this lane alone.
            let (mut a, mut b) = ([0u32; 4], [0u32; 4]);
            let (mut rest, mut soft) = ([1.0f32; 4], [1.0f32; 4]);
            for lane in 0..4 {
                a[lane] = spare + lane as u32 * 2;
                b[lane] = spare + lane as u32 * 2 + 1;
                if let Some(&index) = group.get(lane) {
                    let link = &links[index];
                    a[lane] = link.a;
                    b[lane] = link.b;
                    rest[lane] = link.rest;
                    soft[lane] = link.soft;
                }
            }
            Four { a, b, rest: v(rest[0], rest[1], rest[2], rest[3]), soft: v(soft[0], soft[1], soft[2], soft[3]) }
        }).collect();
        Links { fours }
    }

    /// `rate` is one over the square of the time step.
    pub fn solve(&self, pos: &mut [V], rate: f32) {
        let rate = all(rate);
        let tiny = all(1e-12);
        for Four { a, b, rest, soft } in &self.fours {
            // Every index was checked against the number of points when the body was built.
            unsafe {
                let p = pos.as_mut_ptr();
                let (a0, a1, a2, a3) = (p.add(a[0] as usize), p.add(a[1] as usize), p.add(a[2] as usize), p.add(a[3] as usize));
                let (b0, b1, b2, b3) = (p.add(b[0] as usize), p.add(b[1] as usize), p.add(b[2] as usize), p.add(b[3] as usize));
                let (ax, ay, az, aw) = turn(*a0, *a1, *a2, *a3);
                let (bx, by, bz, bw) = turn(*b0, *b1, *b2, *b3);
                let (dx, dy, dz) = (sub(ax, bx), sub(ay, by), sub(az, bz));
                let long = f32x4_sqrt(add(add(mul(dx, dx), mul(dy, dy)), add(mul(dz, dz), tiny)));
                let weight = add(add(aw, bw), add(mul(*soft, rate), tiny));
                let share = f32x4_div(sub(long, *rest), mul(long, weight));
                let (sa, sb) = (mul(share, aw), mul(share, bw));
                let (r0, r1, r2, r3) = turn(sub(ax, mul(dx, sa)), sub(ay, mul(dy, sa)), sub(az, mul(dz, sa)), aw);
                let (q0, q1, q2, q3) = turn(add(bx, mul(dx, sb)), add(by, mul(dy, sb)), add(bz, mul(dz, sb)), bw);
                *a0 = r0; *a1 = r1; *a2 = r2; *a3 = r3;
                *b0 = q0; *b1 = q1; *b2 = q2; *b3 = q3;
            }
        }
    }
}
