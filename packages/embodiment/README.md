# @cgic/psfn-embodiment

A stage for one human-shaped avatar on a web page. Give it a canvas and a `.vrm` or `.glb` file, and the figure
breathes, blinks, looks at whoever watches, shows feelings, makes gestures and moves its mouth to a sound. Hair and
loose clothes swing, hands stay out of the body, and there is a room with four times of day. You can take it by a hand
and pose it, and ask it for something and hear how it ended. In a room with things in it the figure walks, sits down and
carries a cup around; it can change clothes, and all of that is still so the next time.

It draws with [three.js](https://threejs.org) and runs in the browser alone: no account, no service, nothing is sent
anywhere. What the figure says and why it does something is up to your page.

The stage grew in [PSFN](https://github.com/CGIC-AI/psfn-framework) and is early. Names may still change before 1.0.

## Install

The package is not on npm yet. In the repository, after `npm ci` at its root and in `companion-ui`:

```sh
cd packages/embodiment
npm run build
npm pack
```

Then in your project:

```sh
npm install ./cgic-psfn-embodiment-0.1.0.tgz three@0.180.0 @pixiv/three-vrm@3.5.4 @pixiv/three-vrm-animation@3.5.4 @dimforge/rapier3d-compat@0.21.0
npm install --save-dev @types/three@0.180.0   # for TypeScript
```

Rapier makes the things in a room solid. It is large, and a page loads it only when a room with things is shown.

## Smallest example

```html
<canvas id="figure" tabindex="0" style="display: block; width: 100%; height: 100dvh; touch-action: none"></canvas>
<script type="module" src="./main.js"></script>
```

```js
import { createEmbodimentStage } from '@cgic/psfn-embodiment';

const stage = createEmbodimentStage(document.querySelector('#figure'));
stage.setShot('full');

async function show() {
  await stage.setBackdrop('apartment');
  const file = await fetch('/figure.vrm');
  await stage.load({ data: await file.arrayBuffer() });
}
show().catch(console.error);
```

Put a figure of your own at `/figure.vrm`, or copy the one in `node_modules/@cgic/psfn-embodiment/sample/`. That folder
also has motions for any figure. With all of it copied to `/sample/`, this loads them:

```js
const { model, materialRoles, motions } = await (await fetch('/sample/manifest.json')).json();
const read = async path => (await fetch(`/sample/${path}`)).arrayBuffer();
await stage.load({ data: await read(model), materialRoles });
for (const { file, ...motion } of motions) await stage.addMotions([{ ...motion, data: await read(file) }]);
```

- **The page sizes the canvas.** The stage draws as many points as the canvas is large on the page. Without a size
  in CSS nothing is drawn. No other style is needed; `touch-action: none` keeps a finger on the figure from
  scrolling the page, and `tabindex` lets arrow keys, `+` and `-` turn and zoom the view.
- **Do not `await` at the top level of a module that Vite or Rollup bundles.** Parts of the stage load later and
  wait for the module that asks for them. If that one waits for the stage, neither ever finishes.
- **Vite's development server** has to leave the package as it is, or it cannot find the worker and the room:

  ```js
  // vite.config.js
  export default { optimizeDeps: { exclude: ['@cgic/psfn-embodiment'] } };
  ```

### Without a build

The files in `dist` also run as they are. Serve them together with your page, because a browser does not start a worker
from another site:

```html
<script type="importmap">
  { "imports": {
    "@cgic/psfn-embodiment": "/node_modules/@cgic/psfn-embodiment/dist/index.js",
    "@cgic/psfn-embodiment/actions": "/node_modules/@cgic/psfn-embodiment/dist/actions.js",
    "@cgic/psfn-embodiment/worlds": "/node_modules/@cgic/psfn-embodiment/dist/worlds.js",
    "@dimforge/rapier3d-compat": "/node_modules/@dimforge/rapier3d-compat/dist/rapier.mjs",
    "three": "/node_modules/three/build/three.module.js",
    "three/addons/": "/node_modules/three/examples/jsm/",
    "@pixiv/three-vrm": "/node_modules/@pixiv/three-vrm/lib/three-vrm.module.js",
    "@pixiv/three-vrm-animation": "/node_modules/@pixiv/three-vrm-animation/lib/three-vrm-animation.module.js"
  } }
</script>
```

## The stage in short

`createEmbodimentStage(canvas, options)` returns the stage. It throws an `AvatarModelError` where a device cannot draw
in 3D. Its types describe everything; this is what most pages use:

| | |
| --- | --- |
| `load({ data, materialRoles?, motions? })` | Shows a figure. The one before stays until the new one can move |
| `addMotions(motions)` | Teaches it more [VRM animations](https://vrm.dev/en/vrma/): `{ id, kind, loop, data }`, and `gesture` or `expression` for what it shows |
| `act(action)` | A feeling, a gesture, a gaze, or a motion by its `id` |
| `setSpeech(source)` | Moves the mouth: a Web Audio `AnalyserNode`, or a function that returns a loudness from 0 to 1. `null` ends it |
| `setTurn(turn)` | `idle`, `listening`, `thinking` or `talking`: how it stands while a conversation goes on |
| `setBackdrop(room)`, `setLight(light)`, `setLook(look)`, `setShot(shot)` | The words are in `STAGE_BACKDROPS`, `STAGE_LIGHTS`, `STAGE_LOOKS` and `STAGE_SHOTS` |
| `setMouth(shape)` | The five mouth shapes of this moment, for speech that comes with its own timing. `null` goes back to the sound |
| `setPosing(on)` | Shows handles by which the person drags hands, feet, hips and head. Two taps pin a part |
| `reach(part, place, options?)`, `pin(part, on)`, `held` | The same from a program. `null` lets go; `held` says how many metres are missing |
| `pose()`, `takePose(pose)` | A pose as JSON, and back. It fits other figures too. `null` returns to the motion |
| `setStill(still)` | Keeps one pose. This happens by itself for people who prefer reduced motion |
| `setPaused(paused)`, `dispose()` | Stops drawing for now, or for good. What the figure carries stays in the hand |

Useful options are `quality` (one of `QUALITY_CHOICES`), `onFailed`, and `onTouch` and `onHover`, which name the part of
the body under the finger.

```js
stage.act({
  id: crypto.randomUUID(), // the same id twice is acted out once
  timestamp: new Date().toISOString(),
  provenance: 'chosen',    // 'automatic' sets the feeling it returns to
  expression: 'joy',       // one of EMBODIMENT_EXPRESSIONS
  intensity: 0.8,
  gesture: 'nod',          // one of EMBODIMENT_GESTURES
  holdMs: 4000,
});
```

Only `nod` and `head_shake` need no motion file. Any other gesture is a motion with that `gesture`, and without one
the figure leaves it out.

## A room to live in

`@cgic/psfn-embodiment/worlds` reads avatar packages and rooms and keeps them on the device. It loads no three.js. With
the folder `sample` of this package at `/sample/`:

```js
import { firstSnapshot, motionsOf, openAvatar, STUDIO } from '@cgic/psfn-embodiment/worlds';

const avatar = await openAvatar(async path => (await fetch(`/sample/${path}`)).arrayBuffer());
await stage.load({ data: avatar.model, avatar, motions: motionsOf(avatar) });
await stage.setScene(STUDIO);
```

`STUDIO` is a bench, a desk and a cup. A scene of your own is JSON that `parseScene` checks: boxes and cylinders, and
anchors that say where one stands, sits, takes hold of something or puts it down.

`openAvatar` refuses a package as a whole and says why. Its files end in `.vrm`, `.glb`, `.vrma`, `.json`, `.txt` or `.md`, so
a licence is called `LICENSE.txt`. Each model, garment and motion may have 4096 nodes, 256 joints, pictures of 4096 points on a
side, and 256 MB in memory with everything unpacked.

| | |
| --- | --- |
| `setScene(scene, { start?, seat?, asset? })` | Puts the figure into a room, or with `null` back to the backdrop. `asset` reads the GLB files that a scene names |
| `go({ to, target })`, `going`, `halt()` | Walks to an `approach`, sits on a `seat`, or gets up with `{ to: 'standing' }`. A way that is blocked is left, and can be tried again |
| `objects` | What the hands do with things: `pickUp('right', 'cupGrip')`, `place('right', 'deskPad')`, `state`, `holds`. `null` without a room |
| `setYielding(on)` | Lets the arms give way when the person pushes them, and sink a little under what they carry. Arms stop at furniture either way |
| `touches` | Where the person touches the figure right now |
| `wardrobe.wear({ garments?, shape? })` | Puts on garments of the package and sets its sliders. If anything about it fails, she keeps what she had on. `choices`, `sliders` and `presets` say what there is |
| `snapshot()`, `restore(state)` | How the figure and the room are, as plain data, and back. What is in a hand counts where it last stood. A state that does not fit is refused as a whole, and so is one whose room changes meanwhile |

To keep it, `livedIn(world, stage.snapshot())` puts such a state into a `World`, which `WorldStore` saves on the device
with everything that belongs to it, and `stateOf(world)` gives it back for `restore`. Its `export`
and `receive` make one file of it and read one. The type `World` says what one consists of.

## Editing, and a headset

Handles for an editor and the room around a person are not loaded before a page asks for them:

```js
const { pose, clips, room } = await stage.editing();
pose.enable(true); // the person drags, turns and pins parts of her, and what is let go stays
pose.onEdit((saved) => { console.log('She holds', saved); });
```

| | |
| --- | --- |
| `pose` | Selects, places, turns and pins parts of her, and says where each one is and how far it is from where it shall be |
| `clips` | Plays a motion that is made of saved poses, and shows any moment of it |
| `room` | Selects, drags and turns the things of a room. `onRoomReport` of the stage says when she had to make way for one |
| `immersive()` | Her room in VR: `supported()`, `enter()` from a press, `exit()`, `setPanel(...)` for buttons of your own. Load it before you show the button. It is tested with a headset made of script and not yet with a real one |
| `arms` | Gestures of one arm beside everything else she does. `StageActions` uses it |

None of them keeps anything. A page takes what they report into a `World`, as the app does.

## Actions that say how they ended

`act` and `reach` are wishes: the newest wins, and nobody hears what became of them. A program that directs the figure
needs more. `@cgic/psfn-embodiment/actions` loads no three.js itself and works on a stage that exists:

```js
import { LocalController, StageActions } from '@cgic/psfn-embodiment/actions';

const actions = new StageActions(stage, { caption: (text) => { line.textContent = text; } });
const session = actions.connect((result) => { console.log(result.id, result.status, result.reason); });

session.submit({ id: 'a', action: 'lookAt', target: 'viewer', durationMs: 4000 });
session.submit({ id: 'b', action: 'express', name: 'joy', weight: 0.5, durationMs: 3000 });
session.submit({ id: 'c', action: 'gesture', name: 'wave', hand: 'right' });
session.submit({ id: 'd', action: 'say', text: 'Hello!', mode: 'caption' });
session.submit({ id: 'e', action: 'reach', hand: 'left', target: { x: 0.3, y: 1.1, z: 0.3 }, durationMs: 1000 });
```

Each id is `accepted`, then `running`, and ends exactly once as `succeeded`, `failed` or `cancelled`, or it is
`rejected` at once. Here the wave and the reach go together, because each has its
own arm. With `hand: 'both'` the wave would take both, and `e` would be rejected as `busy`. A person who takes an arm by its
handle interrupts whatever used it.

- `actions.scheduler.abilities` lists what this figure can do right now. Gestures are those with a motion, `nod` and
  `head_shake`; none while it keeps still. Each says with which `hands` it can be made.
- `actions.scheduler.stop()` ends everything and refuses everything until `resume()`.
- `actions.edit(true)` while the person poses her or changes the room: what needs her body ends, she lets go of what she
  holds, and a controller elsewhere is told `busy` until `actions.edit(false)`.
- With `anchors` in the second argument a hand can be sent to a place by its name. With `sound` your page plays the
  lines, and can add mouth shapes with their times. A controller then gets to speak only if `sound` has `receive`, which takes
  the pieces that it streams. The [demo](https://github.com/CGIC-AI/psfn-framework/tree/main/packages/embodiment/demo) does.
- In a room there are `moveTo`, `sit`, `stand`, `pickUp` and `place` too, with the id of an anchor as `target`.
- `await actions.unmute()`, called while the person presses something, lets lines be heard: `say` with `mode: 'sound'`,
  then `actions.speech.play(text, { samples, cues })` with 24 kHz mono samples. A controller streams its own.
- `LocalController` is for a few buttons: Hello, Look here, Sit, Stand, Pick up cup, Set it down, Stop, Resume. Its
  `choices` are those that mean something here. What takes several steps goes on only when the step before has worked.
- `actions.link.connect({ address, token, allows })` lets a program elsewhere direct the figure, once the person has
  agreed to it. Addresses other than this computer have to be `wss:` and in the `addresses` of the second argument.
  `allows` says whether it may direct her, get what the person writes to it, and hear of touches. The folder [peer](https://github.com/CGIC-AI/psfn-framework/tree/main/packages/embodiment/peer)
  has an example with its protocol.

While `StageActions` is in use, leave `act`, `reach`, `look`, `go` and `setMouth` of that stage to it. A reach counts as done within
2 cm of the wrist. Where her own body is in the way, or the arm too short, it fails as `unreachable`.
While the stage is paused, the page is hidden, or the graphics card has taken the picture away, everything ends as `cancelled` and is refused
with `localStop`; afterwards she takes commands again by herself, unless you had called `stop()`. Whatever is cut short by
another figure or a figure that has to keep still fails as `blocked`.

Immersive views, the camera of a phone and photos are part of the stage as well, but their buttons and styles are
not: those live in the apps of the repository. `AvatarSource` and `showAvatar` read avatars that a PSFN gateway serves.

[Bringing your own avatar](https://github.com/CGIC-AI/psfn-framework/blob/main/docs/channels/embodiment-avatars.md)
says which files work, what the stage makes of them, and how to get hair and clothes that hang well.

## Content Security Policy

This is enough for everything on this page. The stage reads the pictures inside a model through `blob:` addresses, and
compiles WebAssembly for packed meshes and for the simulation of clothes. An inline import map needs its hash in
`script-src`.

```csp
default-src 'self';
script-src 'self' 'wasm-unsafe-eval';
connect-src 'self' blob:;
img-src 'self' blob:;
```

If the files of the package come with a policy of their own, the worker follows that one. It needs the same.

## The app

[`app`](https://github.com/CGIC-AI/psfn-framework/tree/main/packages/embodiment/app) is a page for people who do not
write programs. It starts with the sample or a figure of their own, as a `.vrm`, a `.glb` or a package in a `.zip`,
and has five modes: Interact, Pose, Room, Motion and Look. Every edit can be undone. Worlds are saved in the browser
by themselves, can be taken to another one as a single file, and open without a network once the page has been there.
It is not part of the npm package. `npm run app:build` writes it to `app/dist`, as plain files for any server with
`https:`.

## What comes with it, and what you bring

Two kinds of files never mix:

- **The curated sample.** Every model, motion, picture and sound that comes with the package, the app or the demo was made for
  this project or may be passed on without conditions beyond its license. [`assets.json`](assets.json) lists each one with who made it, where it
  comes from, its license, its allowed uses, whether it may be passed on, and its SHA-256. A test builds the app and the package
  and fails when anything in them is not on that list.
- **What a person brings.** A figure, a garment or a motion that somebody opens stays in that browser. It is never added to the
  package, sent anywhere or put on the list, and only the person can know whether it may be shared. An exported
  world leaves out every file of which nobody has said that it may be passed on.

To add a file to the sample, write its entry in `assets.json` by hand, with a grant that is true, and then run
`npm run ledger -- --write`. Files that are not listed are named and refused.

### Before you export a figure from Blender

`blender --background figure.blend --python tools/blender-check.py` looks for what goes wrong most often: rotation or scale that
was not applied, points on no bone or on more than four, a figure that looks the wrong way or has lowered arms, soles off the
ground, missing metadata, more than 35,000 triangles and pictures above 2048 points. `npm run lint:avatar -- --phone <folder>`
checks the same on the exported package. The script for Blender has not been run in Blender yet.

## Demo and checks

| In this folder | |
| --- | --- |
| `npm run app` | The [app](app): one page to live with a figure, pose it, and furnish its room, on `http://127.0.0.1:18461` |
| `npm run app:build`, `npm run app:preview` | Builds the app, and serves what was built |
| `npm run app:test` | The tests of the app's own parts. Its browser tests are `e2e/embodiment-app.spec.ts` in `companion-ui` |
| `npm run demo` | The [demo page](demo), on `http://127.0.0.1:18441` |
| `npm run verify` | Packs the package, installs it in an empty folder, and looks at the figure on three pages: built by Vite, without a build, and from Vite's development server. Needs the Chromium of Playwright |
| `npm run sample` | Makes the [sample figure](sample) and its motions again. `npm run test:sample` checks them |
| `npm run lint:avatar -- <folder>` | Checks an avatar package as the engine does when it opens one, and says how many triangles each outfit has. With `--phone` it also refuses what is too much for a phone |
| `npm run contracts:check` | Holds the [schemas of saved files and messages](contracts) against what the engine reads. `npm run contracts:types` writes the types anew after a schema has changed. Needs Python 3 |
| `npm run ledger` | Compares `assets.json` with every file that goes out to others |
| `npm run start-picture` | Takes the picture on the first page of the app anew. Needs a browser with a graphics card |
| `npm run fit -- <folder>` | Puts the sample clothes on in every pose and shape, looks for skin that comes through, and leaves the pictures in the folder |
| `npm test` | The tests of the sample, the tools and the example controller |

## License

[AGPL-3.0-only](LICENSE). Whoever offers a changed version over a network has to offer its source too.
