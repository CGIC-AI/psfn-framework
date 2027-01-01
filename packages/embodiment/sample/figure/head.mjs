/** Her head: one skin from the crown down into the collar with openings for eyes and mouth, and what lies in and on it. */
import { ball, limb, melt, skinOf, union } from './field.mjs';
import { add, bell, clamp, colour, lerp, mix, normalize, scale, smoothstep, sub } from './math.mjs';
import { dress, grid, joined, mirrored, normalsOf } from './part.mjs';
import { CHIN, enlarged, EYES, shares, blend } from './skeleton.mjs';
import { EXPRESSIONS, faceFor } from './face-shapes.mjs';
import { drawPng } from './png.mjs';
import { triangulate } from './triangles.mjs';

const at = (x, y, z) => [x, CHIN + y, z];
export const skull = union(0.07,
  ball(at(0, 0.146, -0.01), [0.095, 0.1, 0.1]),
  ball(at(0, 0.09, 0.016), [0.073, 0.083, 0.073]),
  ...[1, -1].map(sign => ball(at(0.033 * sign, 0.07, 0.04), [0.029, 0.026, 0.033])),
  ball(at(0, 0.02, 0.052), [0.02, 0.016, 0.019]));
const nose = union(0.006, ball(at(0, 0.064, 0.0922), [0.0075, 0.0062, 0.0075]), limb(at(0, 0.086, 0.088), at(0, 0.066, 0.0905), 0.0028, 0.004));
const neck = limb(at(0, -0.1, -0.012), at(0, 0.05, -0.014), 0.038, 0.033);
const head = (x, y, z) => melt(melt(skull(x, y, z), nose(x, y, z), 0.011), neck(x, y, z), 0.036);

const MOUTH = CHIN + 0.0375;
/** Between lid and eye, in metres, so that a lid that moves in a straight line never cuts into it. */
const LID = 0.0021;

/* ---- Depth of her face behind each point of a front view ---- */

const known = new Map();
function depth(x, y) {
  const key = `${x} ${y}`;
  const before = known.get(key);
  if (before !== undefined) return before;
  let z = 0.16;
  for (let turn = 0; turn < 60; turn += 1) {
    const off = head(x, y, z);
    z -= off * 0.9;
    if (Math.abs(off) < 1e-7 || z < -0.05) break;
  }
  known.set(key, z);
  return z;
}
const raised = (a, b, soft) => -melt(-a, -b, soft);
/** The same with the lids, which lie over the round of the eyes. */
function front(x, y) {
  const [side, up, radius] = [Math.abs(x) - EYES.x, y - EYES.y, EYES.radius + LID];
  const round = radius * radius - side * side - up * up;
  return round > 0 ? raised(depth(x, y), EYES.z + Math.sqrt(round), 0.006) : depth(x, y);
}

/* ---- Edges of the eyes and the mouth ---- */

const WIDE = 0.0212;
const arch = (u, power) => Math.max(0, 1 - Math.abs(u) ** power) ** 0.6;
const openTop = (u, wide) => 0.0181 * arch(u, 2.7) + 0.0012 * u + wide * arch(u, 2);
const openLow = (u, wide) => -0.0182 * arch(u, 2.6) + 0.0012 * u - wide * 0.4 * arch(u, 2);
/** Where the lids meet. */
const meet = u => -0.0112 * arch(u, 1.7) + 0.0012 * u;
/** A point on the edge of her left eye. `u` runs from the inner (-1) to the outer corner (1). */
function lidEdge(u, upper, { close, raise, lift, slant, wide }) {
  const low = lerp(openLow(u, wide), meet(u), raise) + lift * arch(u, 1.8);
  const high = Math.max(low, lerp(openTop(u, wide), meet(u), close) + slant * u * arch(u, 2));
  return [EYES.x + WIDE * u, EYES.y + (upper ? high : low)];
}
function lipEdge(u, upper, { w, c, up, lo, round, y }) {
  return [w * u, MOUTH + y + c * (u * u - 0.4) + (upper ? up : -lo) * arch(u, round)];
}
/** The open eye and the half open mouth in which the skin is laid out. */
const OPEN = { close: 0, raise: 0, lift: 0, slant: 0, wide: 0 };
const PARTED = { w: 0.019, c: 0.002, up: 0.005, lo: 0.0065, round: 2, y: 0 };
const loop = (edge, count) => Array.from({ length: count }, (_, step) => {
  const turn = (step + 0.5) / count * 2 * Math.PI;
  return { u: Math.cos(turn), upper: Math.sin(turn) > 0, spot: edge(Math.cos(turn), Math.sin(turn) > 0) };
});
const LOOPS = [
  { name: 'left', sign: 1, edge: (u, upper, state = OPEN) => lidEdge(u, upper, state), count: 52 },
  { name: 'right', sign: -1, edge: (u, upper, state = OPEN) => { const [x, y] = lidEdge(u, upper, state); return [-x, y]; }, count: 52 },
  { name: 'mouth', sign: 1, edge: (u, upper, state = PARTED) => lipEdge(u, upper, state), count: 44 },
].map(one => ({ ...one, points: loop(one.edge, one.count), fine: loop(one.edge, 720) }));

