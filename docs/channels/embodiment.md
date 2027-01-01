# Her body on a screen

A companion can have a body: a 3D figure that a screen draws from private files.
The agent decides what the body does, the gateway delivers that and serves the
files, and a screen draws it. This page is the contract between the three. The
screens in this repository are the [Companion UI](companion-ui.md) and, with the
same code, the [Presence page of the Garden](../apps/garden.md#presence).

The names, types and addresses are in three files that browser code can import:
[`embodiment-action.ts`](../../src/shared/contracts/embodiment-action.ts),
[`companion-screen.ts`](../../src/shared/contracts/companion-screen.ts) and
[`avatar-manifest.ts`](../../src/shared/contracts/avatar-manifest.ts).

## The event

Everything her body does is one `embodiment.action`:

```json
{
  "id": "8c1f0a52-6d3b-4e0e-9a55-2f7d1c9b4e10",
  "provenance": "chosen",
  "expression": "amusement",
  "intensity": 0.7,
  "gesture": "laugh",
  "gaze": "partner",
  "holdMs": 6000,
  "timestamp": "2026-01-02T03:04:05.000Z"
}
```

| Field | Values |
| --- | --- |
| `provenance` | `chosen`: she did it with her tool. `automatic`: it follows from how she feels |
| `expression` | `neutral` or one of 27 feelings (`EMBODIMENT_EXPRESSIONS`) |
| `intensity` | 0 to 1, two decimals |
| `gesture`, optional | `wave`, `nod`, `head_shake`, `shrug`, `celebrate`, `reach`, `offer`, `thanks`, `laugh`, `startle` |
| `gaze`, optional | `partner`, `away`, `down`, `up`, `wander` |
| `pose`, optional | `mood` (the full-body posture of the expression, taken once), `listening`, `thinking`, `idle` |
| `ears`, optional | `up`, `back`, `flat`, `droop`, `twitch` |
| `tail`, optional | `sway`, `swish`, `wag`, `curl`, `up`, `low`, `still` |
| `motion`, optional | The `id` of a motion in [her avatar files](#her-avatar-files) |
| `backdrop`, optional | The picture behind her: `apartment`, `studio` |
| `light`, optional | The light of that picture: `day`, `sunset`, `evening`, `night` |
| `holdMs` | 500 to 30000 |
| `keepMs`, optional | 30001 to 3600000. There when she holds it longer than `holdMs` can say, which is 30000 then |
| `id`, `timestamp` | A UUID and an ISO time |

It never holds free text, a reason or a channel. Read it with
`parseEmbodimentAction`: it keeps these fields alone and throws on a wrong value.
A screen can be older than the gateway, so a new word never goes into a field
that exists. Whatever is new comes as a new optional field, and an old screen
drops that.

**Reading it.** An `automatic` event sets her resting expression, which stays
until the next event; `holdMs` ends only its pose. A `chosen` event lies on top
for `keepMs`, or for `holdMs` without it. Then her body returns to the resting
expression, or to `neutral` before the first automatic event. Count that time by
the clock, also while the screen draws nothing: no event says that a hold is
over. The newest event replaces the one before it, so an `automatic` one also
ends a hold: that is how she lets go. A gesture, a `twitch` and the posture of
`mood` happen once, and her face keeps the expression. A motion happens once too,
unless the manifest says that it loops: then it lasts as long as the hold. A
resting expression can last for minutes, so play it in full during `holdMs` and
more lightly after that.

`backdrop` and `light` do not end with the hold. They stay until she or the
person at the screen picks something else, and the newest pick wins.

**Starting late.** A screen that starts to receive events first gets what it
cannot know, each part with the `id` of the event it comes from:

1. her last `automatic` event, without a pose and with the shortest hold: how she
   looks now, not what she did;
2. her last backdrop and her last light. Two events, if she picked them at
   different times;
3. her newest `chosen` event. While she still holds it: with the time that is
   left, but without its gesture, its twitch and the posture of `mood`. A motion
   stays, because the gateway does not know which ones loop. If its file is still
   on the way, a looping one starts once it is there. When its time is over: with
   her resting expression and the shortest hold. It then says no more than that it
   has replaced whatever she held before, and the screen may still show that.

A screen that knows an `id` already ignores the event. So nothing happens twice
after a reconnect, and a backdrop that the person has picked in the meantime
stays. For that a page remembers, for each companion, the `id` of the last
backdrop and that of the last light it has followed. The gateway keeps all this
in memory: after a restart it knows nothing until she moves again.

**Receiving it.** The event takes the same path as `emotion.snapshot` and needs
the same telemetry scope, `emotion`, because it reveals the same thing. It goes
only to screens of the same companion. Unlike a snapshot it is not limited to
one conversation: she has one body, so everyone who may see her sees it move,
whoever she was talking to. A screen must also ask for the event, because a
client drops its connection on an event it does not know:

- Companion UI socket: put `embodiment.v1` into the `eventCapabilities` of
  `session.configure`, after `thread.history.v1` and before `speech.v1`. `session.ready` repeats it. The event arrives as
  `{"schemaVersion":1,"type":"event","event":{"type":"embodiment.action","data":{…}}}`.
  The page may send `session.configure` again at any time, with or without
  `embodiment.v1`.
- Event stream (`GET /v1/companion/events`), for a satellite that draws her
  itself: add `embodiment.v1` to the `caps` parameter. The Hub does not ask for
  it, because none of its devices draws these events.

Ask only while something can draw her, and stop while the page is in the
background: it is how her tool knows how many screens show her. A page that
vanishes without closing its socket still counts for up to 50 seconds, until the
gateway has [missed its answer to a ping](companion-ui.md#losing-the-connection).

## What she knows of the screen

When a message comes from a screen with her body on it, her context has the
section `[Your body on a screen]`, and the model gets the tool `embody` directly
instead of having to find it through `tool_search` and `execute`. Such a screen is

- a page that is connected directly and has `embodiment.v1` right then;
- a satellite with the capability `avatar`, `avatar_expression` or
  `avatar_action`. A turn in a [shared world](../eidoverse-hub-integration.md) is
  different: she has another body there, which she moves with her world tool.

The section is code and not a prompt layer, so it also reaches a companion who
has made her layers her own.

A page can say how it shows her, with a `screen` beside the `eventCapabilities`:
`{"form":"phone","shot":"half","backdrop":"apartment","light":"day","figure":"own","drawn":"moving"}`.

| Field | Values |
| --- | --- |
| `form` | `phone`, `tablet`, `computer`: a best guess |
| `shot` | How much of her is in the picture, from the top of her head down to the shoulders (`face`), the chest (`bust`), the hips (`half`), the knees (`knees`) or the feet (`full`) |
| `backdrop` | `apartment`, `studio`, or `picture` for one that the person put behind her |
| `light` | `day`, `sunset`, `evening`, `night` |
| `figure` | `own`: the avatar from [her files](#her-avatar-files). `file`: a model that the person opened, which has none of her motions |
| `drawn` | `moving`, or `still` for somebody who asked for less motion: only her face, the pose of her ears and tail, the backdrop and the light change then. A `twitch`, `sway`, `swish` or `wag` does not show |

All six have to be there, and nothing else: the gateway closes the socket
otherwise. An older gateway refuses any `screen`, so a page sends it only after
`session.ready` has listed the capability `avatar`, and only with
`embodiment.v1`. When nothing but the description changes, the page gets a new
`session.ready` and no event again. Every `session.configure` counts towards the
4,096 requests of a socket, so do not send one for each step of a zoom, but do
send it before the message it belongs to.

From this she learns

- where she is seen. A phone, a tablet or a computer travels with the person, so
  she does not know where they are unless they tell her. A satellite that is
  `static`, or whose place is known, stands there, and while she is on it she is
  in that room. One that is `mobile` or `portable` is not bound to a room;
- how much of her is in the picture, for example that nobody sees her tail;
- what is behind her: a picture, and not the place where she is;
- that her face follows her feelings by itself, what she can decide with `embody`
  instead, and the names of her motions;
- what of that does not show. A model from a file has at most her expression, her
  gaze, `nod` and `head_shake`, and some follow nothing at all, so she says there
  what she does. In a still picture nothing changes but what the table names, and
  she is told that the person asked for it.

A page without a `screen` gets the short form: the person sees her body now, and
she can wave or smile.

A satellite draws her in its own way, and one behind the Hub never receives
`embodiment.action`. There she learns where the device stands, that her face can
follow her feelings (only if the satellite has the scope `emotion`), and that
`embody` reaches only the screens that follow it. She gets no names of motions
there and is not told to answer with a movement alone, because nobody might ever
see it.

A page whose replies are read aloud (`speech.v1`) has her write words that can be
spoken.

## What moves her

**She does**, with her tool `embody`. It is free, needs no confirmation and
exists on every capability tier. Every field is optional, but one must be given.
What she leaves out stays as it is. Her choice shows at once and holds for 6
seconds, or for `hold_seconds`, from 0.5 seconds to an hour. A wave or another
light in between does not shorten what she holds already; only a time of its own
does. `hold_seconds: 0`, given alone, lets go of everything at once. A backdrop
or a light alone holds nothing: her face goes on following her feelings.

`motion` is the `id` of a motion in her avatar files, which are read at that
moment. Another name is refused, and she is told which ones there are. Her
context lists those that no other word brings. That leaves out the kinds `mood`,
`listening`, `thinking` and `talking`, an `idle` that loops, and a gesture that
is only called `gesture-<gesture>`, such as `gesture-wave`.

The result says how many screens that show her were connected, and never claims
that anyone looked or that every one of them can show this movement. It says
nothing else about them, because they can belong to other people than the one she
is talking to. A page that has not answered the gateway for 50 seconds does not
count.

She is asked to speak and move in one message, her words first. Whoever is with
her then hears or reads them while she writes, and the movement follows. Such a
message is her whole answer: the turn ends there and asks the model for nothing
more. It goes on when a movement was refused, when she used another tool as well,
and when she moved without a word.

A movement can also be her whole answer: she then ends the turn with
`response_control`, and the page shows the movement and no message. She is told
so only where everything she can do shows, so not with a model from a file or in
a still picture. What she did stays in the conversation, so that a turn later she still knows that she waved, or that
she answered with a nod and no words. Her memory, her nightly review and the
summaries of past episodes read it too, marked `[body movement]`: a sentence like
"I waved to you" is then true for them and not an invention. After six movements
in 30 seconds she has to wait, but she can always let go. Shards and subagents
cannot move her.

**Her feelings do**, in between. After each turn, fixed rules pick an expression
for her emotional state; no model is asked. The labels of that state decide. If
none is clear, valence, arousal and dominance choose between joy, surprise,
sadness and anger. Her face changes at most every 12 seconds, and only for
another expression or a step of 0.2 in intensity. From an intensity of 0.8 her
whole body joins in (`pose: mood`). After 10 minutes without a reading she
returns to `neutral`. What she chose always wins until its hold ends; then her
face shows at once what she feels by now. The rules know 12 feelings; the other
15 show only when she chooses them. There is no setting: the numbers are
constants in `src/core/embodiment/`.

The Garden's Telemetry page lists every movement live as
`agent.embodiment.action`, also while no screen is connected.

## Her avatar files

The files are private and never belong in this repository. An operator puts them
into a folder `avatar` in the companion's data root (`COMPANION_DATA_DIR`, or her
`companionDataDir` in a [fleet](../operator/multi-companion.md)). Its
`manifest.json` lists every file:

```json
{
  "schema": "psfn.avatar/1",
  "name": "Example figure",
  "models": [
    {
      "id": "desk",
      "file": "models/desk.vrm",
      "sha256": "1111111111111111111111111111111111111111111111111111111111111111",
      "bytes": 41231044,
      "deviceClass": "desktop",
      "materialRoles": { "Body Skin": "skin", "Hair": "hair" }
    },
    {
      "id": "pocket",
      "file": "models/pocket.vrm",
      "sha256": "2222222222222222222222222222222222222222222222222222222222222222",
      "bytes": 9120332,
      "deviceClass": "phone",
      "materialRoles": {}
    }
  ],
  "motions": [
    {
      "id": "breathing",
      "kind": "idle",
      "loop": true,
      "file": "motions/breathing.vrma",
      "sha256": "3333333333333333333333333333333333333333333333333333333333333333",
      "bytes": 204800
    },
    {
      "id": "quiet-joy",
      "kind": "mood",
      "expression": "joy",
      "loop": false,
      "file": "motions/quiet-joy.vrma",
      "sha256": "4444444444444444444444444444444444444444444444444444444444444444",
      "bytes": 187392
    },
    {
      "id": "small-wave",
      "kind": "gesture",
      "gesture": "wave",
      "loop": false,
      "file": "motions/small-wave.vrma",
      "sha256": "5555555555555555555555555555555555555555555555555555555555555555",
      "bytes": 90112
    }
  ]
}
```

- `deviceClass` is `desktop` or `phone`. `kind` is `idle`, `listening`,
  `thinking`, `talking`, `mood` (needs `expression`) or `gesture` (needs
  `gesture`).
- To group outfits under a model, use ids of the form
  `look--<model>--<outfit>--<deviceClass>`. For example,
  `look--painted--winter-coat--desktop` and `look--painted--winter-coat--phone`
  show **Painted → Winter coat** at either quality. Use lowercase letters, digits
  and single hyphens within each name. Match the suffix to the device class.
  An optional `outfit` label overrides the outfit wording (one line, 1 to 48
  characters without surrounding whitespace). An ordinary id with an outfit
  label adds clothing to the original model. Keep the original file first for
  each device class. The first outfit of each additional model is its default.
  All models share the motion library.
- `id` and the roles in `materialRoles` are lowercase names of up to 64
  characters. An `id` is unique in its list. She calls a motion by its `id`, so
  let it say what one sees: `slow-turn`, not `clip-07`.
- `file` is a plain relative name in the folder and ends in `.glb`, `.vrm` or
  `.vrma`. Symbolic links are refused, for a file and for every folder above it
  up to and including `avatar`.
- `sha256sum <file>` and `stat -c %s <file>` give `sha256` and `bytes`.
- A file has at most 64 MiB, the manifest 256 KiB.
- One unknown key or wrong value refuses the whole manifest.

To replace files, copy the new ones under new names, then move the new
`manifest.json` into place, and delete the old files last. No restart is needed.

### What a screen gets

| `GET` or `HEAD` | Answer |
| --- | --- |
| `/v1/companions/<companion id>/avatar/manifest.json` | The manifest without the `file` names. `Cache-Control: private, no-cache` with an `ETag` |
| `/v1/companions/<companion id>/avatar/files/<sha256>` | The file, as `model/gltf-binary`. `Cache-Control: private, max-age=31536000, immutable` with an `ETag` |

`avatarManifestPath` and `avatarFilePath` build these addresses, and
`AvatarManifest` is the type of the first answer. `parseAvatarManifest` is not
for a screen: it reads the operator's form, with the `file` names.

Everything else is the same `404 Not found`, whether the companion, the folder,
the file or the permission is missing. A screen that gets it for a file reads the
manifest again, because the operator may have replaced the file.

The caller is a page of the same origin whose browser is signed in to the fleet
with `companion.read` for this companion, or holds the `ADMIN_TOKEN` cookie that
`/fleet/login` sets. Guests get nothing. Without fleet auth the origin is
`COMPANION_UI_ORIGIN`; the cookie counts there too, but the gateway has no page
that sets it. A reverse proxy must send `/v1/companions/` to the gateway's API,
as the public chart does.

The gateway compares size and sha256 before it serves a file for the first time
and again after the file has changed. If something is wrong with the folder, a
caller who may see her gets the same 404 and the gateway logs
`Avatar request failed` with the reason, for example
`avatar file desk: its size is not the one in the manifest`.

The hashes catch incomplete and mixed-up copies. They do not stop anyone who can
write to the companion's data. The folder is part of that data, so every backup
holds a full copy of it.

## On the screens of this repository

The stage in `companion-ui/src/lib/embodiment/` draws her in the Companion UI and
on the Garden's Presence page.

**Framing.** Five buttons show her from the shoulders up, as a bust, down to the
hips, down to the knees, or whole. The active one also brings a camera back that
somebody has turned or moved. On a phone one button opens the five.

**Room and light.** She stands in a bright apartment or in a dark studio, by day, at
sunset, in the evening or at night. The Companion UI also takes a picture of the
person's own. She can choose a room and a light with `backdrop` and `light` in an
action. A page follows each of these choices once, by its action id, so the newest
choice holds, whether it is hers or the person's.

The Companion UI keeps the framing, the room, the light, the look and the picture
quality in the browser (`companion-ui.scene`), for the person who is signed in, and
deletes them when they sign out. A picture of their own lies in the browser's cache
storage (`companion-ui.picture`), is never sent anywhere, and goes at the same
moment. The Garden forgets these choices with the page.

**Model and outfit.** In Companion, open **Avatar → Wardrobe** (the shirt) to choose
a model and then its outfit. Each control appears when there are alternatives.
The previous look stays visible until the new file loads. The device remembers
the last successful choice per companion for the signed-in account and clears
it on sign-out. Changing quality keeps the matching model and outfit when
available. A local VRM can carry
the same surface roles as a packaged model in `material.extras.psfnMaterialRole`.
Roles listed in the manifest take precedence.

For softer directional shading in Anime mode, a model author can set
`material.extras.psfnShading` to `"portrait"` on individual glTF materials.
This keeps the gradients across cheeks, locks and fabric while preserving
painted edges and eye highlights. Natural mode and unmarked surfaces keep
their usual lighting.

To keep the iris visible in profile, use the `eye` role and set
`material.extras.psfnIrisRadius` to the radius in texture coordinates, greater
than zero and at most 0.4. Centre the disc at (0.5, 0.5) and leave sclera
around it out to 1.2 times the radius. The colour and roughness maps use the
same projection in Anime and Natural modes.

Give every primitive sharing this material a `_PSFN_IRIS` float VEC4 for each
vertex. XYZ is the position relative to the centre of a shallow ellipsoid,
divided componentwise by its radii. In the bind pose, +Y points up and +Z
faces the viewer. W holds the depth radius divided by the horizontal radius,
positive on the model’s left eye and negative on the right. The projection
follows the eye bone. Keep the original UVs for other viewers. Companion
uses them when the radius, colour map or vertex data is missing.

**Photo and Selfie.** In the app, open **Avatar → Room and light** (the lamp).
In Garden Presence, open **Photos**. Choose a starting frame.

| Mode | What you see |
| --- | --- |
| **Photo** | In the native iPhone app, pose her on a measured floor. In a browser, drag her over the rear camera preview. |
| **Selfie** | A closer portrait to one side of the front camera. Your view and the saved image use the same mirror effect. Use **AR settings → Swap sides** to switch places. |
| **Scene** | The current backdrop with no camera access. Change it under **AR settings**. In the app, use **Choose scene picture** there to pick a background from your device. |

For manual framing in Selfie, Scene or browser Photo, drag to move her and pinch to resize. With a mouse, drag and scroll.
With the canvas focused, use the arrow keys and + or −. The curved arrows
turn her in place. **Center** in **AR settings** restores the starting frame.

On a VRM avatar, **Pose** holds a portrait, head tilt, raised arms or one of
her gestures. Gestures appear as the avatar's motion files load. Choose a
gesture and drag **Moment** under **AR settings** to pick the exact instant.
She can still talk. Choose **Natural** to let her move freely again.
Unrigged models support placement and rotation only.

**Live AR on iPhone.** In the native app, open **Live AR** or **Photo** and
allow camera access. Move the phone slowly over a clear patch of floor. ARKit
uses the rear camera and, on supported devices, LiDAR. She appears automatically
when the app identifies a floor. Her size comes from the model's dimensions in
metres. The avatar and shutter wait if tracking is lost. Switching between
these two modes keeps the same placement. Returning to Live AR releases a held pose.

Tap another spot on the detected floor to have her walk there. Speech, gestures
and touch reactions continue. The controls fade after four seconds. Tap once
to bring them back without moving her. The bottom arrows turn her 30° in place.
**Face me** turns her toward you. With reduced motion she moves directly to each spot.

**Browser overlay.** The browser's **Overlay** estimates a level plane for
walking. **AR settings → Follow phone** follows the angle of the phone with
motion permission. The browser cannot measure floor height in this preview.
For a tracked still pose in Safari, use **Floor placement** below.

**Capture.** Tap the camera button at bottom right to take a photo without
the controls or chat. In the native app, the red button at bottom left starts
and stops video. Give the app permission to add to Photos once. Photos save
automatically on capture, and videos save when recording ends. In a browser
the shutter starts a JPEG download. Tap the thumbnail to share or download
again. The browser keeps the latest eight shots until the camera session closes.

Starting a camera mode stops camera and screen sharing in chat. The preview
and captures stay on the device. The top-left × or leaving the view stops
the camera. You can start sharing again separately.

**Still pose on iPhone.** In Safari, open **Room and light** in the 3D view (or the room
controls in Garden Presence). Open **Floor placement**. On a VRM avatar you
can choose a pose and adjust a gesture's **Moment** before exporting.
Choose **Prepare AR pose**, then **Place on floor**.
In Apple's AR Quick Look, select **AR** and move the phone slowly over a clear
patch of floor. Aim away from tables, which are horizontal surfaces too. The
preview holds the current pose at the model's size, with its lowest visible
geometry on the surface. Close it to return to the live view or **Refresh pose**
to capture a new pose. The browser creates the USDZ locally and releases it
when the pose changes or the stage closes. No camera feed is shared.

**XR passthrough.** On HTTPS in a browser that supports immersive WebXR AR,
open **Room and light** in the Companion UI or use the room controls in Garden
Presence. Choose **XR passthrough** and grant the headset permission. She stands
on the tracked floor two metres ahead. Look in a new direction and use the
headset's select action to place her there again. Use the headset's exit control
or **Exit XR** to return to the usual camera and backdrop.

The session needs floor tracking and video passthrough. The headset combines the
room with the avatar. The page never requests camera frames or sends the room
to the companion. Starting XR is a local choice each time.

**Between her movements** she is never quite still, and no event is needed for
it. She breathes, tips her head, and a small smile comes and goes. Her ears flick
and follow a glance, most visibly when she is curious. Listening perks them up
unless her expression holds them down. Curiosity brings a quicker flick of
the tail tip and grief a slower sweep. A startle shows sooner than grief, the
eyes lead a smile, and the lids open slowly in relief. The stage reads the
same expression and intensity for all of these movements. Explicit ear and
tail poses take priority. A looping motion gives way to the next one of its `kind` after two rounds,
and several motions of one gesture take turns. An `idle` motion with
`"loop": false` is something small that she does by herself after 9 to 24 quiet
seconds, such as stretching.

Somebody whose device asks for less motion, or who has switched the animation off
in the Companion UI, sees none of this. She stands still, and only her face, ears
and tail, the backdrop and the light change. The page says so with `drawn`, also
when that changes while it is open.
