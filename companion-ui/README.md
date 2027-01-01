# PSFN Companion App

`companion-ui` is a standalone mobile-first PWA for companion chat. It renders
the relational chat surface plus presence and operational state, and talks to
the PSFN gateway over its Companion UI WebSocket.

Choose any authorized companion from the cluster picker. Each companion has a
separate draft and appearance; companions without an avatar remain fully usable
through text and voice. The Thread and Avatar views share approval prompts,
spoken replies, and the same authenticated connection.
Returning to a companion restores its completed messages for the open account.
This local view history excludes transport authority and live operations. As
soon as the app is connected the gateway's own history of the conversation takes
its place, so the thread is there again after a reload and on another device.
Nothing of it is stored on the device, and sign-out clears it. Shard history
continues to come from the server.

It does not run PSFN server logic, does not own memory or identity, and does
not talk to PSFN core directly.

Open **Avatar → Room and light** to pose a VRM avatar over the rear camera,
take a mirrored selfie together, or photograph a scene without the camera.
The [photo and AR guide](../docs/channels/embodiment.md) covers placement,
gestures, iPhone floor tracking and saving a shot locally.

## Boundaries

- All realtime traffic goes through the gateway's Companion UI WebSocket.
- Do not call PSFN core endpoints from this app.
- The System monitor may read only `subsystem-health`, `incidents`, and `model-usage` through `/companions/<id>/garden/api/admin/` using the current fleet session. Existing Garden diagnostics/model permissions and companion scope remain authoritative; no unscoped admin calls or mutations are permitted.
- Do not add server logic to this package.
- Change an event the gateway sends and the strict parser in `src/lib/protocol/` together.
- Keep this package standalone. Do not wire root auto-installs for it.

The source of truth for the socket is the gateway-owned Companion UI action
contract in `../src/boundary/fleet-auth/companion-ui-action.ts`, described in
[Companion UI](../docs/channels/companion-ui.md). The app reads incoming events
through one strict parser:

```text
src/lib/protocol/events.ts
src/lib/protocol/framing.ts
```

Its type names still say `Hub`, where the event shapes come from. The app has no
client for a Satellite Hub.

## Runtime Configuration

The browser has no deployment-authority configuration. Production serves the
app on the canonical same-origin HTTPS path `/companion-ui/`; the app reads
fleet session state from `/v1/fleet-auth/session/status` and accepts only an
exact server-issued `/companion-ui/companions/<uuid>/ws` path on that origin.
There is no build-time Hub URL and no editable Hub, device, session, channel,
or credential field.

The signed-in status also carries an opaque `displayStateBinding`. It is used
only to detect a change of account ownership and never authorizes an action.
It survives routine cookie renewal. A different binding clears the thread,
drafts, local artwork, approvals, capture, and open drawers, including when
another tab changes accounts with the same display name. So does a sign-out, and
so does a status that cannot be read: the app then tries again by itself. A lost
connection alone clears nothing for the same account. The app reconnects, reads
the thread from the gateway, and shows under a message that its reply is still
being written, or that it was not answered.

A renewal replaces the session for every open page of the browser, the Garden's
too. The pages keep the time of the last one in browser storage and renew only
when it is due, and not into a conversation on another page while that can wait.

The public browser connection contains cookies only. The gateway derives the
rest from the session: which companion, what the app may do, and the thread. A
Satellite Hub has no part in it. Serve the matching gateway and app revisions
together.

The browser emits no `hello` and no device/session/channel authority. Partner
identity comes from the fleet session, while a strict `session.ready` frame
provides server-owned device presentation and the physical capability
ceiling. Those identities are displayed separately.

Default capabilities are text input; text, subtitle, artifact, and
tool-activity output; interrupt, presence, session-attach, approvals, and touch
control; and confirmation-required plus local-only safety. The approval,
artifact, and tool-activity families are only relayed to sessions that hold
their scope, so absent an ack those surfaces stay fail-closed.

Microphone input is not in that default list on purpose. `microphone_pcm` is
negotiated server-side: the gateway advertises audio input in `session.ready`
where it has speech recognition. The client maps that ceiling onto `microphone_pcm`,
and capture is gated on the result. The browser never self-declares audio input.

## Development

Install dependencies from this package directory:

```bash
cd companion-ui
npm ci
```

Run the development server:

```bash
npm run dev
```

### Linking a ZNP Z02 through the phone

Open **Settings → Z02 badge → Link Z02** in Chrome on Android (or another Web
Bluetooth browser) while the app is served over HTTPS. The phone is the
conduit: the badge has no PSFN network connection of its own.

Two BLE transports are recognized:

- Stock `ZNP Z02`: JieLi RCSP service `AE00`, writes on `AE01`, notifications
  on `AE02`. The app performs the recovered BagiBagi mutual authentication,
  sends app-recording opcode `0x04` with codec `0x00`, and validates the success
  response before accepting opcode `0x01` / sub-opcode `0x04` as signed 16-bit
  little-endian, mono, 16 kHz PCM. Disconnect sends recording-stop opcode
  `0x05` before closing GATT.
- Stark Ruby `Omi`: service `19b10000-e8f2-537e-4f6c-d104768a1214`, Opus audio
  characteristic `...0001`, and codec characteristic `...0002`. Codec `0x15`
  is required. BLE fragments are reassembled into complete Opus frames and the
  live WebCodecs adapter converts them to the same 16 kHz mono PCM boundary.

RCSP envelopes are stream-decoded because one frame may span several BLE
notifications or several frames may arrive together. Malformed envelopes,
odd-sized PCM, rejected microphone-start responses, unsupported codecs, and
timeouts fail closed. No RCSP OTA, erase, flash-write, file mutation, or
recording-download command is implemented here.

The link is local to the open app and is not persisted. Disconnect BagiBagi
first because the badge accepts only one active BLE client. The transport sits
behind a small connector interface so a packaged Android build can replace Web
Bluetooth with a native BLE adapter without changing authentication, framing,
or UI state. This replacement is required for Android WebView shells that do
not expose Web Bluetooth; Chrome/TWA can use the browser connector directly.

The UI reports receipt, decoding, and only server-acknowledged relay counts.
The same-origin Companion Gateway owns the bounded PCM16 mono 16 kHz stream,
STT, transcript screening, and conversation attachment. Browser code sends no
Hub URL, device credential, session/channel identifier, or other authority.

Build the PWA:

```bash
npm run build
```

Preview the production build:

```bash
npm run preview
```

Build output goes to `dist/`. Static manifest and icon sources are in `public/`.
Vite renders the production `dist/sw.js` from `service-worker/sw.js`, injects the
list of the files that the app needs without a network, each with the hash of its
content, and names the cache after that list. A release that changes none of them
leaves the worker as it is. After any other release a device takes over what it
already has and loads only the files that have changed; the new worker takes over
once it has them all. The libraries are built into files of their own, because
every script of the app gets a new name when one line of the app changes.
Updates activate without navigating an open client. The current page keeps its
draft, local appearance choices, and live session state, and
shows an update-ready notice so the Partner can reload at a safe point.
The client checks for a new worker at startup, once per hour, and when the app
returns online or to the foreground, so a deployed build is ready before that
Partner-chosen reload. Behind the gateway every check is an authorized and
audited request, which is why the timer is slow.
Clients still controlled by the original cache-first worker recover during the
first Partner navigation to `/companion-ui/`: the client retires only the
known legacy root registration, and the replacement worker removes its legacy
cache and redirects only a foreground client already at the canonical shell.
Generated-worker updates remain passive and never navigate an open client.

Every production URL is rooted at `/companion-ui/`. The service worker is
registered with that exact scope and handles only the query-free shell and the
static files of the build. The files of a room behind her are not among those it
keeps: a device fetches them when it first shows the room, and the cache of the
browser holds them. The worker passes these requests on itself, because WebKit does
not use that cache for a request that a worker leaves alone. Fleet, Garden, callback, authentication,
WebSocket, query-bearing, credential-header, and no-store request traffic stays
on the browser network. Online shell responses are never written to Cache
Storage; offline mode serves only the build-time unauthenticated shell.

Settings includes installation help: an install button when the browser offers
one, or Safari’s Share → Add to Home Screen instructions on iPhone and iPad.
The responsive shell accounts for safe areas and portrait/landscape layouts.
This package builds a PWA; signed native Android/iOS packages are not included.