/** The place on an edge that is nearest to a point of the front view. */
function nearest({ fine }, x, y) {
  let best = fine[0];
  let least = Infinity;
  for (const one of fine) {
    const far = (one.spot[0] - x) ** 2 + (one.spot[1] - y) ** 2;
    if (far < least) { least = far; best = one; }
  }
  return { u: best.u, upper: best.upper, far: Math.sqrt(least) };
}

/* ---- The skin ---- */

/** Rings around each opening, in metres from its edge. */
const RINGS = { eye: [0, 0.0012, 0.0028, 0.005, 0.0078, 0.0112], mouth: [0, 0.0013, 0.0028, 0.0046, 0.007, 0.0102] };
const CENTRE = at(0, 0.1, 0);
const CUT = CHIN - 0.062;

function ray(way) {
  let [low, high] = [0.02, 0.22];
  for (let turn = 0; turn < 40; turn += 1) {
    const middle = (low + high) / 2;
    if (head(...add(CENTRE, scale(way, middle))) < 0) low = middle; else high = middle;
  }
  return add(CENTRE, scale(way, low));
}

function layOut() {
  const points = [];
  const owner = [];
  for (const [number, one] of LOOPS.entries()) {
    const rings = number === 2 ? RINGS.mouth : RINGS.eye;
    for (const [ring, out] of rings.entries()) {
      one.points.forEach(({ spot }, step) => {
        const [before, after] = [one.points.at(step - 1).spot, one.points[(step + 1) % one.count].spot];
        const way = normalize([(after[1] - before[1]) * one.sign, (before[0] - after[0]) * one.sign, 0]);
        const [x, y] = [spot[0] + way[0] * out, spot[1] + way[1] * out];
        // Around the two eyes the rings would meet at the bridge of the nose.
        if (ring > 0 && number < 2 && x * one.sign < 0.006) return;
        points.push([x, y, front(x, y)]);
        owner.push(ring === 0 ? number : -1);
      });
    }
  }
  // Seen from the middle of her head the neck is small, so the even spread below would leave it nearly bare.
  for (let row = 0; row < 9; row += 1) for (let step = 0; step < 30; step += 1) {
    const turn = (step + row % 2 / 2) / 30 * 2 * Math.PI;
    const y = CHIN - 0.004 - row * 0.0072;
    let [low, high] = [0, 0.06];
    for (let half = 0; half < 30; half += 1) {
      const middle = (low + high) / 2;
      if (head(Math.sin(turn) * middle, y, -0.013 + Math.cos(turn) * middle) < 0) low = middle; else high = middle;
    }
    if (high < 0.05) { points.push([Math.sin(turn) * low, y, -0.013 + Math.cos(turn) * low]); owner.push(-1); }
  }
  const kept = points.length;
  const COUNT = 15000;
  for (let step = 0; step < COUNT; step += 1) {
    const y = 1 - 2 * (step + 0.5) / COUNT;
    const turn = step * 2.399963229728653;
    const flat = Math.sqrt(1 - y * y);
    let place = ray([Math.cos(turn) * flat, y, Math.sin(turn) * flat]);
    if (place[1] < CUT) continue;
    const seen = smoothstep(0.01, 0.06, place[2]) * smoothstep(CHIN + 0.16, CHIN + 0.12, place[1]);
    if (place[2] > 0.03) place = [place[0], place[1], Math.max(place[2], front(place[0], place[1]))];
    const apart = lerp(0.0105, 0.0042, seen);
    if (points.some((other, number) => (other[0] - place[0]) ** 2 + (other[1] - place[1]) ** 2 + (other[2] - place[2]) ** 2 < (number < kept ? 0.0026 : apart) ** 2)) continue;
    if (place[2] > 0.03 && LOOPS.some(one => { const [a, b] = [one.fine[180].spot, one.fine[540].spot]; const middle = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]; const near = nearest(one, place[0], place[1]); return near.far < 0.0026 || Math.hypot(place[0] - middle[0], place[1] - middle[1]) < 0.006 || inside(one, place); })) continue;
    points.push(place);
    owner.push(-1);
  }
  const flat = points.map((place) => { const [x, y, z] = normalize(sub(place, CENTRE)); return [x / (1 + y), z / (1 + y)]; });
  const indices = triangulate(flat).filter(([a, b, c]) => owner[a] < 0 || owner[a] !== owner[b] || owner[a] !== owner[c]).flatMap(([a, b, c]) => [a, c, b]);
  return { points, indices };
}
const inside = ({ points }, [x, y]) => {
  let crossed = false;
  points.forEach(({ spot: [ax, ay] }, step) => {
    const [bx, by] = points[(step + 1) % points.length].spot;
    if (ay > y !== by > y && x < (bx - ax) * (y - ay) / (by - ay) + ax) crossed = !crossed;
  });
  return crossed;
};

