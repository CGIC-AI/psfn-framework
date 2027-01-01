/**
 * Turns what a pose means (where the hips are, where a hand is and which way it points) into the rotations of her bones.
 * Hands and feet are goals: arms and legs are solved for them, so feet stay where they stand whatever the hips do.
 */
import { across, add, aroundAxis, cross, dot, fromAxes, inverse, length, multiply, normalize, rotate, scale, sub, turned } from './math.mjs';
import { FINGERS, HUMAN, PLACES, placeOf, SIDES } from './skeleton.mjs';

const parents = new Map(HUMAN.map(([name, parent]) => [name, parent]));

/**
 * Standing. Trunk and head turn in degrees: down, to her left, towards her right shoulder. For hands and elbows a place
 * or a way is [away from her, up, to the front], seen from the shoulder in the frame of her chest, in metres.
 */
export const STAND = {
  hips: [0, -0.011, 0], turn: [0, 0, 0], spine: [1, 0, 0], chest: [-1, 0, 0], upperChest: [-1, 0, 0], neck: [1.5, 0, 0], head: [-0.5, 0, 0],
  ...Object.fromEntries(SIDES.flatMap(([side]) => [
    [`${side}Shoulder`, [0, 0]], [`${side}Hand`, [0.134, -0.36, 0.024]], [`${side}Elbow`, [0.55, 0, -1]], [`${side}Point`, [0.1, -1, 0.16]], [`${side}Palm`, [-1, -0.05, -0.25]],
    [`${side}Fingers`, [14, 16, 20, 24, 27]], [`${side}Foot`, [0, 0, 0]], [`${side}Toe`, [side === 'left' ? 7 : -7, 0]],
  ])),
};

/** Two joints that reach for a place. Returns the ways of both bones; `hint` is where the middle joint goes. */
function reach(from, to, first, second, hint) {
  const way = sub(to, from);
  const far = Math.min(length(way), (first + second) * 0.9995);
  const straight = normalize(way);
  const aside = normalize(sub(hint, scale(straight, dot(hint, straight))));
  const along = (first * first - second * second + far * far) / (2 * far);
  const out = Math.sqrt(Math.max(0, first * first - along * along));
  const upper = normalize(add(scale(straight, along), scale(aside, out)));
  return { upper, lower: normalize(sub(scale(straight, far), scale(upper, first))), hinge: normalize(cross(aside, straight)) };
}

/** The hand that points one way while its palm looks another. */
function handed(point, palm, sign) {
  const pointing = scale(normalize(point), sign);
  const back = scale(normalize(palm), -1);
  const above = normalize(sub(back, scale(pointing, dot(back, pointing))));
  return fromAxes(pointing, above, cross(pointing, above));
}
/** A leg that runs along `way` and whose knee bends around `hinge`. */
function legged(way, hinge) {
  const y = scale(way, -1);
  const x = normalize(sub(hinge, scale(y, dot(hinge, y))));
  return fromAxes(x, y, cross(x, y));
}
/** Of the two ways to write a rotation the one below half a turn, so that wrists can be blended. */
const wristOf = turn => (turn[3] < 0 ? turn.map(value => -value) : turn);

/**
 * Rotations of all bones and the place of the hips. `wrists` are the hands as their forearms see them. A pose between two
 * others brings its own, blended from theirs: between pointing down and pointing up a hand would otherwise flip over.
 */
