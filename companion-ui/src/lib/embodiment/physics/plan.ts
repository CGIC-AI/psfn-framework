import type { Object3D } from 'three';
import { asObject } from '../json.js';
import type { ClothSettings, DrapeSettings, TissueSettings } from './solver.js';

/** A node of the file by its number, or the node itself. */
export type NodeRef = number | Object3D;

/**
 * What a model says about its own physics, in the glTF extras `psfnPhysics`. Which cloth is loose, and where it
 * begins, is a matter of the garment, so it travels with the file and never stands in this code.
 */
export interface PhysicsPlan {
  readonly breeze: readonly [number, number, number];
  readonly garments: readonly GarmentPlan[];
  readonly hair: readonly HairPlan[];
  readonly tissue: TissuePlan | null;
  /** Nodes whose springs the cloth replaces. */
  readonly springs: readonly NodeRef[];
  /** Metres added to the limbs that were measured, by humanoid bone. */
  readonly limbs: Readonly<Record<string, number>>;
}

/** Hair that swings on springs of its own and shall not sink into her. */
export interface HairPlan {
  readonly material: string;
  /** Where it gives way to her body, as with loose cloth; at the roots it must not. */
  readonly free: readonly LooseArea[];
  /** Metres from the middle of a lock to its side; its springs keep that far from her. */
  readonly thick: number;
  readonly settings: DrapeSettings;
}

/** Parts of her body that are soft: whatever hangs on these nodes, skin and clothes alike. */
export interface TissuePlan {
  readonly nodes: readonly NodeRef[];
  /** How much of its weight on those nodes makes a vertex as soft as it gets. */
  readonly full: number;
  readonly settings: TissueSettings;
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

/** Cloth is as loose as it hangs on these nodes. */
export interface HangingArea {
  readonly nodes: readonly NodeRef[];
  readonly most: number;
}

/** Cloth gets loose from `from` to `to`, in metres from a humanoid bone along `along`, as she stands at rest. */
export interface PlacedArea {
  readonly bone: string;
  readonly along: readonly [number, number, number];
  readonly from: number;
  readonly to: number;
  /** The loosest it gets, as a share of `reach`. */
  readonly most: number;
  /** Only skin of this bone and what hangs from it, or all of the garment. */
  readonly only: boolean;
}

export type LooseArea = PlacedArea | HangingArea;

export const CLOTH: ClothSettings = {
  reach: 0.25, stretch: 0, fold: 2e-6, damping: 1.2, drag: 1.6, friction: 0.35, thickness: 0.006, stitch: 0.012, gravity: 9.81,
};
/** A lattice much finer than this costs more than it shows. */
const FINEST = 0.01;
export const TISSUE: TissueSettings = { cell: 0.03, reach: 0.02, pace: 3.5, fade: 0.28, stretch: 1e-6, press: 0.038 };
export const HAIR: DrapeSettings = { gap: 0.003, layer: 0.022 };
const DOWN = [0, -1, 0] as const;

const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const number = (value: unknown, otherwise: number): number => (isNumber(value) ? value : otherwise);
const settingsFrom = <Settings extends Readonly<Record<string, number>>>(given: unknown, usual: Settings): Settings =>
  Object.fromEntries(Object.entries(usual).map(([name, value]) => [name, Math.max(0, number(asObject(given)?.[name], value))])) as Settings;
const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);
const three = (value: unknown, otherwise: readonly [number, number, number]): readonly [number, number, number] =>
  (Array.isArray(value) && value.length === 3 && value.every(isNumber) ? value as [number, number, number] : otherwise);

const nodes = (value: unknown): readonly number[] => list(value).filter((node): node is number => Number.isInteger(node));

const areas = (value: unknown): readonly LooseArea[] => list(value).flatMap((area): LooseArea[] => {
  const { bone, along, from, to, most, only, nodes: carriers } = asObject(area) ?? {};
  const loosest = Math.min(1, Math.max(0, number(most, 1)));
  if (carriers !== undefined) return [{ nodes: nodes(carriers), most: loosest }];
  return typeof bone === 'string' && isNumber(from) && isNumber(to) && from !== to
    ? [{ bone, from, to, along: three(along, DOWN), most: loosest, only: only === true }] : [];
});

function tissueFrom(tissue: Readonly<Record<string, unknown>> | null | undefined): TissuePlan | null {
  const soft = nodes(tissue?.nodes);
  if (!tissue || soft.length === 0) return null;
  const settings = settingsFrom(tissue.settings, TISSUE);
  return { nodes: soft, full: Math.min(1, Math.max(0.05, number(tissue.full, 1))), settings: { ...settings, cell: Math.max(FINEST, settings.cell) } };
}

/** Null when the file says nothing, or speaks a later language: then she is dressed as her bones move her. */
export function parsePhysicsPlan(extras: unknown): PhysicsPlan | null {
  const plan = asObject(asObject(extras)?.psfnPhysics);
  if (plan?.schema !== 'psfn.physics/1') return null;
  return {
    breeze: three(plan.breeze, [0, 0, 0]),
    garments: list(plan.garments).flatMap((entry): GarmentPlan[] => {
      const garment = asObject(entry);
      if (typeof garment?.material !== 'string') return [];
      const loose = areas(garment.loose);
      return loose.length > 0 ? [{ material: garment.material, sink: Math.max(0, number(garment.sink, 0.015)), loose, settings: settingsFrom(garment.settings, CLOTH) }] : [];
    }),
    hair: list(plan.hair).flatMap((entry): HairPlan[] => {
      const hair = asObject(entry);
      const free = areas(hair?.free);
      if (typeof hair?.material !== 'string' || free.length === 0) return [];
      const settings = settingsFrom(hair.settings, HAIR);
      return [{ material: hair.material, free, thick: Math.max(0, number(hair.thick, 0.015)), settings: { ...settings, layer: Math.max(settings.gap + 0.005, settings.layer) } }];
    }),
    tissue: tissueFrom(asObject(plan.tissue)),
    springs: nodes(plan.springs),
    limbs: Object.fromEntries(Object.entries(asObject(plan.limbs) ?? {}).filter((entry): entry is [string, number] => isNumber(entry[1]))),
  };
}