/** How every point of the skin follows lids, lips, cheeks and jaw. */
function rigged(points) {
  return points.map(([x, y, z]) => {
    if (z < 0.015) return { x, y, z, still: true };
    const pulls = LOOPS.map((one) => {
      const near = nearest(one, x, y);
      const reach = one.name === 'mouth' ? 0.027 : near.upper ? 0.0185 : 0.015;
      return { one, ...near, share: 1 - smoothstep(0, reach, near.far) };
    }).filter(({ share }) => share > 0);
    const jaw = smoothstep(MOUTH + 0.004, MOUTH - 0.014, y) * smoothstep(0.01, 0.06, z) * smoothstep(CHIN - 0.03, CHIN - 0.005, y);
    const cheek = bell(Math.hypot(Math.abs(x) - 0.043, (y - CHIN - 0.066) * 1.15), 0.0155);
    const lip = pulls.find(({ one }) => one.name === 'mouth');
    return { x, y, z, pulls, jaw, cheek, lip: lip ? 0.0013 * bell(lip.far - 0.0028, 0.0024) + 0.0006 * bell(lip.far, 0.0015) : 0, round: lip ? bell(lip.far, 0.0085) : 0 };
  });
}
function placed({ x, y, z, still, pulls, jaw, cheek, lip, round }, face) {
  if (still) return [x, y, z];
  let [a, b] = [x, y];
  for (const { one, u, upper, share } of pulls) {
    const [from, to] = [one.edge(u, upper), one.edge(u, upper, face[one.name])];
    a += (to[0] - from[0]) * share;
    b += (to[1] - from[1]) * share;
  }
  const mouthShare = pulls.find(({ one }) => one.name === 'mouth')?.share ?? 0;
  const deep = a === x && b === y ? z : z + front(a, b) - front(x, y);
  const drop = face.jaw * jaw * (1 - mouthShare);
  return [a + Math.sign(x) * cheek * face.cheeks * 0.0012, b - drop + cheek * face.cheeks * 0.0032, deep + lip + round * face.mouth.out - drop * 0.25 + cheek * face.cheeks * 0.003];
}

const TONE = colour('#fbd9c1');
const ROSE = colour('#f19a8a');
const LIP = colour('#d9786f');
const LINE = colour('#8f4a45');
/** The colour of her skin at a place. */
export function tone([x, y, z]) {
  const rosy = z < 0.03 ? 0 : 0.5 * bell(Math.hypot(Math.abs(x) - 0.047, (y - CHIN - 0.064) * 1.35), 0.0175) + 0.28 * bell(Math.hypot(x, y - CHIN - 0.066), 0.0085);
  const knuckles = Math.abs(x) > 0.6 ? 0.22 * smoothstep(0.615, 0.66, Math.abs(x)) : 0;
  return mix(TONE, ROSE, rosy + knuckles);
}

