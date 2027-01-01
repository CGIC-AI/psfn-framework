import { asObject } from '../json.js';
import type { ClothSettings } from './solver.js';

/**
 * What a model says about its own physics, in the glTF extras `psfnPhysics`. Which cloth is loose, and where it
 * begins, is a matter of the garment, so it travels with the file and never stands in this code.
 */
export interface PhysicsPlan {
  readonly breeze: readonly [number, number, number];
  readonly garments: readonly GarmentPlan[];
  /** Nodes whose springs the cloth replaces. */
  readonly springs: readonly number[];
  /** Metres added to the limbs that were measured, by humanoid bone. */
  readonly limbs: Readonly<Record<string, number>>;
}

export interface GarmentPlan {
  /** Name of the material it is drawn with. */
  readonly material: string;
  /** Metres it may sink where no skin lies below it. */
  readonly sink: number;
  /** Where it is loose. Areas add up; the loosest holds. */
  readonly loose: readonly LooseArea[];
  readonly settings: ClothSettings;
}

/** Cloth gets loose from `from` to `to`, in metres from a humanoid bone along `along`, as she stands at rest. */
interface LooseArea {
  readonly bone: string;
  readonly along: readonly [number, number, number];
  readonly from: number;
  readonly to: number;
  /** The loosest it gets, as a share of `reach`. */
  readonly most: number;
  /** Only skin of this bone and what hangs from it, or all of the garment. */
  readonly only: boolean;
}

const CLOTH: ClothSettings = {
  reach: 0.25, stretch: 0, fold: 2e-6, damping: 1.2, drag: 1.6, friction: 0.35, thickness: 0.006, stitch: 0.012, gravity: 9.81,
};
const DOWN = [0, -1, 0] as const;

const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const number = (value: unknown, otherwise: number): number => (isNumber(value) ? value : otherwise);
const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);
const three = (value: unknown, otherwise: readonly [number, number, number]): readonly [number, number, number] =>
  (Array.isArray(value) && value.length === 3 && value.every(isNumber) ? value as [number, number, number] : otherwise);

/** Null when the file says nothing, or speaks a later language: then she is dressed as her bones move her. */
export function parsePhysicsPlan(extras: unknown): PhysicsPlan | null {
  const plan = asObject(asObject(extras)?.psfnPhysics);
  if (plan?.schema !== 'psfn.physics/1') return null;
  return {
    breeze: three(plan.breeze, [0, 0, 0]),
    garments: list(plan.garments).flatMap((entry): GarmentPlan[] => {
      const garment = asObject(entry);
      if (typeof garment?.material !== 'string') return [];
      const given = asObject(garment.settings) ?? {};
      const settings = Object.fromEntries(Object.entries(CLOTH).map(([name, usual]) => [name, Math.max(0, number(given[name], usual))])) as ClothSettings;
      const loose = list(garment.loose).flatMap((area): LooseArea[] => {
        const { bone, along, from, to, most, only } = asObject(area) ?? {};
        return typeof bone === 'string' && isNumber(from) && isNumber(to) && from !== to
          ? [{ bone, from, to, along: three(along, DOWN), most: Math.min(1, Math.max(0, number(most, 1))), only: only === true }] : [];
      });
      return loose.length > 0 ? [{ material: garment.material, sink: Math.max(0, number(garment.sink, 0.015)), loose, settings }] : [];
    }),
    springs: list(plan.springs).filter((node): node is number => Number.isInteger(node)),
    limbs: Object.fromEntries(Object.entries(asObject(plan.limbs) ?? {}).filter((entry): entry is [string, number] => isNumber(entry[1]))),
  };
}
