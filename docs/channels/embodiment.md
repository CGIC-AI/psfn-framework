# Her body on a screen

A companion can have a body: a 3D figure that a screen draws from private files.
The agent decides what the body does, the gateway delivers that and serves the
files, and a screen draws it. This page is the contract between the three. The
screens in this repository are the [Companion UI](companion-ui.md) and, with the
same code, the [Presence page of the Garden](../apps/garden.md#presence).

The names, types and addresses are in two files that browser code can import:
[`embodiment-action.ts`](../../src/shared/contracts/embodiment-action.ts) and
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
| `pose`, optional | `mood` (the full-body posture of the expression), `listening`, `thinking`, `idle` |
| `holdMs` | 500 to 30000 |
| `id`, `timestamp` | A UUID and an ISO time |

It never holds free text, a reason or a channel. Read it with
`parseEmbodimentAction`: it keeps these fields alone and throws on a wrong value.

**Reading it.** An `automatic` event sets her resting expression, which stays
until the next event; `holdMs` ends only its pose. A `chosen` event lies on top
for `holdMs`, then her body returns to the resting expression, or to `neutral`
before the first automatic event. The newest event replaces the one before it,
and a gesture plays once. A resting expression can last for minutes, so play it
in full during `holdMs` and more lightly after that. A screen that starts to
receive events gets her last `automatic` one again, with its own `id` but without
a pose and with the shortest hold: how she looks now, not what she did.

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
- Event stream (`GET /v1/companion/events`), which the Hub reads for its own
  devices: add `embodiment.v1` to the `caps` parameter.

Ask only while something can draw her, and stop while the page is in the
background: it is how her tool knows whether a screen can show her. For a message from a page that is connected directly and has
`embodiment.v1` right then, her prompt also says that the person sees her body
now and that she can wave or smile with `embody`, and the model gets that tool
directly instead of having to find it through `tool_search` and `execute`. A page
whose replies are read aloud (`speech.v1`) has her write words that can be spoken.

## What moves her

**She does**, with her tool `embody`. It is free, needs no confirmation and
exists on every capability tier. Every field is optional, but one must be given.
What she leaves out stays as it is. Her choice shows at once and holds for 6
seconds, or for 0.5 to 30 seconds as she likes. The result says whether a screen
that can show it is connected, and never claims that anyone looked. A movement
can be her whole answer: she then ends the turn with `response_control`, and the
page shows the movement and no message. What she did stays in the conversation,
so that a turn later she still knows that she waved, or that she answered with a
nod and no words. Her memory, her nightly review and the summaries of past
episodes read it too, marked `[body movement]`: a sentence like "I waved to you"
is then true for them and not an invention. After six movements in 30 seconds
she has to wait. Shards and subagents cannot move her.

**Her feelings do**, in between. After each turn, fixed rules pick an expression
for her emotional state; no model is asked. The labels of that state decide. If
none is clear, valence, arousal and dominance choose between joy, surprise,
sadness and anger. Her face changes at most every 12 seconds, and only for
another expression or a step of 0.2 in intensity. From an intensity of 0.8 her
whole body joins in (`pose: mood`). After 10 minutes without a reading she
returns to `neutral`. What she chose always wins until its hold ends. The rules
know 12 feelings; the other 15 show only when she chooses them. There is no
setting: the numbers are constants in `src/core/embodiment/`.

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
      "loop": true,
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
- `id` and the roles in `materialRoles` are lowercase names of up to 64
  characters. An `id` is unique in its list.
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

**Between her movements** she is never quite still, and no event is needed for
it. She breathes, tips her head, and a small smile comes and goes. Her ears flick
and turn, and prick up while somebody talks to her. Her tail swings with how she
feels. A looping motion gives way to the next one of its `kind` after two rounds,
and several motions of one gesture take turns. An `idle` motion with
`"loop": false` is something small that she does by herself after 9 to 24 quiet
seconds, such as stretching.

Somebody whose device asks for less motion sees none of this: she stands still,
and only her face changes.