/** Rows that go back into her behind an opening. `rows` say how deep, and how far out each lies. */
function lining(number, rows) {
  const { points, sign } = LOOPS[number];
  const count = points.length;
  const indices = [];
  for (let row = 0; row < rows.length - 1; row += 1) for (let step = 0; step < count; step += 1) {
    const [a, b] = [row * count + step, row * count + (step + 1) % count];
    indices.push(...(sign > 0 ? [a, b, b + count, a, b + count, a + count] : [a, b + count, b, a, a + count, b + count]));
  }
  return { indices, place: (face) => {
    const edge = points.map(({ u, upper }) => LOOPS[number].edge(u, upper, face[LOOPS[number].name]));
    return rows.flatMap(({ deep, grow = 0, squeeze = 1 }) => edge.map(([x, y], step) => {
      const { u, upper } = points[step];
      const middle = number === 2 ? [0, MOUTH + face.mouth.y] : [EYES.x * sign, EYES.y];
      const away = [(x - middle[0]) * squeeze + middle[0], (upper ? 1 : -1) * grow + (y - middle[1]) * squeeze + middle[1]];
      const out = number === 2 ? 0.0006 + face.mouth.out : 0;
      return [away[0] + (number === 2 ? 0 : u * grow * 0.4 * sign), away[1], front(x, y) + out - deep];
    }));
  } };
}

/* ---- Hair of the face ---- */

const upright = count => Array.from({ length: count }, (_, step) => 1 - 2 * step / (count - 1));
/** A soft band along a line: `line(along)` gives its middle and its half width in the front view. */
function band(columns, line, lifted, bulge) {
  const rows = upright(6);
  const shape = grid(rows.length, columns, false, (row, step) => [step, row, 0]);
  return { indices: shape.indices, place: (face) => {
    const spots = Array.from({ length: columns }, (_, step) => line(step / (columns - 1), face));
    return rows.toReversed().flatMap(row => spots.map(({ spot: [x, y], way: [dx, dy], half }) => {
      const [a, b] = [x + dx * half * row, y + dy * half * row];
      return [a, b, front(a, b) + lifted + bulge * Math.sqrt(1 - row * row)];
    }));
  } };
}
const mirroredBand = ({ indices, place }) => ({
  indices: indices.map((_, index) => indices[index - index % 3 + [0, 2, 1][index % 3]]),
  place: face => place({ ...face, left: face.right }).map(([x, y, z]) => [-x, y, z]),
});
/** Lashes grow on the edge of the upper lid, and end in a small wing beyond the outer corner. */
const lash = band(34, (step, { left }) => {
  const u = lerp(-0.97, 1, Math.min(1, step / 0.84));
  const beyond = Math.max(0, step - 0.84) / 0.16;
  const [x, y] = lidEdge(u, true, left);
  const half = lerp(0.0011, 0.0034, smoothstep(0, 0.7, step)) * (1 - beyond * 0.9);
  const down = left.close;
  return { spot: [x + beyond * 0.0062, y + half * 0.55 + beyond * lerp(0.0042, -0.0016, down)], way: normalize([-0.25 * beyond, 1, 0]), half };
}, 0.0007, 0.0014);
/** The edge of the lower lid, as thin as a pencil line, on its outer half. */
const lowerLash = band(16, (step, { left }) => {
  const u = lerp(0.1, 1, step);
  const [x, y] = lidEdge(u, false, left);
  return { spot: [x, y - 0.0003], way: [0, 1], half: 0.0006 * smoothstep(0, 0.5, step) + 0.0001 };
}, 0.0006, 0.0004);
const brow = band(22, (step, { brows: { inner, middle, outer, together } }) => {
  const rise = inner * (1 - step) ** 2 + middle * 2 * step * (1 - step) * 1.4 + outer * step ** 2;
  return {
    spot: [0.0175 + 0.0385 * step - together * (1 - step), EYES.y + 0.0305 + 0.0062 * Math.sin(Math.min(1, step * 1.25) * 1.9) - 0.0035 * step * step + rise],
    way: normalize([-0.18 + 0.5 * step, 1, 0]), half: 0.0039 * smoothstep(-0.25, 0.25, step) * (1 - 0.86 * step ** 2.4),
  };
}, 0.0006, 0.0021);

/* ---- Inside her mouth ---- */

