# From stage to engine

The stage in `companion-ui/src/lib/embodiment/` shall become an engine that other people
build their own characters with. The direction comes from a specification for a standalone
engine (revision 1.0), which starts from an empty repository. We start from a stage that
already runs. This page says what of that exists, what is missing, where we
go another way, and what comes next.

Nothing here is promised for a release. A row counts as done when it runs and a test or a
measurement shows it.

## Where we are

| Milestone of the specification | Exists | Missing |
| --- | --- | --- |
| **M0 Foundation** | A package that can be installed, [`packages/embodiment`](../../packages/embodiment/README.md), proven in an empty project (`npm run verify:embodiment-package`). One folder that needs only `three` and the three-vrm packages, and reaches PSFN through `protocol.ts` alone (`boundary.test.ts`). One clock of 60 steps a second with pictures in between; the same life at 30, 60, 72, 90 and 144 Hz (`companion.test.ts`) | Publishing it. Three of the five versioned schemas: saved poses and the messages of a controller have theirs |
| **M1 Presence** | Import of VRM 1.0, VRM 0.x and plain GLB, with a failed import leaving the old figure in place. Idle life, blinking, gaze, feelings, gestures, lip movement from sound or from timed cues, captions, two rooms, four times of day. An original sample figure with thirteen motions, made by a script. A demo page without PSFN, network or account | Real speech with timed cues |
| **M2 Posing** | Arms, hands and fingers stay out of the body. Hands, feet, hips and head can be dragged with mouse, finger and keys, and pinned, within the limits of the joints. Poses are saved and fit other figures (`reach/`) | Turning a part by hand, a list of poses with undo, obstacles, grabbing in a headset. A button for it in the app |
| **M3 Actions** | Look, express, gesture, say and reach, each with exactly one end; claims on arms, eyes, face and voice; a hard stop; the same way in for buttons and for a controller on a socket (`actions/`). Touch events by place | Looking at things, gestures of one arm. Walking around furniture, sitting, standing up. Sound that a controller sends. A run with a real controller at the other end |
| **M4 Objects** | Nothing | Things with weight, picking up, putting down, an arm that yields |
| **M5 Clothes and physics** | Loose cloth, soft tissue and hair, simulated beside the page and planned automatically from spring bones. Hands rest on cloth | Changing single garments, shape sliders, cloth that collides with itself |
| **M6 World and editor** | The room, the light and the camera are remembered | Editing a room, a timeline for motions, saves that survive a crash, moving a scene to another device |
| **M7 Devices** | Quality chosen per device and then measured. AR on iPhone and on headsets | Long runs on real phones and headsets. Desktop packages. VR with controllers |

## Where we go another way

| The specification | We | Why |
| --- | --- | --- |
| A new workspace from nothing | Grow the stage that exists | It already covers much of M1 and M5, with tests |
| Rapier for everything, its cloth first | Our own solver for cloth and tissue. Rapier when the first object with weight arrives | Ours is measured on real garments and keeps hands on fabric. A comparison with Rapier's cloth is still owed |
| VRM 1.0 only | VRM 0.x and plain GLB as well, turned into the same form when they open (`rig/`) | Most avatars people own are not VRM 1.0 |
| At most four steps to catch up | Six | With four, hair swings differently at ten pictures a second |
| Physics inside each step | Body contact inside each step, cloth in a worker, one picture late | The page stays fluid while the cloth is busy |
| `vrm.update` with the normalized pose as the last word | Contact moves the raw bones afterwards | That is where her body can still object to a motion |

Two things we take over as they are. The engine contains no persona, memory, language model or
speech service. And everything that ships with it, figure, clothes, motions and samples, is
original, suits a general audience and says who may use it. What PSFN adds for its own
companions, such as the words a touch turns into, stays in PSFN as one controller of
the engine.

## What comes next

Each step leaves something that runs.

1. **A package and a sample.** Done: the verification installs the package in an empty folder and looks at the figure.
2. **Hands and feet that reach.** Done: a hand can be dragged while both feet stay within 10 mm, at every display rate
   (`reach/posing.test.ts`).
3. **Actions with an outcome.** Done for look, express, gesture, say and reach: each ends exactly once, also when it is
   interrupted (`actions/scheduler.test.ts`, and on the real stage in `embodiment-stage.spec.ts`).
4. **A room to live in.** Obstacles, a way around them, a seat, and one object to pick up and put down. Here Rapier comes in.
5. **Wardrobe.** Garments that change one by one on the same figure.
6. **Saves and an editor.** Poses first, then rooms and motions.

A run on real devices belongs to every step and does not wait for the end.

## Known limits

- On a processor slowed down ten times, she runs at 30 pictures a second, and her own movement
  takes more than half of each. At four times there are still 60. Real phones have not been measured.
- Over all motions of the test figure, hair gets at most 28 mm and usually 1 mm into her, an arm at most
  14 mm, and one hand at most 12 mm into the other.
- A hand that is led into her body is kept out of it, and then misses its mark by up to 10 cm. Low and far targets fall
  4 to 12 cm short. An action that reaches there fails as `unreachable`.
- While a page is hidden she takes no steps, but the deadlines of actions go on. A reach there ends as `timeout`.
- Her gestures are motions of the whole body, so a gesture and a reach cannot go together.
- The schemas and examples that the specification refers to were not supplied. The fields of the controller's messages
  are ours and may have to change.
