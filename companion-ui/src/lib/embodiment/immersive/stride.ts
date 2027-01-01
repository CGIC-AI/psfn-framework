import { Vector3, type Ray } from 'three';

/** A throw this fast reaches the far end of a room with the arm a little raised. */
const SPEED = 5.5;
const FALL = 9.81;
const STEP = 1 / 30;
const LONGEST = 1.5;

/** The arc on which somebody throws themselves to another spot, down to the floor. `lands` is null when it never gets there. */
export function arc({ origin, direction }: Ray, floor: number): { readonly points: readonly Vector3[]; readonly lands: Vector3 | null } {
  const points = [origin.clone()];
  for (let time = STEP; time <= LONGEST; time += STEP) {
    const next = origin.clone().addScaledVector(direction, SPEED * time);
    next.y -= FALL * time * time / 2;
    const last = points.at(-1)!;
    if (next.y <= floor && last.y > floor) {
      const lands = last.clone().lerp(next, (last.y - floor) / (last.y - next.y));
      return { points: [...points, lands], lands };
    }
    points.push(next);
  }
  return { points, lands: null };
}