const TEETH = colour('#fffaf2');
const TONGUE = colour('#e57f7c');
const INSIDE = colour('#7c2b34');
const THROAT = colour('#3d141c');
const teeth = (() => {
  const shape = grid(6, 19, false, (row, step) => [step, row, 0]);
  return { indices: shape.indices, place: ({ mouth }) => {
    const top = MOUTH + mouth.y - mouth.c * 0.4 + mouth.up;
    const wide = Math.min(0.0165, mouth.w * 0.84);
    return Array.from({ length: 6 }, (_, row) => row / 5).flatMap(row => Array.from({ length: 19 }, (__, step) => {
      const u = lerp(-1, 1, step / 18);
      // The row bends back with her jaw and is rounded at its lower edge.
      const [x, tall] = [u * wide, 0.0095];
      const y = top - mouth.teeth * (1 - 0.35 * u * u) + row * tall + mouth.c * 0.5 * u * u;
      return [x, y, front(0, MOUTH) - 0.0052 - 0.0065 * u * u - 0.0018 * (1 - Math.min(1, row * 2.5)) ** 2 + mouth.out * 0.3];
    }));
  } };
})();
const tongue = (() => {
  const shape = grid(7, 18, true, (row, step) => [step, row, 0]);
  return { indices: shape.indices, place: ({ mouth }) => {
    const open = mouth.lo;
    const low = MOUTH + mouth.y - mouth.c * 0.4 - open;
    return Array.from({ length: 7 }, (_, row) => row / 6).flatMap(row => Array.from({ length: 18 }, (__, step) => {
      const [turn, rise] = [step / 18 * 2 * Math.PI, row * Math.PI / 2];
      return [Math.cos(turn) * Math.cos(rise) * mouth.w * 0.62, low - 0.0012 + Math.sin(rise) * open * 0.42, front(0, MOUTH) - 0.0125 - Math.sin(turn) * Math.cos(rise) * 0.007];
    }));
  } };
})();

/* ---- Everything together ---- */

/** One piece in all faces: where it is at rest, and how far each expression moves it. */
function morphing({ indices, place }, more) {
  const faces = Object.entries(EXPRESSIONS).map(([name, expression]) => [name, place(faceFor(expression))]);
  const positions = place(faceFor());
  const normals = normalsOf(positions, indices);
  return {
    positions: positions.map(enlarged), normals, indices, ...more(positions),
    ...Object.fromEntries(faces.flatMap(([name, moved]) => {
      const turnedTo = normalsOf(moved, indices);
      return [[`move ${name}`, moved.map((spot, index) => sub(enlarged(spot), enlarged(positions[index])))], [`turn ${name}`, turnedTo.map((way, index) => sub(way, normals[index]))]];
    })),
  };
}
const onHead = () => [['head', 1]];

function makeSkin() {
  const { points, indices } = layOut();
  const rig = rigged(points);
  const outer = morphing({ indices, place: face => rig.map(point => placed(point, face)) }, () => ({
    weights: points.map(([, y, z]) => shares(blend([['neck', 1]], [['head', 1]], smoothstep(CHIN - 0.035, CHIN + 0.012, y + (z < 0.02 ? -0.02 : 0))))),
    colors: points.map((place, index) => {
      const base = tone(place);
      const pulls = rig[index].pulls ?? [];
      return pulls.reduce((result, { one, far, upper }) => (one.name === 'mouth'
        ? mix(mix(result, LIP, 0.62 * smoothstep(0.0058, 0.0016, far)), LINE, 0.55 * bell(far, 0.0009))
        : mix(mix(result, ROSE, (upper ? 0.34 : 0.16) * smoothstep(0.011, 0.001, far)), LINE, 0.5 * bell(far, 0.0009))), base);
    }),
  }));
  const rims = [0, 1].map(number => morphing(lining(number, [{ deep: 0 }, { deep: 0.0012, grow: 0.0001 }, { deep: 0.0045, grow: 0.0008 }]), positions => ({
    weights: positions.map(onHead), colors: positions.map(() => mix(TONE, LINE, 0.5)),
  })));
  const ear = dress(skinOf((x, y, z) => {
    const shell = ball(at(0.0975, 0.098, -0.006), [0.0085, 0.0235, 0.0165])(x, y, z);
    return -melt(-shell, ball(at(0.1075, 0.1005, -0.0025), [0.0062, 0.015, 0.0095])(x, y, z), 0.005);
  }, at(0.08, 0.065, -0.035), at(0.12, 0.13, 0.02), 0.0031), { weights: onHead, colors: ([x]) => mix(TONE, ROSE, 0.25 + 12 * clamp(x - 0.095, 0, 0.02)) });
  const ears = joined(ear, mirrored(ear));
  const still = Object.fromEntries(Object.keys(EXPRESSIONS).flatMap(name => [`move ${name}`, `turn ${name}`].map(key => [key, ears.positions.map(() => [0, 0, 0])])));
  return joined(outer, ...rims, { ...ears, positions: ears.positions.map(enlarged), ...still });
}