## Meta Ray-Ban Display with Neural Band

Open **Settings → Meta Ray-Ban Display → Open glasses HUD** to try it on a
phone or computer. Copy that link to a glasses web app shortcut in Meta AI.
The HTTPS address ends in `/companion-ui/hud`. Sign in on the glasses.
The HUD runs while its web app is open. It uses the existing gateway session
and conversation protocol. There is no room tracking or cross-app overlay.

- Pinch to open the controls, swipe to choose and pinch to select. On a
  computer, use the arrow keys and Enter. Tap the display area on a phone.
- **Message** uses the system text field for dictation, handwriting or typing.
  HUD subtitles, **Last reply** and read-aloud replies use dialogue without
  stage directions. The regular thread keeps the original message.
  Each caption follows the sentence playing through the speaker. Longer
  sentences advance in short pages during the voiced portions of the clip.
  With sound off, the pages advance at reading speed. Captions clear
  automatically. Choose **Last reply** and swipe through the
  pages to read it again. Open the regular app for approvals and history.
- **Headpat** sends a touch. **3D avatar** loads her model on demand if she
  has one, preferring the phone model and leaving the room out. Choose
  **Mini avatar** to release it. The lightweight portrait works without WebGL.
- **Talk** streams mic audio for transcription. **Camera** shows a preview
  and sends stills to the vision provider with messages and during speech.
  Both need confirmation. With the camera on, pinch twice to ask **What
  do you see?** with a fresh picture, or pinch, swipe left and select **Stop
  camera**. With both inputs on, pinch, swipe right and select **Stop both**.
  Finishing a sentence needs no gesture. The microphone stays on until stopped.
  You can also swipe to choose a single input. Hiding the HUD or losing its
  connection stops capture. It stays off until you start it again.