export function solve(pose) {
  const world = new Map();
  const local = new Map();
  const spots = new Map();
  const wrists = {};
  const set = (name, turn) => {
    const parent = parents.get(name);
    local.set(name, turn);
    world.set(name, parent ? multiply(world.get(parent), turn) : turn);
    spots.set(name, parent ? add(spots.get(parent), rotate(world.get(parent), sub(placeOf(name), placeOf(parent)))) : add(placeOf('hips'), pose.hips));
  };
  const face = (name, turn) => set(name, multiply(inverse(world.get(parents.get(name))), turn));
  set('hips', turned(...pose.turn));
  for (const name of ['spine', 'chest', 'upperChest', 'neck', 'head']) set(name, turned(...pose[name]));

  for (const [side, sign] of SIDES) {
    const chest = world.get('upperChest');
    const seen = way => rotate(chest, across(way, sign));
    const [up, forward] = pose[`${side}Shoulder`];
    set(`${side}Shoulder`, turned(0, -forward * sign, up * sign));
    // The goal hangs on the chest and not on the shoulder, which may be drawn up under it.
    const rest = add(spots.get('upperChest'), rotate(chest, sub(placeOf(`${side}UpperArm`), placeOf('upperChest'))));
    const shoulder = add(spots.get(`${side}Shoulder`), rotate(world.get(`${side}Shoulder`), sub(placeOf(`${side}UpperArm`), placeOf(`${side}Shoulder`))));
    const size = (a, b) => length(sub(placeOf(side + a), placeOf(side + b)));
    const { upper, lower, hinge } = reach(shoulder, add(rest, seen(pose[`${side}Hand`])), size('UpperArm', 'LowerArm'), size('LowerArm', 'Hand'), seen(pose[`${side}Elbow`]));
    // At rest the arm runs along x, and the elbow bends around y.
    const armed = (way) => { const [x, y] = [scale(way, sign), scale(hinge, -sign)]; return fromAxes(x, y, cross(x, y)); };
    face(`${side}UpperArm`, armed(upper));
    const forearm = armed(lower);
    const bent = pose[`${side}Wrist`] ?? wristOf(multiply(inverse(forearm), handed(seen(pose[`${side}Point`]), seen(pose[`${side}Palm`]), sign)));
    wrists[`${side}Wrist`] = bent;
    // Two bones in the forearm share the turn of the hand, and the sleeve shows it.
    face(`${side}LowerArm`, multiply(forearm, aroundAxis([1, 0, 0], 2 * Math.atan2(bent[0], bent[3]) * 0.55)));
    face(`${side}Hand`, multiply(forearm, bent));
    FINGERS.forEach(({ name, joints }, at) => {
      const bend = pose[`${side}Fingers`][at];
      joints.forEach((joint, depth) => {
        set(`${side}${name}${joint}`, name === 'Thumb'
          ? turned(bend * 0.25, bend * sign * [0.5, 0.8, 1][depth], 0) : turned(0, 0, -bend * sign * [0.9, 1.1, 0.7][depth]));
      });
    });
  }

  for (const [side, sign] of SIDES) {
    const [yaw, lift] = pose[`${side}Toe`];
    const foot = multiply(aroundAxis([0, 1, 0], yaw * Math.PI / 180), aroundAxis([1, 0, 0], lift * Math.PI / 180));
    // The heel rises around the ball of the foot, which stays on the ground.
    const ball = add(placeOf(`${side}Toes`), pose[`${side}Foot`]);
    const arm = rotate(foot, sub(placeOf(`${side}Foot`), placeOf(`${side}Toes`)));
    const hip = add(spots.get('hips'), rotate(world.get('hips'), sub(placeOf(`${side}UpperLeg`), placeOf('hips'))));
    const size = (a, b) => length(sub(placeOf(side + a), placeOf(side + b)));
    const { upper, lower, hinge } = reach(hip, add(ball, arm), size('UpperLeg', 'LowerLeg'), size('LowerLeg', 'Foot'), rotate(aroundAxis([0, 1, 0], yaw * 0.8 * Math.PI / 180), [0.02 * sign, 0, 1]));
    // At rest neither bone hangs quite straight down.
    const turnedTo = (way, a, b) => multiply(legged(way, hinge), inverse(legged(normalize(sub(placeOf(side + b), placeOf(side + a))), [1, 0, 0])));
    face(`${side}UpperLeg`, turnedTo(upper, 'UpperLeg', 'LowerLeg'));
    face(`${side}LowerLeg`, turnedTo(lower, 'LowerLeg', 'Foot'));
    face(`${side}Foot`, foot);
    face(`${side}Toes`, aroundAxis([0, 1, 0], yaw * Math.PI / 180));
  }
  return { turns: local, hips: spots.get('hips'), spots, wrists };
}
export const BONES = [...PLACES.keys()].filter(name => !/Eye$|^jaw$/u.test(name));