const makeMouth = () => joined(
  morphing(lining(2, [{ deep: 0 }, { deep: 0.0018, grow: 0.0002 }, { deep: 0.006, grow: 0.0022 }, { deep: 0.014, grow: 0.003 }, { deep: 0.022, grow: 0.001, squeeze: 0.8 }, { deep: 0.027, squeeze: 0.05 }]), positions => ({
    weights: positions.map(onHead), colors: positions.map((_, index) => mix(mix(LIP, INSIDE, smoothstep(0, 1.6, Math.floor(index / 44))), THROAT, smoothstep(1.5, 4, Math.floor(index / 44)))),
  })),
  morphing(tongue, positions => ({ weights: positions.map(onHead), colors: positions.map(() => TONGUE) })));
const makeTeeth = () => morphing(teeth, positions => ({ weights: positions.map(onHead), colors: positions.map(() => TEETH) }));
const makeBrows = () => joined(...[lash, lowerLash, brow].flatMap(one => [one, mirroredBand(one)]).map((one, index) => morphing(one, positions => ({
  weights: positions.map(onHead), colors: positions.map(() => (index < 4 ? colour('#3a2026') : colour('#8d4128'))),
}))));

/* ---- Eyes ---- */

/** How far the white reaches around the eye, in radians from its middle. */
const CAP = 1.3;
function makeEyes() {
  const eye = grid(15, 40, true, (row, step) => {
    const [lean, turn] = [(1 - row) * CAP, step * 2 * Math.PI];
    return add([EYES.x, EYES.y, EYES.z], scale([Math.sin(lean) * Math.cos(turn), Math.sin(lean) * Math.sin(turn), Math.cos(lean)], EYES.radius));
  });
  const { positions, indices } = eye;
  const left = {
    positions: positions.map(enlarged), indices, normals: positions.map(place => normalize(sub(place, [EYES.x, EYES.y, EYES.z]))),
    uvs: positions.map(([x, y]) => [0.5 + (x - EYES.x) / PICTURED, 0.5 - (y - EYES.y) / PICTURED]), weights: positions.map(() => [['leftEye', 1]]),
  };
  // The light falls into both eyes from the same side.
  return joined(left, { ...mirrored(left), uvs: left.uvs.map(([u, v]) => [1 - u, v]) });
}
/** Width of what the picture of an eye shows, in metres. */
const PICTURED = 0.068;
const IRIS = { radius: 0.0183, pupil: 0.0082 };
const [WHITE, SHADE, RING, DARK, MIDDLE, LIGHT] = ['#fdfbf8', '#cfc4cf', '#123f48', '#1b6a72', '#2fa39b', '#9fe6c4'].map(colour);
const paintEye = (u, v) => {
  const [x, y] = [(u - 0.5) * PICTURED, (0.5 - v) * PICTURED];
  const far = Math.hypot(x, y * 0.94);
  const soft = (edge, width = 0.0002) => smoothstep(edge + width, edge - width, far);
  const turn = Math.atan2(y, x);
  const rays = 0.5 + 0.28 * Math.sin(turn * 23) + 0.22 * Math.sin(turn * 41 + 1);
  let tint = mix(mix(DARK, MIDDLE, smoothstep(0.01, -0.002, y)), LIGHT, 0.9 * smoothstep(0.003, -0.0145, y));
  tint = mix(tint, LIGHT, 0.14 * rays * smoothstep(IRIS.pupil, 0.013, far));
  tint = mix(tint, RING, smoothstep(0.0152, 0.018, far) * 0.9);
  tint = mix(tint, RING, 0.55 * smoothstep(0.0107, 0.006, far));
  tint = mix(tint, colour('#0c1a22'), soft(IRIS.pupil, 0.0004));
  const white = mix(WHITE, SHADE, 0.55 * smoothstep(0.004, 0.018, y));
  let result = mix(white, tint, soft(IRIS.radius));
  const spark = (cx, cy, rx, ry, strength) => { result = mix(result, [1, 1, 1], strength * smoothstep(1.12, 0.88, Math.hypot((x - cx) / rx, (y - cy) / ry))); };
  spark(-0.0062, 0.0076, 0.0042, 0.0049, 1);
  spark(0.0062, -0.0068, 0.002, 0.0023, 0.85);
  return result;
};

/** All parts of the head by material. Fields named `move …` and `turn …` are the expressions. */
export const makeHead = () => ({
  Skin: { part: makeSkin() },
  Mouth: { part: makeMouth() },
  Teeth: { part: makeTeeth() },
  Brows: { part: makeBrows() },
  Eyes: { part: makeEyes(), picture: drawPng(512, 512, paintEye) },
});