For testing capture on your own glasses, use software v131 or newer and enable
Developer Mode in Meta AI with a linked, verified Wearables developer account.
A regular shortcut alone cannot grant capture permissions. Availability also
depends on the browser and the gateway capabilities for the session. See
[Meta's web app guide](https://developers.meta.com/wearables/web-apps/) and
[camera and mic requirements](https://wearables.developer.meta.com/docs/develop/webapps/build/camera-and-mic/).

## Companion appearance and embodiment

A companion with an avatar appears automatically. Tap the person icon for
**Avatar** or the speech bubble for **Thread**. The menu opens Settings,
where you can switch companions, review requests and open Wishlist or
Diagnostics. On a phone, opening the keyboard frames her head and shoulders.
Closing it restores the camera angle and zoom. She listens, thinks and talks
with the conversation, and shows how she feels. Tap or stroke her head,
double-tap a cheek, or hold the body for a hug; drag to look around her, pinch or
scroll to come closer. The arrow, plus and minus keys do the same, and the
gestures are buttons for a keyboard or a screen reader.

**Full screen** leaves only her, her words and what one needs to talk. The controls
fade when nobody does anything for a few seconds and come back with a touch, a key
or a new message; an open text field and a running microphone stay. The same
button, Escape, or the browser's own gesture leads back. Safari on an iPhone gives
real full screen to videos only. There she fills the page, and a line says once how
to lose Safari's bars too: Share, then Add to Home Screen.

The app starts in the view that was used last on the device. The address
`/companion-ui/#avatar` opens it with her in sight.

Two buttons lie over the picture. **Framing** shows her from the shoulders up, as a
bust, down to the hips, down to the knees, or whole. **Room and light** has three
choices:

- **Room**: a bright apartment, a dark studio, or a picture of your own. The app
  redraws your picture, which also removes what a camera notes in its files, such as
  the place. It stays in this browser and is deleted when you sign out.
- **Light**: day, sunset, evening or night, for the room and for her.
- **Look**: *Anime* gives her soft painted shades, a bright edge and a sparkle in her
  eyes. *Natural* lights her materials like those of real things.

When she picks a room or a light herself, the app follows. The newest choice holds,
hers or yours.

Settings → Appearance changes what this device shows for the selected companion:

- **No avatar** keeps chat available with a name and initial.
- **Animated sprite** uses the expression, tool, and touch animation catalog.
  Choose a local sprite pack by selecting `manifest.json` and its four PNG
  sheets together. The importer checks the frozen animation layout, filenames,
  PNG structure, and pixel dimensions. Local files replace the default preview
  for that companion only.
- **3D model** shows her own avatar, or a self-contained `.vrm` or `.glb` file
  from this device in its place. VRM 0 and VRM 1 humanoids breathe, blink, look at
  you, speak and show feelings, also without motions of their own. So do plain GLB
  files with a human skeleton, such as those of Mixamo or Ready Player Me; any other
  can be looked at from all sides.
  [Bringing your own avatar](../docs/channels/embodiment-avatars.md) says how to set one up. Meshopt compression and WebP
  textures are supported; Draco, KTX2 and external resources are not. Invalid
  files show an actionable error.
- **Picture quality** is Auto, High, Light or Ultra. Auto picks the model and the
  effects that suit the device. Light asks the least of it, High adds
  [simulated clothes](#physics) to a plain picture, and Ultra draws everything there is. Each way the picture then finds its own
  measure: a computer that keeps up draws up to one and a half times as many points
  per side as the screen has, and a device that does not goes down in steps, first
  with fewer points and a coarser shadow, then without the glow around bright spots.

Her own model and motions stay on this device in IndexedDB, keyed by account,
companion and fingerprint. Each visit checks the authorized manifest first.
Only missing, changed or corrupt files need downloading. Sign-out clears the
store and switching accounts removes the previous account's files. If the
device clears or blocks storage, the app fetches the files as needed. Models
and sprite packs you choose locally stay in memory and are never uploaded.
Drawing pauses while the view is hidden, and reduced motion keeps
one pose and changes only her face. Without WebGL, or after an error, the sprite
and the text still work.

Every page that shows her acts out what she feels and does.

### The stage

`src/lib/embodiment/` draws her. It knows nothing about React, this app or its
build, so another page can use the same folder:

```ts
const { createEmbodimentStage, showAvatar } = await import('./lib/embodiment/index.js');
// onFramed hears how much of her is in the picture, also after somebody has moved the camera.
const stage = createEmbodimentStage(canvas, { quality: 'auto', onFailed: showText, onFramed: tellHer });
stage.setBackdrop('apartment'); // or 'studio', or 'picture' with a Blob
stage.setLight('evening');
stage.setLook('anime');
await showAvatar(stage, source, manifest, { signal });
stage.setTurn('talking');
stage.setSpeech(analyser); // a Web Audio AnalyserNode on what she says
stage.act(action); // an `embodiment.action` as the gateway sends it
stage.react(reaction); // her first answer to a touch on this screen; `onTouch` tells where she was touched
stage.dispose();
```

[Her body on a screen](../docs/channels/embodiment.md) describes the action, how
to receive it, and the files that `AvatarSource` fetches.

`protocol.ts` is the only file that reaches out of the folder, and `boundary.test.ts` keeps it so.
She lives in even steps of a sixtieth of a second; `between.ts` mixes the last two of them for each picture,
so she moves the same on every screen. [From stage to engine](../docs/channels/embodiment-engine.md)
says where this is going. [`packages/embodiment`](../packages/embodiment/README.md)
makes the folder an engine for pages without PSFN, with a sample figure. Hands, feet, hips and head can be
dragged and pinned there and in the lab (`posing=1`); the app has no button for it yet.

Motions are VRM animations (`.vrma`) and may be made on another body: each one is
raised or lowered until her own soles meet the floor. In a close view the picture
opens for a hand she lifts in a gesture.

`backdrop.ts` says what a room has to offer: a scene of its own, its floor at
height 0, and a way to mix two times of day. `light.ts` holds the lights that fall on
her for every room and time. The apartment in `room/` comes from one Blender script,
`scripts/build_apartment.py`, which models it and bakes its light; nothing in it is
from anybody else.

#### Touching her

| On her | Tap | Double tap | A finger that rests | Stroke |
| --- | --- | --- | --- | --- |
| head | `headpat` | | `headpat` | `petting` |
| forehead, cheek | `poke` | `kiss` | `hold` | `petting` |
| nose, chin, ear | `poke` | `kiss` | `petting` | `petting` |
| lips | a glance | `kiss` | `petting` | `petting` |
| tail, foot | `poke` | | `petting` | `petting` |
| shoulder, arm, hand, back, belly | `poke` | hand: `kiss` | `hold` | `petting` |
| chest, butt | `poke` | | `hug`, of her `body` | |
| body | a glance | | `hug` | |

The switch beside her turns a finger into a kiss: a tap is a quick one, and a finger that
stays or strokes a long one. Where nobody is kissed (chest, back, belly, butt, foot, body) it remains a
hand, and the mouse over her shows which of the two it is (`styles/touch-cursors.css`). A glance is no message. Dragging from her body, a shoulder, an arm, a hand, her
chest, back, belly, butt or a foot turns the view, unless the finger has lain still there first. Ears
and a tail can be touched only on a model that has them (`psfnCompanion` in the glTF
extras). Her first answer depends on the place, and grows warmer when a touch goes on.

`touch.ts` finds the place, `lib/touch-gestures.ts` makes gestures of fingers and
`lib/touch-reactions.ts` holds her first answers. She answers while the stroke goes on;
one message follows when she has been left alone for three seconds, also for several
touches in a row. In every quality the stage keeps
`Companion.hand`, the ray through the finger that took hold of her, up to date for each
frame, also where it has slid onto loose cloth or hair beside her. It is null once the
finger has let go. Her head leans into it, but not with reduced motion or in
a photo pose.

#### Hands, cheeks and eyelids

The motions open and close all fingers as one. `hands.ts` lets each of them live by itself: every few seconds a
hand comes to rest in another way, and now and then it ripples, stretches or rubs its fingers. A motion that forms the
hand on purpose, one that bends a finger by more than about 30 degrees, keeps its shape. Who holds her hand feels
it close. Nothing of this moves with reduced motion or in a photo pose.

`cheeks.ts` holds the blush and the heavy lids. Some feelings bring either by themselves, a touch may, and she can
ask for them with `embody`. Blink shapes often stop short of closed, so a model may say how far its own has to go
(glTF extras; without them the shape is used as it is):

```json
{ "psfnFace": { "schema": "psfn.face/1", "closed": 1.35, "sink": 0.0075 } }
```

`closed` (1 to 2) multiplies the shape, and `sink` (up to 0.01) is how many metres the eyes step back under the lids,
so that they do not show through.

#### Physics

In every quality, `contact/` keeps her arms, hands, fingers and hair out of her body. It measures
the outside of the figure once, clothes included, and moves only bones.

Loose cloth and soft tissue are simulated by a WebAssembly module (`physics/`, Rust) in a Web
Worker, which the light quality never loads. `chooseFeatures` in `hifi.ts` decides who begins with
what. Results come back in the resting pose, so the graphics card still moves them with the bones
of the picture it draws. Each loose point knows the skin it hangs over and is kept in front of it,
however she bends. When the simulation takes too long, it makes larger steps. If that does not
help, everything follows the bones, as it does with reduced motion or when the module fails.

`guessPlan` makes a plan of the spring bones an avatar brings
([what it looks for](../docs/channels/embodiment-avatars.md#springs-soft-parts-and-clothes)).
A model may describe its own physics in the glTF extras instead:

```json
{ "psfnPhysics": {
  "schema": "psfn.physics/1",
  "breeze": [0.25, 0, 0.35],
  "garments": [{ "material": "Skirt", "loose": [{ "bone": "hips", "from": 0, "to": 0.14 }], "settings": { "reach": 0.25 } }],
  "hair": [{ "material": "Hair", "free": [{ "bone": "head", "from": 0.02, "to": 0.09 }] }],
  "tissue": { "nodes": [41, 42], "settings": { "reach": 0.014 } },
  "springs": [41, 42, 57]
} }
```

Cloth gets loose between `from` and `to`, in metres below a humanoid bone (or along
`along`). With `nodes` in their place it is as loose as it hangs on those nodes. `hair` keeps its own
spring bones, but slides off skin and clothes instead of sinking in. `tissue` lists nodes whose skin is soft, with all that is worn over it. `springs`
are nodes whose spring bones the simulation replaces. A hand on her (`companion.hand`)
presses soft tissue, cloth and hair. `plan.ts` holds every setting.

`AVATAR_FOLDER=<folder with manifest.json> npm run lab` opens the stage with every choice
in the address, on port 18431. She can be touched there as in the app; the page shows the
words she would read, and sends nothing. `lab/add-physics.mjs` writes plans into copies of models,
`lab/capture.mjs` takes pictures and measures speed on the real graphics card, and
`lab/clipping.mjs` measures how deep hands, arms and hair get into her. After a change in `physics/src`, run
`npm run physics:build` (it needs Rust) and commit the module; `npm run physics:check`
says whether the two still belong together.

`index.ts` loads three.js, so import it lazily. `avatar-source.ts` does not: use it
to ask whether there is an avatar before loading anything else. A page with a
Content Security Policy needs `'wasm-unsafe-eval'` in `script-src` for the
Meshopt decoder and `blob:` in `connect-src` and `img-src` for the textures inside a model.

## Emotion Sprite Sheets

The floating companion sprite can render packed sprite-sheet art driven by the
runtime state model, falling back to the built-in CSS face whenever the sprite
manifest is missing or malformed (fail-visible, never blank).

- **Taxonomy** (`src/lib/sprites/taxonomy.ts`): the frozen id space — 16
  emotional bases x 2 crops (mini head / full-body avatar), 7 tool-activity
  domains x 3 phases (started/completed/failed), 3 touch reactions. This is the
  single source of truth shared by the generator, the manifest, the runtime
  catalog, and the tests.
- **Manifest** (`src/lib/sprites/manifest.ts`): `buildSpriteManifest()` is pure
  and deterministic and defines the consumer contract — sheets (grid geometry,
  lazy flag), entries (frame indices, fps, loop), and provenance. The runtime
  loads the serialized `public/sprites/manifest.json` and never regenerates it.
- **Catalog** (`src/lib/sprites/catalog.ts`): `resolveSpriteEntryId()` maps a
  runtime state to a manifest entry (priority: touch > tool > emotional base).
  This is the seam sprite v2 (bead 7ang.3) extends once the redacted
  `emotion.snapshot` and tool-domain signals land; the entry ids are
  art-agnostic.

### Placeholder art (committed default)

The committed sheets under `public/sprites/` are **programmatically generated
placeholder art** — flat-coloured, labelled frames, one per manifest frame,
with a `PLACEHOLDER` watermark and `placeholder: true` provenance on every sheet
and entry in the manifest. Nothing ships pretending to be final art.

Regenerate them with:

```bash
npm run sprites:generate
```

### Packing real art

Pack transparent full-body character PNGs into the same atlas with:

```bash
npm run sprites:pack -- --source <art dir> --map <mapping.json> --out <dir>
```

The mapping names one source PNG (relative to `--source`) per emotional base,
a square head crop in source pixels for the mini sprite, and an alpha floor
that drops faint background-extraction haze:

```json
{
  "expressions": { "neutral": "neutral.png", "happy": "happy.png" },
  "miniCrop": { "x": 292, "y": 0, "size": 440 },
  "alphaFloor": 16
}
```

Each mapped base fills both crops: the whole source canvas, contain-fit and
bottom-aligned, for the avatar sheet, and the head crop for the mini sheet.
Scaling is an area average in premultiplied alpha, so transparent edges stay
free of halos. Source images are static, so both idle frames of an expression
hold the same image. Unmapped expressions, tool loops, and touch reactions keep
their placeholder frames. Provenance stays per entry: a sheet keeps
`placeholder: true` while any of its entries does, and so does the manifest
while any sheet does. Before it writes anything, the packer checks every sheet's
pixel size against the grid, round-trips each placed frame, confirms that only
the avatar sheet is lazy, and enforces the 1.5MB budget.

The output directory is a complete local sprite pack: select its five files
under Settings → Appearance. `npm run sprites:generate` refuses to overwrite a manifest
that lists real-art entries. If packed art is ever committed under
`public/sprites/`, the committed-atlas tests in
`src/lib/sprites/render-sprites.test.ts` check its dimensions, budget, and
provenance.

## Container image

The repository includes an optional static web container. It serves the built
`dist/` tree only and holds no server logic.

- Image: `docker/companion-ui/Dockerfile` (multi-stage — builds this package,
  serves only `/companion-ui/` with a pinned `nginx-unprivileged` base on port
  8080 as uid 999).
- Build script: `docker/companion-ui/build-image.sh` (commit-tied tag; refuses
  dirty trees and floating tags).

Ingress, service, and network-policy configuration belongs in the consuming
deployment repository.

## Validation

Use these checks for this package:

```bash
npm run test
npm run test:browser
npm run typecheck
npm run lint
npm run build
npm audit --omit=dev
```

The browser gate runs full-app companion routing, appearance, playback, account
replacement, the legacy-root-worker-to-scoped-worker migration, and a
deterministic fake OAuth lifecycle in real Chromium. It proves fresh
connections across login and Partner switch, authority clearing on logout,
revocation and offline transitions, fleet/Garden/callback pages remain
uncontrolled, and cache keys, bodies, browser stores, URLs, and protocol frames
contain no authority secrets. It also verifies install, update, rollback, and
offline reloads. Install the pinned Playwright Chromium runtime once with
`npx playwright install chromium` when preparing a fresh test machine.

The full-app suite opens the Garden's Presence page as well, which shows her with
the same code. It is served from `../admin-ui`, whose packages have to be installed.

The full-app suite also runs in WebKit with `npm run test:browser -- --browser
webkit companion-application.spec.ts`. This is browser-engine validation; physical
iPhone/Android microphones, Bluetooth, and installation still need device checks.

For tracked repo work, the parent repository requires `npm run lint` before
closing the bead. Run that from the repo root:

```bash
cd ..
npm run lint
```

## Wire Protocol

Browser action frames have the exact top-level shape
`{schemaVersion, requestId, action, resource, body}`. The UI currently emits:

- `conversation.history`
- `conversation.interact`
- `conversation.interrupt`
- `conversation.touch`
- `shards.list`, `shards.history`, `shards.interact`, `shards.interrupt`
- `confirmations.resolve`

The authenticated gateway sends:

- one exact server-owned `session.ready` attachment presentation;
- exact correlated `result` frames for submitted actions;
- correlated `delta` frames while a typed reply is being written;
- capability-scoped conversation, approval, artifact, tool, and audio events;
- microphone readiness, chunk acknowledgements, and turn lifecycle frames.

Unknown, replayed, uncorrelated, discriminator-only, or structurally malformed
frames fail closed and close the socket. Action bodies reject browser-supplied
Partner, companion, device, place, session, channel, and credential
authority. Every event the gateway sends is validated as an exact structure.

## Current UI Surfaces

The primary screen is one continuous relationship thread. There are no
conversation lists, sidebars, top banners, or always-visible debug panels.

- Floating Activity button: opens the Activity / Events drawer.
- Floating Settings button: opens connection, audio, notification, companion,
  and advanced settings.
- Tiny connection indicator: shows the current connection state without
  becoming a header.
- Message thread: renders Partner and companion text messages, including live
  assistant draft streaming.
- Composer: one rounded surface with a plus button, multiline text input, mic
  control, and send button.
- Floating sprite: reflects high-level local state such as attentive, speaking,
  listening, thinking, tool-use, or error. Tapping her gives immediate local
  headpat feedback; taps are coalesced until three quiet seconds have passed and sent
  as one bounded typed interaction.
- Contextual toast layer: holds errors and approval/artifact cards
  above the composer.

Long replies preserve the reader’s scroll position while new text arrives. A
Jump to latest control returns to the newest message; paragraphs, fenced code,
safe web links, and Copy reply are supported. Approval cards remain reachable
when the full avatar view is open.

## Drawers And Diagnostics

Activity slides over the chat from the left. Settings slides over the chat from
the right. Neither drawer pushes the thread layout or resets its scroll
position. On small screens, drawers cover the full viewport.

Activity is the event-bus transparency surface. It is redacted and secondary by
design. It shows chronological events with filters for:

- All
- Messages
- Artifacts
- Approvals
- Voice
- Tools
- System
- Errors

Transcript content is not copied into raw diagnostics.

## Composer Controls

In **Thread** or **Avatar**, tap **+** and choose **Photos and videos** or
**Browse files**. In Avatar the eye opens live sharing and the keyboard at the
far right opens the text field. Both views share your draft. Add an optional
question and tap **Send**. The selection clears after sending or switching
accounts, companions or threads. The iPhone app can export a smaller copy
directly from Photos. With the [private converter](../docs/channels/companion-ui.md#chat-attachments)
enabled, both views can send original media up to 2 GiB in 8 MiB pieces for
automatic conversion. Your original stays unchanged.

Send up to four files, including one video. The prepared files must fit
within 16 MiB together, with 8 MiB per image. There is no clip duration
cutoff. Documents can be PDF, DOCX, XLSX, PPTX, or UTF-8 text, Markdown and
CSV (4 MiB per text file). Video understanding
requires a [video-capable model](../docs/channels/companion-ui.md#chat-attachments).
Local models and sprite packs are chosen separately in Appearance settings.

The microphone button starts Voice chat and sends spoken turns to the selected
companion automatically. Use the text composer to review a message before
sending it. There is no draft-only dictation mode.

Browser voice follows the gateway-owned contract, capability-gated and
fail-closed:

- She can be **shown** the computer's screen or a camera
  ([how](../docs/channels/companion-ui.md#showing-her-something)). The eye button in the
  view with her body and the attachment menu in the chat offer it. Wait for
  the preview and tap **What do you see?** to ask about a fresh picture.
  A still is queued just before sending text, at the start of
  speech and about every five seconds during continuous speech. The most
  recent still goes with the turn. **Picture queued** means the browser
  accepted the picture for sending. If capture or queuing fails, the
  preview says so and a typed draft stays put for retry.
- Spoken-reply **playback** is wired. When the negotiated session ceiling
  advertises the `streamed_audio` output capability, the speaker button asks for
  every reply to be read aloud; a microphone conversation is answered aloud
  either way. A browser without an audio device asks for no speech and says so
  when the button is pressed. The client reassembles the bracketed audio stream (`audio-init`
  text signal, base64 `audio` frames,
  `audio-end` text signal) into whole utterances, decodes them through Web
  Audio, and plays them back. The decoded amplitude drives v1 lipsync — the
  floating sprite's mouth opens on the companion's speech (amplitude only, no
  visemes). A server interrupt/pause or an assistant interruption stops playback
  (barge-in). Audio that arrives outside a bracket, malformed base64, or a reply
  over the size ceiling is dropped, never played. Sessions without the
  `streamed_audio` ceiling buffer no audio at all, so playback stays inert and
  text remains the source of truth.
- A socket without the server-owned `audio_output` ceiling receives no audio
  frames. Interrupt, pause, or authority loss stops in-flight Web Audio
  playback and closes both CSS and manifest-art mouth states.
- While a reply is being written and the composer is empty, Send turns into
  Stop generating, in every session. While a reply is being spoken it is Stop
  voice playback, for typed messages as well as microphone conversations.
  Sending replacement text stops the previous speech. Normal microphone turn
  completion allows its spoken reply to finish; interrupted late results cannot
  restart it. A synthesis failure stops audio and shows a notice while keeping
  the successful text reply and connection available.
- Outbound mic **capture** is wired only when the attached gateway session
  advertises both `microphone_pcm` and `final_transcript`. An explicit mic or
  avatar hands-free button gesture unlocks Web Audio and requests getUserMedia;
  an AudioWorklet box-filters microphone mono audio to PCM16 16 kHz and feeds
  bounded chunks into the existing same-origin gateway stream. The avatar view
  holds a screen wake lock while hands-free capture is active and releases the
  lock and microphone on exit. A lost connection holds the microphone for up to
  a minute for the same person and companion. Permission/device loss, and speech
  that cannot be transcribed, stop capture loudly and
  points back to the text composer. No browser frame supplies device, session,
  channel, or companion authority.

Approval and artifact UI is contextual only. It does not live as a permanent
section on the main page. Approval cards (approve/deny with an expiry
countdown and resolved state) and the artifact shelf render in the contextual
toast layer above the composer once the hub acks the matching capability; absent
that ack they stay fail-closed and empty. A picture on the shelf is an `<img>`
with its own address at the gateway, loaded when somebody opens it.
Tool-activity lifecycle events fold into the redacted Activity drawer.

The client side is wired against the pinned hub contract in:

- `psfn-framework-qa4`: approval request/decision messages
- `psfn-framework-3eh`: scoped artifact events and read access
