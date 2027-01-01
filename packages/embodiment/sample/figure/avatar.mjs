/** What the packages of both figures say about them beside the models: their lists of contents and their sidecars. */
import { createHash } from 'node:crypto';
import { CONTROLS } from './fur.mjs';
import { ROLES } from './model.mjs';

const LICENSE = 'AGPL-3.0-only';
const RIG = 'psfnSample';
const pretty = value => Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
const fixed = (id, bone, p) => ({ id, bone, local: { p, q: [0, 0, 0, 1] } });
const range = { min: -1, max: 1 };
const shapes = Object.fromEntries(['build', 'shoulders'].map(name => [name, { ...range, morph: name }]));

/** Which parts of what she always wears a garment may hide. The boxes end well below its edges, in metres at rest. */
const REGIONS = [
  { id: 'sleeves', material: 'Jumper', within: [{ from: [0.095, 0.99, -0.2], to: [0.445, 1.3, 0.2] }, { from: [-0.445, 0.99, -0.2], to: [-0.095, 1.3, 0.2] }] },
  { id: 'chest', material: 'Jumper', within: [
    { from: [-0.2, 0.99, -0.2], to: [0.2, 1.11, 0] },
    { from: [0.066, 0.99, -0.01], to: [0.2, 1.125, 0.2] }, { from: [-0.2, 0.99, -0.01], to: [-0.066, 1.125, 0.2] },
    { from: [0.08, 1.1, 0.03], to: [0.2, 1.18, 0.2] }, { from: [-0.2, 1.1, 0.03], to: [-0.08, 1.18, 0.2] },
  ] },
  { id: 'waist', material: 'Jumper', within: [{ from: [-0.2, 0.7, -0.2], to: [0.2, 0.945, 0.2] }] },
  { id: 'hem', material: 'Knit', within: [{ from: [-0.2, 0.85, -0.2], to: [0.2, 0.96, 0.2] }] },
  { id: 'skirt', material: 'Skirt' },
  { id: 'legs', material: 'Tights', within: [{ from: [-0.2, 0.32, -0.2], to: [0.2, 1.1, 0.2] }] },
];

const swing = { stiffness: { min: 0.5, max: 2 }, drag: { min: 0.5, max: 1.8 }, gravity: { min: 0.25, max: 3 } };
const sidecars = motions => ({
  body: {
    schema: 'psfn.sidecar.body/1', materials: ROLES,
    attachments: [fixed('brooch', 'upperChest', [0.045, 0.02, 0.085]), fixed('leftPalm', 'leftHand', [0.05, -0.014, 0]), fixed('rightPalm', 'rightHand', [-0.05, -0.014, 0])],
    joints: CONTROLS.map(node => ({ id: node.replaceAll(/-(\w)/gu, (_, letter) => letter.toUpperCase()), node })), regions: REGIONS,
    shapes: Object.keys(shapes).map(id => ({ id, morph: id, ...range })),
  },
  physics: {
    schema: 'psfn.sidecar.physics/1',
    chains: [
      { id: 'hair', roots: [...Array.from({ length: 7 }, (_, at) => `lock-${at + 1}-1`), 'front-1-1', 'front-2-1', 'tuft-1'], owner: 'spring', ...swing },
      { id: 'ears', roots: ['ear-left-2', 'ear-right-2'], owner: 'spring', ...swing },
      { id: 'tail', roots: ['tail-1'], owner: 'spring', ...swing },
      { id: 'skirt', roots: Array.from({ length: 12 }, (_, at) => `skirt-${at + 1}-1`), owner: 'cloth', ...swing },
    ],
  },
  expressions: { schema: 'psfn.sidecar.expressions/1', aliases: { joy: 'happy', anger: 'angry', sadness: 'sad', relief: 'relaxed', surprise: 'surprised' }, vowels: {}, lipsWhileTalking: 0.6 },
  outfits: {
    schema: 'psfn.sidecar.outfits/1',
    garments: [
      { id: 'jacket', slot: 'outer', path: 'garments/jacket.glb', rigs: [RIG], covers: ['sleeves', 'chest'], shapes, materials: { Jacket: 'cloth' } },
      { id: 'dungarees', slot: 'legs', path: 'garments/dungarees.glb', rigs: [RIG], covers: ['waist', 'hem', 'skirt', 'legs'], shapes, materials: { Denim: 'cloth', Buttons: 'metal' } },
    ],
    presets: [
      { id: 'asMade', garments: [], shape: {} },
      { id: 'outdoors', garments: ['jacket', 'dungarees'], shape: {} },
      { id: 'sturdy', garments: ['dungarees'], shape: { build: 0.7, shoulders: 0.5 } },
    ],
  },
  animations: {
    schema: 'psfn.sidecar.animations/1',
    clips: motions.map(({ id, kind, gesture, expression, loop, file }) => ({ id, path: file, kind, gesture, expression, loop, mask: 'body', root: 'inPlace' })),
  },
  behavior: { schema: 'psfn.sidecar.behavior/1', idle: { breathing: 1, 'hands-folded': 0.5, 'rise-on-toes': 0.15 }, eyeContact: 0.65, gestures: ['wave', 'shrug', 'celebrate', 'offer', 'thanks'] },
  senses: {
    schema: 'psfn.sidecar.senses/1',
    anchors: [
      { ...fixed('eyes', 'head', [0, 0.098, 0.1]), sense: 'sight' },
      { ...fixed('leftEar', 'head', [0.1, 0.27, -0.005]), sense: 'hearing' }, { ...fixed('rightEar', 'head', [-0.1, 0.27, -0.005]), sense: 'hearing' },
    ],
    regions: [
      { ...fixed('crown', 'head', [0, 0.17, -0.01]), touch: 'head', radius: 0.11 },
      { ...fixed('leftPalmTouch', 'leftHand', [0.05, 0, 0]), touch: 'hand', radius: 0.05 }, { ...fixed('rightPalmTouch', 'rightHand', [-0.05, 0, 0]), touch: 'hand', radius: 0.05 },
    ],
  },
});

/** Adds `avatar.json` and the files it points at. `files` are those that exist already, by their path in the package. */
function packed(id, rigId, files, extensions) {
  const described = [...files, ...Object.entries(extensions).map(([role, value]) => [`sidecars/${role}.json`, pretty(value)])];
  return [...described, ['avatar.json', pretty({
    id, version: 1, model: 'figure.vrm', rigId, license: LICENSE,
    files: described.map(([path, bytes]) => ({ path, sha256: createHash('sha256').update(bytes).digest('hex') })),
    extensions: Object.fromEntries(Object.keys(extensions).map(role => [role, `sidecars/${role}.json`])),
  })]];
}

export const makePackage = (files, motions) => packed('sampleFigure', RIG, files, sidecars(motions));
/** The other one has only a body to speak of. The rest an engine has to find out, or do without. */
export const makeSparsePackage = model => packed('sampleFigureSparse', `${RIG}Sparse`, [['figure.vrm', model]], {
  body: { schema: 'psfn.sidecar.body/1', materials: Object.fromEntries(Object.entries(ROLES).filter(([name]) => name !== 'Fur')), attachments: [], joints: [], regions: [], shapes: [] },
}).map(([path, bytes]) => [`sparse/${path}`, bytes]);
