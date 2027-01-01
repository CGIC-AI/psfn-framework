/** Her motions: a few poses each, told in words of `pose.mjs`, with breath and weight on top, written as VRM animations. */
import { clamp, dot, scale, sub } from './math.mjs';
import { Pack } from './glb.mjs';
import { BONES, solve, STAND } from './pose.mjs';
import { HUMAN, placeOf, SIDES } from './skeleton.mjs';

/** Keys in a second. */
const RATE = 20;
/** Seconds that each part follows behind the hips. That is what makes one movement of many parts. */
const LAG = { hips: 0, turn: 0, spine: 0.03, chest: 0.05, upperChest: 0.07, neck: 0.1, head: 0.13, Shoulder: 0.05, Elbow: 0.08, Hand: 0.1, Wrist: 0.15, Fingers: 0.19, Foot: 0, Toe: 0 };

/** The same for both hands. */
const pair = parts => Object.fromEntries(SIDES.flatMap(([side]) => Object.entries(parts).map(([name, value]) => [side + name, value])));
const only = (side, parts) => Object.fromEntries(Object.entries(parts).map(([name, value]) => [side + name, value]));

const unit = (turn) => { const size = Math.hypot(...turn); return turn.map(value => value / size); };
/** Goes smoothly through the keys [second, pose] and rests where two poses are the same. A loop comes back to the first. */
function through(keys, length, loop) {
  const full = keys.map(([time, pose]) => { const whole = { ...STAND, ...pose }; return [time, { ...whole, ...solve(whole).wrists }]; });
  const names = Object.keys(full[0][1]).filter(name => !/(?:Point|Palm)$/u.test(name));
  const at = index => (loop ? [full[(index + full.length) % full.length][0] + Math.floor(index / full.length) * length, full[(index + full.length) % full.length][1]]
    : full[clamp(index, 0, full.length - 1)]);
  return (time) => {
    const pose = {};
    for (const name of names) {
      let moment = time - (LAG[name] ?? LAG[name.replace(/^(?:left|right)/u, '')]);
      if (loop && moment < full[0][0]) moment += length;
      let first = full.findLastIndex(([when]) => when <= moment);
      if (first < 0) first = 0;
      const [[, a], [t1, b], [t2, c], [, d]] = [at(first - 1), at(first), at(first + 1), at(first + 2)];
      const share = t2 > t1 ? clamp((moment - t1) / (t2 - t1)) : 0;
      pose[name] = b[name].map((value, axis) => {
        // No slope where the way turns back, so nothing swings past a pose.
        const [before, here, after] = [value - a[name][axis], c[name][axis] - value, d[name][axis] - c[name][axis]];
        const slope = (one, other) => (one * other <= 0 ? 0 : 2 * one * other / (one + other));
        const [m1, m2] = [slope(before, here), slope(here, after)];
        const [s2, s3] = [share * share, share ** 3];
        return value * (2 * s3 - 3 * s2 + 1) + m1 * (s3 - 2 * s2 + share) + c[name][axis] * (3 * s2 - 2 * s3) + m2 * (s3 - s2);
      });
      if (name.endsWith('Wrist')) pose[name] = unit(pose[name]);
    }
    return pose;
  };
}

/** Adds to a pose: numbers that stand for the same thing are summed. */
const plus = (pose, more) => ({ ...pose, ...Object.fromEntries(Object.entries(more).map(([name, value]) => [name, pose[name].map((one, axis) => one + value[axis])])) });
const wave = (time, seconds, late = 0) => Math.sin((time / seconds - late) * 2 * Math.PI);
/** `deep` is 1 for a quiet breath. */
const breath = (pose, time, seconds, deep = 1) => {
  const fill = wave(time, seconds) * deep;
  const after = wave(time, seconds, 0.06) * deep;
  return plus(pose, {
    hips: [0, 0.0011 * fill, 0], chest: [-0.7 * fill, 0, 0], upperChest: [-0.7 * fill, 0, 0], neck: [0.9 * after, 0, 0], leftShoulder: [0.9 * fill, 0], rightShoulder: [0.9 * fill, 0],
    leftHand: [0.0015 * after, 0.002 * after, 0], rightHand: [0.0015 * after, 0.002 * after, 0],
  });
};
/** Her weight on one leg: 1 on her left, -1 on her right. The hips go there and tip, and the trunk stays upright above them. */
const weight = (share, more = 0) => ({
  hips: [0.023 * share, -0.011 - 0.006 * Math.abs(share), 0.002], turn: [0, 3 * share + more, 2.1 * share], spine: [1, -1 * share, -1.7 * share], chest: [-1, -1.5 * share, -1.5 * share],
  upperChest: [-1, -0.5 * share, 0.2 * share], neck: [1.5, 0, 0.6 * share], head: [-0.5, 0, 1 * share],
});
const away = (pose, x, y, z) => pose.map((value, axis) => value + [x, y, z][axis]);

