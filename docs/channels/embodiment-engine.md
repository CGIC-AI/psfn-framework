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
| **M0 Foundation** | A package that can be installed, [`packages/embodiment`](../../packages/embodiment/README.md), proven in an empty project (`npm run verify:embodiment-package`). One folder that needs only `three`, the three-vrm packages and Rapier, and reaches PSFN through `protocol.ts` alone (`boundary.test.ts`). One clock of 60 steps a second with pictures in between; the same life at 30, 60, 72, 90 and 144 Hz (`companion.test.ts`). Versioned formats for avatars, rooms, poses, motions, saves and messages | Publishing it |
| **M1 Presence** | Import of VRM 1.0, VRM 0.x and plain GLB, with a failed import leaving the old figure in place. Idle life, blinking, gaze, feelings, gestures, lip movement from sound or from timed cues, captions, speech that a controller streams and that can be cut short. Two rooms, four times of day, and a furnished one. An original sample figure, full and sparse, with thirteen motions and a spoken line, all made by scripts. A demo page without PSFN, network or account. An app that starts again without a network once it has been open, editors and all (`embodiment-app.spec.ts`) | |
| **M2 Posing** | Arms, hands and fingers stay out of the body. Hands, feet, hips and head can be dragged with mouse, finger and keys, and pinned, within the limits of the joints. Poses are saved and fit other figures (`reach/`). Hands and forearms stop at furniture (`objects/guard.ts`). A part is turned by rings, and placed or turned by numbers; pins hold it to the room or to her. A list of poses with undo (`editing/`, and the app) | A button for it in the apps of PSFN |
| **M3 Actions** | Look, express, gesture, say, reach, walk, sit, stand, pick up and place, each with exactly one end; claims on arms, legs, eyes, face and voice; a hard stop (`actions/`, `world/`). She walks around furniture, says when a way is blocked, and can try again. The same way in for buttons and for a controller on a socket, with consent, quotas and an [example controller](../../packages/embodiment/peer/README.md). Touch events by place. Gestures of one arm with either hand, beside a reach, a carried cup or speech | |
| **M4 Objects** | Things with weight. She picks a cup up with either hand, carries it and puts it down; the person can take the hand away at any time. Arms that yield when pushed, by choice (`objects/`). An arm that yields sinks a little under what it carries | A torso and legs that yield fall over in the experiment and are not offered |
| **M5 Clothes and physics** | Loose cloth, soft tissue and hair, simulated beside the page and planned automatically from spring bones. Hands rest on cloth. Garments that change one by one, shape sliders, presets and spring tuning, with a failed change taken back (`wardrobe/`, `sidecars/`). A linter for avatar packages and a tool that tries every garment in every pose | Cloth that collides with itself |
| **M6 World and editor** | Rooms as data. Saves that survive a crash, a full disk and a second tab, and one file that takes a world to another device (`documents/`, `storage/`). An [app](../../packages/embodiment/app) to pose her, to furnish her room, to make motions of poses on a timeline and to change her clothes, with undo over all of it, on a desktop and on a phone | |
| **M7 Devices** | Quality chosen per device and then measured. AR on iPhone and on headsets. Her room around the person in VR, where controllers press a panel and take her by her handles; so far only with a headset made of script (`immersive/`, `embodied-immersive.spec.ts`) | VR on a real headset. Long runs on real phones and headsets. Desktop packages |

## Where we go another way

| The specification | We | Why |
| --- | --- | --- |
| A new workspace from nothing | Grow the stage that exists | It already covers much of M1 and M5, with tests |
| Rapier for everything, its cloth first | Our own solver for cloth and tissue. Rapier for things with weight and for arms that yield | Ours is measured on real garments and keeps hands on fabric. A comparison with Rapier's cloth is still owed |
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
4. **A room to live in.** Done: obstacles, a way around them, a seat, and a cup to pick up and put down. Rapier
   came in here and is loaded with the first room that has things in it (`embodied-world.spec.ts`).
5. **Wardrobe.** Done: garments change one by one on the same figure, also while she sits or carries something.
6. **Saves.** Done: a page that is opened anew finds her where she was, with what she wore.
   What was in her hand stands where it last stood.
7. **An editor** for poses, rooms, motions and clothes, which also runs without a network. Done: browser tests go the whole
   way through it, from the sample to a world that another browser opens (`embodiment-app.spec.ts`).
8. **Devices.** The immersive room on real headsets, a desktop app, long runs.

A run on real devices belongs to every step and does not wait for the end.

## Known limits

- On a processor slowed down ten times, she runs at 30 pictures a second, and her own movement
  takes more than half of each. At four times there are still 60. Real phones have not been measured.
- Over all motions of the test figure, hair gets at most 28 mm and usually 1 mm into her, an arm at most
  14 mm, and one hand at most 12 mm into the other.
- A hand that is led into her body is kept out of it, and then misses its mark by up to 10 cm. Low and far targets fall
  4 to 12 cm short. An action that reaches there fails as `unreachable`.
- While a page is hidden or the stage is paused she takes no steps. Everything ends at once as `cancelled` with `localStop`,
  sound stops, and new commands are refused until she goes on.
- While she sits, a skirt is laid over the seat by its bones. It spreads wide and does not swing.
- Only hands and forearms stop at furniture. At a desk she bends at her hips and keeps her legs away from it, but nothing
  stops a knee that a person leads into it.
- Boxes and cylinders up to 11 cm wide can be picked up, and only upright.
- A gesture with `both` moves the whole body and takes both arms. With `left` or `right` it takes that arm only. `nod` and
  `head_shake` are there only with `both`.
- She can be posed only while she stands. In the app she gives up a pose, as an edit that can be taken back, before she goes
  anywhere. Rooms and motions cannot be edited inside a headset.
- The app takes in no figure and no thing that an export would refuse, for example with more than 4096 nodes, 256 joints or
  4096 points on a side of a picture.
- The schemas and examples that the specification refers to were not supplied. The fields of the controller's messages
  are ours and may have to change.
