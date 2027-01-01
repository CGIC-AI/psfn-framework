import { SCENE_SCHEMA, type Place, type Scene, type Transform, type Turn } from './scene.js';

const AHEAD: Turn = [0, 0, 0, 1];
/** Looking along +x. */
const LEFT: Turn = [0, Math.SQRT1_2, 0, Math.SQRT1_2];
const at = (x: number, y: number, z: number, q: Turn = AHEAD): Transform => ({ p: [x, y, z] satisfies Place, q });

/** The room that comes with the engine: a bench behind her, and on her left a desk with a cup. */
export const STUDIO: Scene = {
  schema: SCENE_SCHEMA,
  id: 'studio',
  size: [6, 6],
  spawn: at(0, 0, 0),
  objects: [
    {
      id: 'bench', shape: 'box', size: [1.2, 0.46, 0.45], world: at(0, 0.23, -1.6), mass: 0,
      anchors: [{ id: 'benchSeat', kind: 'seat', local: at(0, 0.23, 0.05) }, { id: 'benchFront', kind: 'approach', local: at(0, -0.23, 0.62) }],
    },
    {
      id: 'desk', shape: 'box', size: [0.6, 0.76, 1.2], world: at(1.7, 0.38, 0), mass: 0,
      anchors: [
        { id: 'deskFront', kind: 'approach', local: at(-0.58, -0.38, 0, LEFT) },
        { id: 'deskPad', kind: 'surface', local: at(-0.16, 0.38, -0.12) },
      ],
    },
    {
      id: 'cup', shape: 'cylinder', size: [0.08, 0.1, 0.08], world: at(1.54, 0.81, 0.12, LEFT), mass: 0.25,
      // The side that is nearest to her while she stands in front of the desk.
      anchors: [{ id: 'cupGrip', kind: 'grip', local: at(0, 0, -0.04) }],
    },
  ],
};