/* ---- Hands ---- */

const HANG = STAND.leftHand;
const FOLDED = {
  leftHand: [-0.098, -0.262, 0.172], leftElbow: [0.9, -0.3, -0.7], leftPoint: [-0.85, -0.45, 0.2], leftPalm: [0.1, -0.35, -1], leftFingers: [16, 24, 27, 29, 31],
  rightHand: [-0.088, -0.25, 0.2], rightElbow: [0.9, -0.3, -0.7], rightPoint: [-0.85, -0.5, 0.05], rightPalm: [0, -0.25, -1], rightFingers: [16, 24, 27, 29, 31],
};
/** Half open in front of her, as hands that are about to say something. */
const TELLING = { Hand: [0.045, -0.235, 0.215], Elbow: [0.8, -0.6, -0.6], Point: [-0.1, 0.28, 1], Palm: [-0.55, 0.75, -0.1], Fingers: [14, 15, 19, 23, 27] };

export const LIBRARY = [
  {
    id: 'breathing', kind: 'idle', loop: true, seconds: 8, keys: [
      [0, { ...weight(0.75), leftHand: away(HANG, -0.004, 0, 0.004) }], [2.9, { ...weight(0.7, 0.6), head: [0, 2, 1.6], rightHand: away(HANG, 0, 0, 0.012) }],
      [4.3, { ...weight(-0.65), rightHand: away(HANG, -0.002, 0.002, 0.006) }], [6.8, { ...weight(-0.7, -0.5), head: [0.4, -2, -1.4], leftHand: away(HANG, 0, 0, 0.012) }],
    ], live: (pose, time) => breath(pose, time, 4),
  },
  {
    id: 'hands-folded', kind: 'idle', loop: true, seconds: 9, keys: [
      [0, { ...weight(-0.8), ...FOLDED }], [3, { ...weight(-0.6, 1), ...FOLDED, head: [-1, 3, -2.4], leftShoulder: [0.6, 0] }],
      [4.6, { ...weight(0.6, 1), ...FOLDED }], [7.4, { ...weight(0.75), ...FOLDED, head: [1, -1.5, 2.4] }],
    ], live: (pose, time) => breath(pose, time, 4.5),
  },
  {
    id: 'rise-on-toes', kind: 'idle', loop: false, seconds: 3.4, keys: [
      [0, {}], [0.45, { hips: [0, -0.014, 0], chest: [1, 0, 0] }],
      [1.05, { hips: [0, 0.024, 0.02], leftToe: [7, 22], rightToe: [-7, 22], chest: [-3, 0, 0], head: [-3, 0, 2], ...pair({ Hand: [0.14, -0.355, 0.012], Point: [0.5, -1, 0.15], Shoulder: [3, 0] }) }],
      [1.7, { hips: [0, 0.022, 0.02], leftToe: [7, 20], rightToe: [-7, 20], chest: [-2.5, 0, 0], head: [-3, 0, 4], ...pair({ Hand: [0.14, -0.355, 0.012], Point: [0.5, -1, 0.15], Shoulder: [3, 0] }) }],
      [2.2, { hips: [0, -0.013, 0] }], [2.8, {}], [3.4, {}],
    ], live: (pose, time) => breath(pose, time, 3.4, 0.6),
  },
  {
    id: 'listening', kind: 'listening', loop: true, seconds: 8, keys: [
      [0, { ...weight(0.6), ...FOLDED, spine: [3, -0.6, -1], neck: [3, 0, 0.5], head: [-2.5, 1, 5] }], [2.2, { ...weight(0.65), ...FOLDED, spine: [3.6, -0.6, -1], neck: [4, 0, 1], head: [1, 1, 6] }],
      [2.9, { ...weight(0.65), ...FOLDED, spine: [3.6, -0.6, -1], neck: [3, 0, 1], head: [-2.5, 1, 5.5] }], [4.4, { ...weight(-0.4), ...FOLDED, spine: [3, 0, 0], neck: [3, 0, 0], head: [-2, -2, -3] }],
      [6.4, { ...weight(-0.5), ...FOLDED, spine: [3.5, 0, 0.6], neck: [3.6, 0, 0], head: [-1, -2, -4] }],
    ], live: (pose, time) => breath(pose, time, 4),
  },
  {
    id: 'thinking', kind: 'thinking', loop: true, seconds: 8, keys: (() => {
      const pose = {
        rightHand: [-0.068, 0.012, 0.187], rightElbow: [0.35, -1, 0.1], rightPoint: [-0.62, 0.95, -0.28], rightPalm: [-0.45, -0.2, -1], rightFingers: [22, 26, 62, 70, 74], rightShoulder: [2, 4],
        leftHand: [-0.158, -0.178, 0.155], leftElbow: [1, -0.5, -0.1], leftPoint: [-1, 0.12, 0.22], leftPalm: [0.15, 0.3, -1], leftFingers: [16, 18, 22, 25, 28], leftShoulder: [0, 5],
      };
      return [
        [0, { ...weight(-0.8), ...pose, head: [-2, -4, -4], neck: [1, -2, 0] }], [2.4, { ...weight(-0.9), ...pose, head: [-4, -6, -5], neck: [0, -3, 0] }],
        [4.2, { ...weight(-0.7), ...pose, head: [3, 2, -3], neck: [2, 1, 0], rightFingers: [22, 20, 62, 70, 74] }], [6.4, { ...weight(-0.8), ...pose, head: [2, 1, -5], neck: [2, 0, 0] }],
      ];
    })(), live: (pose, time) => breath(pose, time, 4),
  },
  {
    id: 'talking', kind: 'talking', loop: true, seconds: 9.6, keys: (() => {
      const low = pair(TELLING);
      const open = pair({ ...TELLING, Hand: [0.095, -0.225, 0.215], Point: [0.35, 0.3, 1], Palm: [-0.3, 0.95, -0.1] });
      return [
        [0, { ...weight(0.5), ...low }], [0.8, { ...weight(0.55), ...open, head: [-1.5, 2, 2], chest: [-2.5, 0, 0] }], [1.5, { ...weight(0.5), ...low, head: [2, 1, 1] }],
        [2.5, { ...weight(0.2), ...low, ...only('right', { Hand: [0.1, -0.15, 0.235], Point: [0.25, 0.6, 1], Palm: [-0.7, 0.35, 0.2] }), head: [-1, -4, -2], turn: [0, -3, 0] }],
        [3.1, { ...weight(0), ...low, ...only('right', { Hand: [0.06, -0.215, 0.235], Point: [0, 0.1, 1], Palm: [-0.5, 0.7, 0] }), head: [2.5, -3, -1], turn: [0, -2, 0] }],
        [4.2, { ...weight(-0.5), ...low, leftHand: [0.01, -0.27, 0.2] }],
        [5.2, { ...weight(-0.6), ...low, ...only('left', { Hand: [0.11, -0.14, 0.23], Point: [0.3, 0.65, 1], Palm: [-0.65, 0.4, 0.2] }), head: [-1, 5, 3], turn: [0, 3, 0] }],
        [5.9, { ...weight(-0.5), ...low, ...only('left', { Hand: [0.05, -0.215, 0.235], Point: [0, 0.1, 1], Palm: [-0.5, 0.7, 0] }), head: [2.5, 3, 1], turn: [0, 2, 0] }],
        [7, { ...weight(-0.1), ...pair({ ...TELLING, Hand: [0.0, -0.19, 0.235], Point: [-0.45, 0.45, 1], Palm: [-0.95, 0.1, -0.25] }), head: [1, 0, -2], chest: [0, 0, 0] }],
        [8, { ...weight(0.3), ...open, head: [-2, 0, 0], chest: [-2.5, 0, 0], ...pair({ Shoulder: [3, 0] }) }], [8.8, { ...weight(0.45), ...low, head: [1, 0, 1] }],
      ];
    })(), live: (pose, time) => plus(breath(pose, time, 3.2), { leftHand: [0, 0.004 * wave(time, 1.2), 0], rightHand: [0, 0.004 * wave(time, 1.2, 0.3), 0] }),
  },
  {
    id: 'wave', kind: 'gesture', gesture: 'wave', loop: false, seconds: 3.6, keys: (() => {
      const high = swing => ({
        ...weight(0.7), rightHand: [0.16 + 0.022 * swing, 0.155, 0.13], rightElbow: [1, -0.9, -0.25], rightPoint: [0.1 + 0.42 * swing, 1, 0.05], rightPalm: [0, 0.05, 1], rightFingers: [6, 5, 7, 9, 12], rightShoulder: [6, 3],
        leftHand: away(HANG, 0, 0, 0.01), head: [-2, -2, -5], chest: [-2, 0, -2.5],
      });
      const half = { ...high(0), rightHand: [0.2, -0.13, 0.215], rightElbow: [0.7, -0.9, -0.5], rightPoint: [0.25, 0.5, 0.9], rightPalm: [-0.5, -0.5, 0.5] };
      return [[0, {}], [0.22, { ...weight(0.3), rightHand: away(HANG, 0.01, 0, -0.02) }], [0.52, half], [0.9, high(0.9)], [1.16, high(-0.9)], [1.41, high(1)], [1.69, high(-0.9)], [1.97, high(0.8)], [2.2, high(0)], [2.58, half], [3.1, {}], [3.5, {}]];
    })(), live: pose => pose,
  },
  {
    id: 'shrug', kind: 'gesture', gesture: 'shrug', loop: false, seconds: 2.7, keys: (() => {
      const up = { ...pair({ Shoulder: [13, 2], Hand: [0.15, -0.165, 0.185], Elbow: [0.35, -1, -0.6], Point: [0.85, 0.15, 0.75], Palm: [0.1, 1, 0.1], Fingers: [4, 8, 11, 14, 17] }), chest: [-2, 0, 0], head: [-1, 2, 8], neck: [3, 0, 2], hips: [0, -0.012, 0] };
      return [[0, {}], [0.2, { hips: [0, -0.016, 0], ...pair({ Shoulder: [-3, 0] }) }], [0.75, up], [1.45, { ...up, head: [0, 3, 9.5] }], [2.15, pair({ Shoulder: [-2, 0] })], [2.7, {}]];
    })(), live: pose => pose,
  },
  {
    id: 'celebrate', kind: 'gesture', gesture: 'celebrate', loop: false, seconds: 3.7, keys: (() => {
      const crouch = { hips: [0, -0.045, -0.012], turn: [5, 0, 0], spine: [5, 0, 0], head: [-4, 0, 0], ...pair({ Hand: [0.05, -0.2, 0.18], Elbow: [0.7, -0.7, -0.7], Point: [-0.1, 0.9, 0.5], Palm: [-0.9, 0, -0.3], Fingers: [34, 62, 66, 68, 70] }) };
      // Arms go down in a wide arc and not past the shoulders.
      const out = pair({ Shoulder: [4, 0], Hand: [0.315, -0.07, 0.11], Elbow: [0.3, -0.6, -1], Point: [1, 0.05, 0.3], Palm: [0, -1, 0.3], Fingers: [14, 16, 20, 24, 27] });
      const high = (bounce, lean) => ({
        hips: [0, 0.028 * bounce - 0.016, 0.012 * bounce], leftToe: [7, 26 * bounce], rightToe: [-7, 26 * bounce], spine: [-2, 0, lean], chest: [-5, 0, lean], head: [-6, 0, lean * 1.5],
        ...pair({ Shoulder: [14, 0], Hand: [0.13, 0.3 + 0.02 * bounce, 0.07], Elbow: [1, 0.1, 0.25], Point: [0.2, 1, 0], Palm: [-0.3, 0, 1], Fingers: [30, 62, 66, 68, 70] }),
      });
      return [[0, {}], [0.38, crouch], [0.78, high(1, 0)], [1.08, high(0, 2)], [1.38, high(1, 3)], [1.68, high(0, -2)], [1.98, high(0.9, -3)], [2.25, high(0, 0)], [2.65, { ...high(0, 0), ...out }], [3.15, { hips: [0, -0.016, 0] }], [3.5, {}]];
    })(), live: pose => pose,
  },
  {
    id: 'offer', kind: 'gesture', gesture: 'offer', loop: false, seconds: 3.5, keys: (() => {
      const near = { ...pair({ Hand: [-0.045, -0.2, 0.165], Elbow: [0.8, -0.8, -0.5], Point: [-0.3, 0.25, 1], Palm: [-0.2, 1, -0.1], Fingers: [12, 16, 18, 20, 23] }), head: [4, 0, 0] };
      const held = { hips: [0, -0.016, 0.012], turn: [3, 0, 0], spine: [4, 0, 0], head: [-5, 0, 4], ...pair({ Shoulder: [0, 7], Hand: [-0.04, -0.13, 0.315], Elbow: [0.6, -1, -0.3], Point: [-0.14, 0.1, 1], Palm: [-0.15, 1, 0], Fingers: [8, 10, 12, 14, 17] }) };
      return [[0, {}], [0.6, near], [1.15, held], [2.3, { ...held, head: [-4, 0, 6], ...pair({ Shoulder: [0, 7], Hand: [-0.04, -0.122, 0.318] }) }], [3.05, {}], [3.5, {}]];
    })(), live: pose => pose,
  },
  {
    id: 'thanks', kind: 'gesture', gesture: 'thanks', loop: false, seconds: 3.8, keys: (() => {
      const heart = {
        rightHand: [-0.088, -0.068, 0.128], rightElbow: [0.9, -0.8, -0.1], rightPoint: [-1, 0.28, 0.12], rightPalm: [0.1, 0.05, -1], rightFingers: [10, 9, 11, 13, 16],
        leftHand: [-0.078, -0.098, 0.145], leftElbow: [0.9, -0.8, -0.1], leftPoint: [-1, 0.26, 0.05], leftPalm: [0.1, 0.05, -1], leftFingers: [10, 9, 11, 13, 16],
      };
      const bow = { ...heart, hips: [0, -0.016, -0.022], turn: [11, 0, 0], spine: [7, 0, 0], chest: [4, 0, 0], neck: [7, 0, 0], head: [6, 0, 0] };
      return [[0, {}], [0.7, { ...heart, chest: [-2, 0, 0], head: [-2, 0, 0] }], [1.3, bow], [1.9, bow], [2.5, { ...heart, head: [-2, 0, 5] }], [3.35, {}], [3.8, {}]];
    })(), live: pose => pose,
  },
  {
    id: 'quiet-joy', kind: 'mood', expression: 'joy', loop: false, seconds: 4.2, keys: (() => {
      const clasped = lean => ({
        rightHand: [-0.094, -0.085, 0.172], rightElbow: [0.75, -1, -0.1], rightPoint: [-0.55, 0.9, 0.05], rightPalm: [-0.6, -0.3, -0.5], rightFingers: [18, 34, 38, 40, 42],
        leftHand: [-0.096, -0.09, 0.176], leftElbow: [0.75, -1, -0.1], leftPoint: [-0.55, 0.9, 0.05], leftPalm: [-0.6, -0.3, -0.5], leftFingers: [18, 34, 38, 40, 42],
        leftShoulder: [7, 4], rightShoulder: [7, 4], chest: [-2, 0, lean], spine: [0, 0, lean * 0.6], head: [-3, 0, lean * 2.2],
      });
      const sway = (side, up) => ({ ...weight(side * 0.5), ...clasped(side * 2.4), hips: [0.016 * side, 0.02 * up - 0.014, 0.006 * up], leftToe: [7, 15 * up], rightToe: [-7, 15 * up] });
      return [[0, {}], [0.3, { hips: [0, -0.018, 0] }], [0.9, sway(1, 1)], [1.35, sway(0.4, 0)], [1.85, sway(-1, 1)], [2.3, sway(-0.4, 0)], [2.8, sway(0.8, 0.8)], [3.2, sway(0.3, 0)], [3.85, {}], [4.2, {}]];
    })(), live: pose => pose,
  },
  {
    id: 'downcast', kind: 'mood', expression: 'sadness', loop: false, seconds: 5.4, keys: (() => {
      const low = {
        ...weight(0.8), spine: [5, -1, -1], chest: [5, 0, -1], upperChest: [4, 0, 0], neck: [9, 0, 1], head: [9, 5, 3], leftShoulder: [-4, 7], rightShoulder: [-4, 7],
        rightHand: [-0.135, -0.165, 0.118], rightElbow: [1, -0.7, -0.2], rightPoint: [-1, 0.1, 0.1], rightPalm: [0.1, 0.1, -1], rightFingers: [16, 24, 27, 29, 31],
        leftHand: [0.085, -0.37, 0.045], leftPoint: [0.02, -1, 0.25], leftFingers: [16, 22, 26, 29, 31],
      };
      return [[0, {}], [1.3, low], [2.4, { ...low, head: [11, 7, 4], chest: [6.5, 0, -1] }], [3.6, { ...low, head: [9, 3, 3] }], [4.9, {}], [5.4, {}]];
    })(), live: (pose, time) => breath(pose, time, 2.7, 1.3),
  },
];

/** The pose of a motion at a time. */
export function posesOf({ keys, seconds, loop, live }) {
  const play = through(keys, seconds, loop);
  return time => solve(live(play(loop ? time % seconds : time), time));
}

function write(motion) {
  const { seconds } = motion;
  const steps = Math.round(seconds * RATE);
  const pose = posesOf(motion);
  const poses = Array.from({ length: steps + 1 }, (_, at) => pose(at / steps * seconds));
  const pack = new Pack();
  const all = pack.floats(poses.map((_, at) => at / steps * seconds), 'SCALAR', true);
  // A part that keeps still needs no more than its first and its last key.
  const ends = pack.floats([0, seconds], 'SCALAR', true);
  const number = new Map(BONES.map((name, at) => [name, at]));
  const samplers = [{ input: all, output: pack.floats(poses.flatMap(({ hips }) => hips), 'VEC3') }];
  const channels = [{ sampler: 0, target: { node: number.get('hips'), path: 'translation' } }];
  for (const name of BONES) {
    const turns = [];
    for (const { turns: turned } of poses) {
      const turn = turned.get(name);
      const before = turns.at(-1);
      turns.push(before && dot(before, turn) + before[3] * turn[3] < 0 ? [...scale(turn, -1), -turn[3]] : turn);
    }
    const still = turns.every(turn => turn.every((value, axis) => Math.abs(value - turns[0][axis]) < 2e-5));
    samplers.push({ input: still ? ends : all, output: pack.turns((still ? [turns[0], turns[0]] : turns).flat()) });
    channels.push({ sampler: samplers.length - 1, target: { node: number.get(name), path: 'rotation' } });
  }
  const bones = HUMAN.filter(([name]) => number.has(name));
  return pack.file({
    scenes: [{ nodes: [0] }],
    nodes: bones.map(([name, parent, place]) => {
      const children = bones.flatMap(([child, above]) => (above === name ? [number.get(child)] : []));
      return { name, translation: sub(place, parent ? placeOf(parent) : [0, 0, 0]), ...(children.length > 0 && { children }) };
    }),
    animations: [{ name: motion.id, samplers, channels }],
    extensionsUsed: ['VRMC_vrm_animation'],
    extensions: { VRMC_vrm_animation: { specVersion: '1.0', humanoid: { humanBones: Object.fromEntries(BONES.map(name => [name, { node: number.get(name) }])) } } },
  });
}

/** All motions as the manifest lists them, each with its file as `data`. */
export const makeMotions = () => LIBRARY.map((motion) => {
  const { id, kind, gesture, expression, loop } = motion;
  return { id, kind, ...(gesture && { gesture }), ...(expression && { expression }), loop, file: `motions/${id}.vrma`, data: write(motion) };
});
