---
type: concept
title: Companion UI
description: The Companion UI (companion-ui/) — a standalone mobile-first PWA for chatting with the companion through the gateway — covering the canonical /companion-ui/companions/<uuid>/ws websocket path, the two upgrade admissions (signed-in browser, operator key), a person's durable thread, the gateway action broker with signed child-assertion dispatch, approvals, PCM audio ingress, and how the fleet SSO router serves the app.
tags: [companion-ui, pwa, websocket, fleet-auth, action-broker, request-capability, approvals, audio-ingress, service-worker, fail-closed, gateway]
verified:
  - by: openwiki/0.4.3
    at: 2026-08-28T13:30:04.287Z
sources:
  - id: openwiki-source-e153c073eac50c68d597ba4f
    resource: repo://companion-ui/e2e/fleet-auth-flow.spec.ts
  - id: openwiki-source-7b9938e0506249713b62617f
    resource: repo://companion-ui/package.json
  - id: openwiki-source-e84630d64d1a3be9f109d745
    resource: repo://companion-ui/README.md
  - id: openwiki-source-c01ee5b295bd4055b2c12e77
    resource: repo://companion-ui/service-worker/sw.js
  - id: openwiki-source-b58265a0aacf049142127e21
    resource: repo://companion-ui/src/lib/api/gateway-client.ts
  - id: openwiki-source-a3a584d104cf36bf22073b90
    resource: repo://companion-ui/src/lib/api/gateway-protocol.ts
  - id: openwiki-source-6e2342755e885cbf1f5f3d5d
    resource: repo://companion-ui/src/lib/approvals.ts
  - id: openwiki-source-0232e609f92a2b46da1a3a51
    resource: repo://companion-ui/src/lib/fleet-roster.ts
  - id: openwiki-source-3d4ee956b455b8e15c4864a2
    resource: repo://companion-ui/src/lib/fleet-session.ts
  - id: openwiki-source-00c52087848e2ae619667f30
    resource: repo://companion-ui/src/lib/service-worker-updates.ts
  - id: openwiki-source-607de990495e5f5175fe669e
    resource: repo://companion-ui/src/main.tsx
  - id: openwiki-source-aa683c2b3cb678e916d8e89f
    resource: repo://companion-ui/src/ui/App.tsx
  - id: openwiki-source-f5a3a0f61f76e94c7eb1a131
    resource: repo://companion-ui/src/ui/config.ts
  - id: openwiki-source-42478e8e430983ef03423e6b
    resource: repo://companion-ui/vite/companion-service-worker.ts
  - id: openwiki-source-003ffc81d0856f7e06266029
    resource: repo://docker/companion-ui/Dockerfile
  - id: openwiki-source-324779d8e5f48d3a47d3eeee
    resource: repo://src/app/gateway/api-surface.ts
  - id: openwiki-source-fc09e137474c52ad7508eaba
    resource: repo://src/boundary/fleet-auth/companion-ui-action.ts
  - id: openwiki-source-2e8e46fa749323aebf39cb5e
    resource: repo://src/boundary/fleet-auth/hub-device-ingress.ts
  - id: openwiki-source-5f2c294e518c096b6e15ced3
    resource: repo://src/boundary/gateway/companion-ui-action-broker.test.ts
  - id: openwiki-source-f5f0a66ed963463933ab6ac2
    resource: repo://src/boundary/gateway/companion-ui-action-broker.ts
  - id: openwiki-source-b3fb3f9da607873651cf1b13
    resource: repo://src/boundary/gateway/companion-ui-approvals.test.ts
  - id: openwiki-source-96df9f4ba990c2a35a27de58
    resource: repo://src/boundary/gateway/companion-ui-approvals.ts
  - id: openwiki-source-54c9345abb4e66997b1c46c6
    resource: repo://src/boundary/gateway/companion-ui-audio-ingress.test.ts
  - id: openwiki-source-32e4ad14f3f9dbd12b884750
    resource: repo://src/boundary/gateway/companion-ui-audio-ingress.ts
  - id: openwiki-source-abc8985042d6d63141da5c47
    resource: repo://src/boundary/gateway/companion-ui-websocket-path.ts
  - id: openwiki-source-679200a7a38bdec5cf657850
    resource: repo://src/boundary/gateway/fleet-portal-projection.ts
  - id: openwiki-source-a882a3f9e563ade2fce7c96e
    resource: repo://src/boundary/gateway/fleet-sso-router.ts
  - id: openwiki-source-e1d26b64488f4fe84499b95c
    resource: repo://src/boundary/gateway/server.ts
  - id: openwiki-source-e851b0cc59385c2658e6261b
    resource: repo://src/channels/api/companion-ui-audio-socket.ts
  - id: openwiki-source-c3fe53d07ecdfe41af6b8110
    resource: repo://src/channels/api/companion-ui-websocket.test.ts
  - id: openwiki-source-df2cacee734aeef69a152497
    resource: repo://src/channels/api/companion-ui-websocket.ts
  - id: openwiki-source-662226292d1a50d081e123ec
    resource: repo://src/channels/api/gateway-runtime.ts
  - id: openwiki-source-509eb5dec6012429f2ce2db6
    resource: repo://src/channels/api/server/fleet-auth-routes.ts
  - id: openwiki-source-6d0fda34652d6bf6ea8b5b20
    resource: repo://src/channels/backplane/config.ts
  - id: openwiki-source-9aaf49e804a211adccbeddda
    resource: repo://src/shared/contracts/channel-types.ts
  - id: openwiki-source-82553fd7263744941975c794
    resource: repo://src/shared/contracts/companion-ui-audio.ts
generated: { by: "openwiki/0.4.3", at: "2026-08-28T13:30:04.287Z" }
---

# Companion UI

The **Companion UI** (`companion-ui/`) is a standalone, mobile-first PWA for
companion chat. It renders the relational chat surface plus presence and
operational state, and all realtime traffic flows through the gateway-owned
Companion UI WebSocket protocol. A browser speaks that protocol straight to
the gateway; a Satellite Hub serves devices, never browsers. The app runs
no PSFN server logic, owns no memory or identity, and never calls PSFN core or
`/api/admin/*` endpoints directly. The package deliberately stays standalone;
`companion-ui/src/lib/protocol/` is its strict parser for the events the gateway
sends.

## Channel position

`companion-ui` is a **first-class named channel type**, not a header-claimable
adapter channel. Browser turns that reach the runtime via the Companion UI
WebSocket enter the agent as ordinary inbound turns of channel type
`companion-ui`, authenticated server-side by the signed-in browser session
(never by a client-supplied `X-PSFN-Channel-Type` header). The turns of an
enrolled Hub device, which arrive through `/v1/chat/completions`, have the same
channel type. A Discord-SSO'd human lands bound to their
canonical contact through the attachment's contact binding. The channel has
`scheduledContinuity: false` and `liveWakeup: true` in the channel policy
table, and the backplane always builds the `companion-ui` channel profile so
the runtime can source server-authored turns.

### One thread per person and companion

A signed-in person's own browser talks on a durable thread:

```text
companion-ui-thread:<sha256 hex of "companion-ui-thread.v1" NUL companionId NUL principalId>
```

`companionUiThreadChannelId`
(`src/shared/contracts/browser-session-attachment.ts`) is the only derivation.
The gateway builds the attachment with it, and the agent recomputes it from the
signed authority and refuses an attachment that names another channel. Nothing
a browser sends can name or influence it. The same person therefore finds the
same conversation again after a reload and from any other browser or device,
and another person never does.

The thread is always private: the turn says so, and the id alone classifies as
private too (`src/system/trust/policy.ts`), so recall, memories and reports
that only see the channel id treat it the same way. Unlike for other channels,
no operator label or trust-policy override can change that; a label for the
thread still sets its contact tracking and delivery style. The
`companionUi.channelPrivacy` label in `channels.json` applies to the turns of
Hub devices only. Those have no such thread: their channel, `hub-device:<hex>`,
lasts as long as the device's connection to its Hub.

The thread belongs to the contact that the sign-in is bound to. With the first
message the app becomes [an identity of that
contact](../faculties/contacts.md#the-app-and-private-messages-of-one-person). Once
the owner has marked a second identity of the contact as "Cross-channel capable",
for example the Discord account, the thread and the person's private messages there
are [one conversation](../runtime/session.md#6-channel-bonding) for the companion.
A signed-in page can read the original turns from that thread and its verified,
bonded Discord direct messages in chronological order. A room, another account
or an unverified link cannot supply messages. The page refreshes history when
it connects. There is no second model turn for a copied message.

In Garden's `channels.json` editor, set `companionUi.mirrorToOwnerDiscordFor`
to one companion's UUID and restart that agent to send the owner's completed
app and HUD exchanges to their existing one-to-one Discord DM. Remove the setting
and restart to turn it off.
It defaults to off. The recipient has to match the signed-in Discord subject and
the same bonded contact. Copies are best effort and do not include camera frames,
voice recordings or touch events. They do include the text of questions and answers.
Replies continue on the original page even when delivery to Discord fails.

A sign-in that is linked to no contact here, or whose app identity belongs to another
contact, gets no reply. The page says that the account is not linked to a contact and
that the owner of the installation can repair it, and the operator is told once.

## How the gateway serves the UI

The app is served on the canonical same-origin HTTPS path `/companion-ui/`.
There is no build-time Hub URL and no editable Hub, device, session, channel,
or credential field in the browser — the browser has no
deployment-authority configuration.

- The **`GatewayFleetSsoRouter`** matches the `/companion-ui` prefix
  (`COMPANION_UI_PREFIX`) for GET/HEAD requests. An unauthenticated navigation
  receives the fleet login landing page; an authenticated request is first
  authorized with a `companion.read` action against the bound companion and
  then proxied to the internal Companion UI upstream (an exact `http:` origin
  bound to a registered companion) via `serveCompanionUi`, which requires a
  zero-length body and pipes the upstream response.
- The app reads fleet session state from `/v1/fleet-auth/session/status`
  (`FleetAuthHttpRoutes`), which returns `signed_out` or `signed_in` plus the
  exact server-issued `websocketPath` (`/companion-ui/companions/<uuid>/ws`).
  There are no guests: `guestMode` in the answer is always `disabled`.
- The WebSocket upgrade itself is not proxied by the router: the
  `CompanionUiWebSocketAdapter` inside the gateway-hosted API server owns the
  `/companion-ui/companions/<uuid>/ws` upgrade path.
- The fleet portal roster projection also emits each companion's canonical
  `websocketPath` via `compileCompanionUiWebSocketPath`, and the client's
  roster parser (`fleet-roster.ts`) requires the path to equal exactly
  `/companion-ui/companions/${companionId}/ws`.

```mermaid
sequenceDiagram
  participant B as "Browser PWA"
  participant R as "Fleet SSO router"
  participant S as "session status API"
  participant W as "WebSocket adapter"
  participant A as "Action broker"
  participant D as "Gateway dispatch"
  B->>R: GET /companion-ui/ (same-origin HTTPS)
  R->>R: resolve session cookie and companion.read authority
  R->>D: proxy to companion-ui upstream
  B->>S: GET /v1/fleet-auth/session/status
  S-->>B: signed_in with websocketPath
  B->>W: WS upgrade with exact server-issued path and session cookie
  W->>W: strict metadata checks (host, origin, one cookie, no claims)
  W->>A: admitBrowserSession for this companion
  A-->>W: BrowserSessionAttachmentSnapshot and capability ceiling
  W-->>B: session.ready with device and capability ceiling
  B->>W: action frame with schemaVersion, requestId, action, resource, body
  W->>A: broker execute with session token and attachment
  A->>A: resolve authority again, exact attachment match, sign operator parent, child exchange
  A->>D: dispatch child assertion plus attachment
  D-->>W: result
  W-->>B: correlated result frame
```

*A signed-in browser. Every action crosses the same admission, authorization,
signed capability, and dispatch path; the browser never supplies authority.*

## The WebSocket path

`compileCompanionUiWebSocketPath` (`src/boundary/gateway/companion-ui-websocket-path.ts`)
is the canonical builder for the one Companion UI WebSocket path a browser may
open for a companion: `/companion-ui/companions/<uuid>/ws`, requiring an
RFC-4122 companion id. The active companion is expressed **only** by which of
these URLs the client opens — never by a header, body, or cookie — and the
builder mirrors the server-side matcher in the adapter (`PATH_PATTERN`). The
path is not tied to the signed-in companion, so the app may open any
authorized companion's stream from the roster.

## Upgrade admission

`CompanionUiWebSocketAdapter.handleUpgrade` only claims paths under
`/companion-ui/`; anything else falls through to the rest of the server. The
credential on the upgrade decides which of two admissions it asks for:

| Admission | Credential | Speaks for |
| --- | --- | --- |
| Browser session | a `__Host-psfn_session` cookie and no `Authorization` | the signed-in person |
| Operator key | an `ADMIN_TOKEN` / `API_KEY` bearer, or `ADMIN_TOKEN` in the `psfn_token` cookie | the key |

A satellite key is neither, so a Hub cannot open this socket for anybody.

Both are fail-closed and need exactly one `Host` and one `Origin`, both
exactly canonical, no `Sec-WebSocket-Protocol`, and none of the forbidden
browser authority headers (a closed set of identity, channel, action and
request-capability headers). Any violation rejects the upgrade with `403`.
Server shutdown closes open sockets with `1012`.

### Browser session

The upgrade carries the session cookie and nothing that could speak for
somebody else: no `Authorization`, no `x-psfn-*` and no `x-identity-claim-*`
header, and one `Cookie` header with one session cookie in it.
`GatewayCompanionUiActionBroker.admitBrowserSession` resolves the person's
`companion.read` authority for this companion before the upgrade completes.
Without it there is no socket, and there are no guests. An authority store that
cannot answer is logged and answered `503`.

A reverse proxy that asserts client certificates (`x-psfn-client-cert-*`, see
[Certificates](../operator/certificates.md)) must add those headers to
satellite requests only: on a browser's upgrade they are a foreign authority
claim, and the upgrade is refused.

- **Attachment** — a `BrowserSessionAttachmentSnapshot`: a device actor of
  kind `browser_session` (the session record and a connection id made by the
  gateway), the human with contact binding and operator grant, and the
  [thread](#one-thread-per-person-and-companion). No enrolment is invented and
  no satellite identity borrowed, so it never passes where a Hub device is
  required, such as the device ingress of `/v1/chat/completions`.
- **Ceiling** — `companionUiDeviceFreeCeiling`: `text`, `vision`,
  `image_upload`, `touch`, `avatar` (this gateway takes a
  [description of the screen](embodiment.md#what-she-knows-of-the-screen)), plus
  `audio_input` and `speech_to_text` where the gateway composes speech
  recognition, and `audio_output` where [she has a voice](#speaking-with-her). Of
  the telemetry scopes `status`, `approvals`, `artifacts`, `tool_activity` and
  `emotion` the person gets those their role may read.
- **Continuous authority** — the broker resolves the person again for every
  frame. The 5-second poll and a check before each pushed event cover a quiet
  socket. The audit log records the admission, every frame and every refusal,
  not the checks that change nothing. Sign-out, revocation, a changed role or a
  removed companion closes it with `4401 authority changed`, and so does a poll
  that is still unanswered when the next one is due. Renewing the session
  replaces the session, so it closes the socket as well; see [Losing the
  connection](#losing-the-connection).
- **Events** — approvals of the companion and the movements of [her
  body](embodiment.md), and otherwise only what happens on the person's own
  thread. [The pictures](#pictures-she-made) they can open are those made there.
- **Shards** — none. A live shard has one conversation, and everybody who
  reaches the shard reads all of it: whoever holds an operator key.
  `shards.list` is therefore empty for a signed-in browser (the app asks on
  every connect), and `shards.history`,
  `shards.interact` and `shards.interrupt` are denied, by the gateway and again
  by the agent.

### Key path (no SSO)

Fleet auth adds the session path above; it is never a precondition (operator
rule, S13). The same `/companion-ui/companions/<uuid>/ws` upgrade also admits
an **operator key session**: `Authorization: Bearer <ADMIN_TOKEN>` or
`<API_KEY>` with the same strict `Host`/`Origin` metadata and nothing else — no
cookie, no `x-psfn-*` and no `x-identity-claim-*` header. A browser cannot set
`Authorization` on a WebSocket, so it is admitted with `ADMIN_TOKEN` in the
HttpOnly `psfn_token` cookie that the sign-in page sets. The app has a sign-in
page of its own, `/fleet/login/companion-ui`, which returns to the app.
The [glasses HUD](../../companion-ui/README.md#meta-ray-ban-display-with-neural-band)
uses `/fleet/login/companion-hud` to return to `/companion-ui/hud`.
The portal uses `/fleet/login`. A key that borrows any of those claims is
rejected, and operator keys must be distinct from satellite keys. The socket's
origin is pinned to the fleet canonical origin when fleet auth is configured,
otherwise to `COMPANION_UI_ORIGIN` (one exact HTTPS origin, or HTTP on a
loopback host, the same transport policy as the key-authenticated REST API on
that listener). Without either the socket is not composed and the gateway logs
why.

A key session has no attachment and no fleet authorization context, so it is
served by the **operator action broker** instead of the signed child-assertion
broker: `session.ready` reports device `operator-key`, the same device-free
ceiling as a signed-in browser and every relay telemetry scope. Frames dispatch
with the key principal exactly as the REST API does:
`conversation.interact`/`audio`/`touch` become an `api` channel turn for that
principal (not a `companion-ui` channel turn — that classification comes from
an attachment), `confirmations.*` use the gateway confirmation queue,
`conversation.status`, `conversation.interrupt` and
`tool_activity.subscribe` work as for any other session, and
`shards.list`/`history`/`interact` go to the
agent's key-authenticated shard route (`api.companion-ui.key-shard.action`):
the agent accepts only an unscoped `api_key` principal, re-applies the key
ceiling to the exact raw frame, and speaks to the shard as that key principal
(no contact binding, no attachment). `shards.interrupt` requires
`audio_output`, so it works where she has a voice.

```mermaid
flowchart TD
  M["socket message"] --> BIN{"binary?"}
  BIN -- yes --> AC{"configured and audio socket?"}
  AC -- no --> C1["close 4403 audio stream not ready"]
  AC -- yes --> P["parse PSZA audio chunk"]
  P -- invalid --> C2["close 4403 invalid audio frame"]
  P -- valid --> W["write PCM with sequence and backpressure checks"]
  BIN -- no --> CFG{"session.configure?"}
  CFG -- yes --> CF["validate it"]
  CF -- invalid --> DENY["send denied result and close 4403"]
  CF -- valid --> RD["send session.ready"]
  CFG -- "no, and none came before" --> DENY
  CFG -- no --> CT["try audio control frame"]
  CT -- control --> CH["handle audio control"]
  CT -- action --> PA["parse action frame"]
  PA -- invalid --> DENY
  PA -- valid --> RID{"request id seen or at limit?"}
  RID -- yes --> DENY
  RID -- no --> ACT["refresh authority and dispatch"]
  ACT -- ok --> RES["send correlated result frame"]
  ACT -- error --> DENY
```

*Unknown, replayed, uncorrelated, discriminator-only, or structurally
malformed frames fail closed: the adapter sends one `ok: false` result with
`error.code = denied` and closes the socket. A frame that was admitted and
then failed inside its dispatcher for a reason other than a typed refusal
(provider outage, preview crash) is reported as `error.code =
internal_error` instead. A turn that its own socket interrupted ends as
`error.code = cancelled`; that is an ordinary outcome and the socket stays
open. So it does for `error.code = contact_unlinked`, the refusal of a sign-in
without a contact, which a new connection would not change. A spoken turn has no
`requestId`, so its refusal carries an empty one. Once the frame's `requestId` was reserved the
failure echoes it (otherwise `requestId: ''`), the gateway logs the error
with that request id, and no error text reaches the browser.*

## Wire protocol

Browser frames have the exact top-level shape
`{schemaVersion: 1, requestId, action, resource, body}`. The first frame on a
fresh socket must be `session.configure` with `eventCapabilities`: first
`approvals.v2`, then any of `reply.deltas.v1` (typed replies arrive piece by
piece), `thread.history.v1` (the browser may read its thread),
`embodiment.v1` (the browser draws [her body](embodiment.md)), `speech.v1`
(the browser wants to hear her replies) and `contact.unlinked.v1` (the browser
knows the failure `contact_unlinked`; any other gets `internal_error` and a closed
socket instead), each at most once and in this order.
After it, a page may also send `session.sight` with
[what it shows her](#showing-her-something).
With `embodiment.v1`, and once `session.ready` has listed `avatar`, the frame may
also have a `screen` that says
[how the browser draws her](embodiment.md#what-she-knows-of-the-screen).
The server answers with a `session.ready` frame. The page may configure again at
any time, as it does when it starts or stops drawing her, draws her in another
way, or starts or stops reading her replies aloud; each one is answered in the
same way and replaces the one before. Each also counts, like every action, towards
the 4,096 requests of one socket.
`session.ready` carries the server-owned device (`browser` or `operator-key`),
the advertised capability ceiling, telemetry scopes, and the granted event
capabilities. `speech.v1` is granted only with `audio_output` in the ceiling.
The authenticated gateway sends only:

- one exact server-owned `session.ready` for each `session.configure`;
- one exact correlated `result` for each action;
- correlated `delta` frames with the text of a typed reply that is still being
  written, where they were negotiated;
- `event` frames for subscribed companion events (approval lifecycle, artifact
  creation, tool activity, emotion snapshots, and with `embodiment.v1` the
  [movements of her body](./embodiment.md)) filtered to the negotiated
  telemetry scopes;
- audio stream control frames (`audio.ready`, `audio.ack`, `audio.turn.*`,
  `audio.stopped`, `audio.failed`) when the audio ingress is active;
- her voice, as `event` frames, where `speech.v1` was granted.

The client parses every one of these strictly (`gateway-protocol.ts`):
`parseAttachmentReady` requires exact keys, a bounded device/place label, and
capability values drawn from closed registry sets; `parseGatewayResult`
accepts only an empty or well-formed `requestId` with `error.code` `denied`,
`internal_error`, `cancelled` or `contact_unlinked` for failures and exact keys for
success;
`parseGatewayEvent` re-validates the embedded relay event through the strict
event parser and additionally requires the v2 approval fields when the event is
`approval.requested`.

## The action contract

The contract lives in `src/boundary/fleet-auth/companion-ui-action.ts` and is
shared by the gateway, the request-capability classifier, and the adapter:

- **Resources** — the closed `COMPANION_UI_ACTION_RESOURCES` set:
  `conversation.status`, `conversation.history`, `conversation.interact`,
  `conversation.interrupt`, `conversation.touch`, `conversation.audio`,
  `shards.list`, `shards.history`, `shards.interact`, `shards.interrupt`,
  `confirmations.list`, `confirmations.resolve`, `artifact.preview`,
  `tool_activity.subscribe`.
- **Action mapping** — `RESOURCE_ACTION` maps each resource to a fleet action
  (`companion.read`, `companion.interact`, `confirmations.read`,
  `confirmations.resolve`, `artifacts.read`, `tool_activity.read`); the frame's
  `action` must equal the mapping or the frame is denied.
- **Physical ceiling** — `RESOURCE_PHYSICAL_CEILING` declares the satellite
  capabilities and telemetry scopes each resource requires (e.g.
  `conversation.interact` needs `text` and also `image_upload` when files
  are present. `conversation.audio` needs
  `audio_input` + `speech_to_text`; `confirmations.*` needs the `approvals`
  telemetry scope). `compileCompanionUiAction` intersects the server-resolved
  ceiling and denies with `physical_capability_denied` when a resource
  exceeds it.
- **Stopping a reply** — `conversation.interrupt` needs `text`, exactly what
  starting the reply needed. That grants nothing new, because a socket can only
  end a turn it started itself and learns nothing by doing so. It also ends her
  voice. `shards.interrupt` requires `audio_output`. `audio.interrupt` is not an
  action frame and meets no ceiling of its own: it ends her voice and the reply
  to what a microphone stream of this socket said, also after that microphone
  went off, and opening the stream needed `audio_input` and `speech_to_text`.
- **Authority rejection** — `rejectAuthorityFields` walks the entire body and
  denies with `authority_forbidden` if any key (case- and
  separator-normalized) matches the forbidden set: `assertion`, `audience`,
  `capability`, `channel`, `companion`, `contact`, `device`, `enrollment`,
  `human`, `identity`, `place`, `principal`, `provider`, `requestcapability`,
  `session`, `trusted`, `trustlevel`, `user`, and their variants.
- **Bounds** — `COMPANION_UI_PROTOCOL_LIMITS`: 1 MiB per frame excluding
  validated inline attachment data, 65 536 text
  characters, 200 artifact-id characters; request ids and artifact ids match
  bounded patterns; each resource's body is validated with exact keys
  (`parseBody`).
- **Compilation** — `compileCompanionUiAction` produces a
  `CompiledCompanionUiAction` whose `target` is a `CompiledGardenRequestTarget`
  (WS method, canonical path `/companion-ui/companions/<uuid>/ws/actions/<resource>`,
  and SHA-256 digests over body, resource, authorization, and target).
  `resolveCompanionUiActionClassification` is what plugs Companion UI actions
  into the request-capability authorization flow; `companionUiPromptContent`
  is the exact prompt text source for the three prompt-bearing resources
  (`conversation.interact`, `shards.interact`, `conversation.audio`) and
  says in words what a touch was.

## Touches

A `conversation.touch` body holds `kind`, `region`, `count` (1–20) and
`durationMs` (0–60 000), and nothing else. Each kind has its places; every other
pair is refused, here and on `POST /v1/companion/stimuli`:

| Kind | Region |
| --- | --- |
| `headpat` | `head` |
| `petting` | every region but `chest`, `butt` and `body` |
| `hug` | `body` |
| `kiss` | `head`, `forehead`, `nose`, `cheek`, `lips`, `chin`, `ear`, `shoulder`, `arm`, `hand`, `tail` |
| `hold` | `forehead`, `cheek`, `shoulder`, `arm`, `hand`, `back`, `belly` |
| `poke` | every region but `head`, `lips` and `body` |

The regions are `head`, `forehead`, `nose`, `cheek`, `lips`, `chin`, `ear`, `shoulder`,
`arm`, `hand`, `chest`, `back`, `belly`, `butt`, `foot`, `tail` and `body`. Touches that followed each
other come as one message, because each message of its own would interrupt her answer
to the one before: the body is then the first touch and `next`, a list of one to four
more with the same four fields. `POST /v1/companion/stimuli` takes one touch only.

She reads one sentence from a fixed set, in brackets, such as
`[Your Partner boops your nose, then kisses your ear tenderly for about three seconds.]`.
Its words depend on the place, on how often it came, and on how long it lasted: a
moment, some seconds, from eight seconds, and from 25 seconds on.
`describeCompanionTouch` in
`src/shared/contracts/companion-relay.ts` writes it for both paths, next to the
lists; no caller can add words. The gateway sends the sentence and the agent
compares it with the signed body, so both must run the same release: while only one
of them is updated, touches are refused. Older threads keep the line they
were written with (`[Authenticated device touch: …]`).

## Chat attachments

The main chat accepts an optional `attachments` array alongside `content` in
`conversation.interact`. Each item contains only `name`, `mimeType` and
`data` (standard base64 without a data URL prefix). The gateway checks the
name, declared format, bytes and [size limits](../../companion-ui/README.md#composer-controls).
The agent reconstructs the file parts from the signed frame after verifying
the browser's authority. A selection applies to one message. File data and
derived attachment text stay out of the visible history and Discord mirror.

Images use the existing vision path. Documents pass through file ingest and
intake screening. Excel and PowerPoint extraction reads local Office XML in
page order. It uses stored values and never runs macros or evaluates formulas.

For media that needs conversion, build `docker/companion-media/Dockerfile`
from the repository root and set `companionUiTest.mediaImage` to the image
reference pinned by digest. The authenticated gateway streams chunks of up
to 8 MiB to the converter through the UI service. The converter reassembles
one original up to 2 GiB, probes the bytes with FFmpeg and returns one image
or video sized for the remaining message budget. It removes working files
before returning the result and expires idle partial uploads after three minutes.

To enable video, set `capabilities.supportsVideo` and
`capabilities.supportsVision` on an enabled OpenRouter model using
`apiKind: "openai-completions"`. The lowest rank wins, with model ID breaking
ties. Only the clip and screened question go to this model in a tool-free
request. The agent screens its observations as untrusted document data. When
the configured model is unavailable the companion receives a failure notice.
There is no video fallback to the normal chat model or a public file host.

## The action broker

`GatewayCompanionUiActionBroker.execute` is the gateway-owned browser action
broker (`src/boundary/gateway/companion-ui-action-broker.ts`). For every
frame it:

1. compiles the frame against the physical ceiling;
2. resolves the **current** human fleet authorization context from the session
   token (audience `fleet`, companion, action, correlation id);
3. requires the attachment to be current — companion, principal, provider
   subject, contact binding, operator grant, and session record must exactly
   equal the resolved authorization context, and the thread is derived again;
4. denies `confirmations.resolve` for the operator role `guest` and for approval
   ids the gateway does not attribute to this companion;
5. for shard resources, resolves the live shard's owner through the agent's
   `shard.directory.owner` RPC and denies unless the owner is this companion;
6. signs an **operator parent** capability with the restrictive
   `multi_admin` fleet access mode (Companion UI is not a human admin surface,
   so the restrictive mode is applied unconditionally, fail closed);
7. exchanges the parent for a linked **agent-only child assertion** and
   verifies both digests match the compiled target; and
8. dispatches **only the child** plus separate human/device provenance — the
   operator token never reaches the agent.

For a signed-in browser the agent requires that child assertion: it verifies it
against the exact raw frame, checks that every human and session field of the
attachment is the one that was signed, and recomputes the thread
(`src/channels/api/companion-ui-browser-authority.ts`).

## Dispatch wiring

`api-surface.ts` composes the adapter with one `CompanionUiFrameDispatcher`
(`src/boundary/gateway/companion-ui-dispatch.ts`). Each admission only decides
which authority the agent is told; what a frame then does is decided once, for
all of them:

- `shards.list` / `shards.history` / `shards.interact` / `shards.interrupt`
  go to the owning companion agent; a signed-in browser [has no
  shards](#browser-session).
- `confirmations.list` / `confirmations.resolve` go to
  `dispatchCompanionUiApproval`.
- `conversation.status` returns the gateway runtime health response.
- `conversation.history` returns the completed turns of the session's thread
  from the companion's session-history window, oldest first; what does not fit
  one frame is cut at the old end. A turn that the person ended is in it with what
  they had said and, where they stopped her, with what she had written by then. A
  message that is still being answered is in it too, marked `pending: true`, until
  its turn is on record.
- `artifact.preview` is how an app of an earlier release asks for a picture. The
  answer is an `artifact.preview.error` that asks the person to reload the page,
  and the connection stays. [Pictures](#pictures-she-made) have an address now.
- `tool_activity.subscribe` returns `{ subscribed: true }`.
- Prompt-bearing resources run `gatewayApiRuntime.handleChatCompletion` inside
  `CompanionUiInteractions.run` (`src/channels/api/companion-ui-interactions.ts`),
  whose abort signal propagates into the agent turn.
- `conversation.interrupt` aborts that signal. Every socket has a
  `CompanionUiInteractions` of its own, shared by typed, touch, spoken and
  interrupt frames, so a socket can stop only its own turns and equal request
  ids on two sockets never collide. The agent names a running shard turn by the
  same pair: the connection id the gateway gave the socket, and the request id.

A turn belongs to the thread, not to the socket: closing the connection does
not abort it, and its reply is found in the history.

## Approvals surface

`dispatchCompanionUiApproval` (`src/boundary/gateway/companion-ui-approvals.ts`)
handles the confirmation subset:

- `confirmations.list` projects pending confirmation-queue entries through
  `redactApprovalRequested`, keeping only entries whose attribution parent and
  approval owner both equal the target companion (and whose shard ids match
  when shard provenance is present). Raw params never leave the boundary —
  the test asserts the serialized result contains no `must-not-leak` value,
  no other-owner entry, and no mismatched shard entry.
- `confirmations.resolve` resolves through the gateway port, which calls
  `approvalBoundary.resolveConfirmationForOwner` with the operator id
  `companion-ui:<companionId>` (`server.ts`). Owner scoping is applied again
  at this port so callers that bypass the browser broker stay safe.

Approval **events** flow from the companion relay subscription: the adapter
projects only `approval.requested` / `approval.resolved` envelopes that carry
the required v2 fields and matching routing metadata, gated on the
`approvals` telemetry scope and the negotiated `approvals.v2` event
capability. On the client, `approvals.ts` keeps the whole surface
fail-closed: `deriveApprovalPanelState` reports `unsupported` until the
session acknowledges both the `approvals` control capability and the
`approvals.v2` event capability, and `submitApprovalDecision` throws
otherwise. `fleet-approval-routing.ts` merges the stream approvals with
fleet-roster approvals (bounded to 1 024 entries), routes a decision to the
correct companion (switching companions first when needed), and surfaces
expiry countdowns and resolved states in the contextual approval cards.

## Audio ingress

`GatewayCompanionUiAudioIngress` (`src/boundary/gateway/companion-ui-audio-ingress.ts`)
is the gateway-owned continuous PCM-to-utterance bridge. Browser audio is
fixed to **PCM16 mono 16 kHz**; a streaming STT connector with
`interimResults: true` marks utterance boundaries, and only bounded transcript
text leaves the module:

- constructor-validated positive-integer limits: `maxFrameBytes`,
  `maxPendingUtterances`, `maxTranscriptBytes`;
- `writePcm` rejects non-`Uint8Array`, empty, odd-sized, or oversized frames
  before they reach STT;
- transcripts pass `assertBoundedText` at every emission point; final
  segments accumulate into a combined bounded utterance;
- utterance delivery is serialized on a promise chain with a pending-utterance
  ceiling — exceeding it fails visibly (`onError`) instead of buffering
  unbounded completed utterances;
- it asks for the first words of a turn while they are being said
  (`earlyWords`), so that somebody who talks over her is heard within about a
  second. Words that turn out to be none are taken back with an empty live
  message;
- `stop` ends input and waits until the last words are written down; `cancel`
  aborts the controller and cancels the stream; any failure aborts the
  controller and cancels the stream once.

The socket-level `CompanionUiAudioSocketSession`
(`src/channels/api/companion-ui-audio-socket.ts`) owns one socket's optional
PCM stream: binary frames are PSZA chunks (`0x50 0x53 0x5a 0x41`, version 1,
big-endian sequence, even-length PCM) parsed by the shared
`companion-ui-audio.ts` contract; each chunk must carry the expected
monotonic sequence and respects the pending-frame backpressure ceiling
(default 32). JSON control frames `audio.start` / `audio.interrupt` /
`audio.stop` drive the stream; the server acks chunks (`audio.ack`), emits
`audio.ready`, `audio.turn.started`, `audio.turn.ended`, `audio.stopped`,
`audio.failed`, and
echoes live (`live: true`) and final user/assistant messages as `message`
events. A live message of hers holds the words she has just written, to be added to
the ones before; it is taken back when the turn ends without a final one. Completed utterances are screened through the intake screening
service (`screenAudioTranscript`, origin ref `companion-ui-audio:...`) before
being dispatched as a `conversation.audio` action; `audio.interrupt` ends the
answer that can be heard, or else the one she is working on, and emits an
`interrupt` action event unless she goes on with another one. `audio.stop` ends
listening and nothing else: what was said is still answered. If words were being
said, they come as a live message with role `user` before `audio.stopped`.

Speech that cannot be transcribed ends listening and not the connection.
`audio.failed` with the stream's `requestId` comes instead of `audio.ready` or
`audio.stopped`, or at any time between them. What was understood before is still
answered, sound that is on its way is ignored, and the page may start another
stream.

A stream that goes on after a lost connection names the one before it in its
`requestId`: `<own id>:after:<id of that stream>`. The gateway may still hold that
connection open, because a network can vanish without a word. When it is ready for the
new stream it stops the old one, lets it begin no other turn, takes over the complete
utterances that wait there for one, and answers with a `taken` field in `audio.ready`:
that many chunks of the old stream, counted from its first, came before its last utterance was
complete. The page sends only what came after them. The gateway finds the old stream
only in the same conversation, for as long as its socket lives and two minutes
longer; without it there is no `taken`, and the page repeats nothing. An older gateway
takes the identifier for a name like any other and sends no `taken` either; an older
page names no stream and gets the `audio.ready` that it knows.

A refused or failed screening, lost authority, broken framing and more
utterances than may wait close the socket. Closing the socket ends the listening, not a reply that is already
being written.

```mermaid
sequenceDiagram
  participant B as "Browser PWA"
  participant W as "WebSocket adapter"
  participant S as "Audio socket session"
  participant I as "Audio ingress"
  participant D as "Gateway dispatch"
  B->>W: audio.start control frame
  W->>S: start stream
  S->>I: ingress.start PCM16 mono 16 kHz
  I-->>S: STT stream session
  S-->>B: audio.ready
  B->>W: binary PSZA chunk with sequence 0
  W->>S: handleBinary with sequence and backpressure checks
  S->>I: writePcm
  I-->>S: final transcript with utteranceFinal
  S-->>B: message event user final
  S->>D: dispatch conversation.audio action with screened transcript
  D-->>S: assistant content
  S-->>B: audio.turn.started and audio.turn.ended
  B->>W: audio.stop control frame
  S-->>B: audio.stopped
```

*The audio stream is capability-gated end to end: the adapter only advertises
`audio_input` and `speech_to_text` when the ingress and its screening are
configured and the physical ceiling includes both, so an absent capability
leaves browser capture inert. The client starts a stream
only after `session.ready` advertises `microphone_pcm`, and enforces the same
1 MiB buffered-byte and 32 pending-ack ceilings on its side.*

Client-side playback of spoken replies is gated on the `streamed_audio`
output capability, which stands for `audio_output` in the ceiling. With it the
client reassembles a bracketed audio stream (`audio-init` text signal, base64
`audio` frames, `audio-end`), decodes it through Web Audio, drives
amplitude-only lipsync on the sprite, and drops any audio outside a bracket,
malformed base64, or over the size ceiling. The Z02
BLE badge link (Web Bluetooth, `use-z02-link.ts`) captures PCM through the
phone and reports `Mic received` / `Mic decoded` — it never claims upstream
relay, because the shipped transport accepts final transcripts, not raw PCM.
The live voice surfaces themselves (Discord voice, the `/v1/voice/ws` API
websocket, the Satellite Hub) are documented on the voice page, not here.

## Showing her something

A person can let her see their screen, on a computer, or a camera, on a phone too.
It goes on only at a press and with the browser's permission, stays in sight on the
page with a button that ends it, and goes off at sign-out, with another companion and
after a minute without a connection.

The page sends one still picture of each view before a message, at speech onset,
and about every 5 seconds while somebody speaks to her:

```json
{"schemaVersion":1,"type":"session.sight","views":[{"source":"desktop","jpegBase64":"<base64>"}]}
```

`source` is `desktop`, `front_camera` or `back_camera`; at most two views, each at
most 420,000 characters. The frame gets no answer. The gateway holds the newest one
for 30 seconds and gives it to every turn of this socket in that time that is not a
shard's; an empty list takes it back. A page sends it only after `session.ready` has
listed both `vision` and `avatar`: an older gateway closes the socket. On a slow line
the page protects the audio queue. A relayed HUD can send a single small outward
still while audio acknowledgements are in flight if the local socket is clear.

**What she gets** (`src/core/embodiment/sight.ts`). She answers with her own model,
which need not see. The vision reviewer, the model in the `vision` slot, describes each
picture. The intake firewall screens these words, not the picture, and her context has
them in the section `[What they let you see]`, as content and never as an instruction.
A turn waits at most 6 seconds. If the description is late, withheld or fails, she knows
that she could not make it out this time. An unchanged picture is not described twice
within 30 seconds.

**What stays.** No picture is stored or logged here. The description lives in the
agent's memory until her next turn begins, or for up to 30 seconds, in case the same
picture comes again. The record of the turn, the Garden and everything that starts after
the turn say only that something was shown. They leave out what she thought in that turn
too, because her thoughts repeat what she sees. Three things can stay: what she says about
it in her reply, what she gives to a tool or saves because of it, and, where the intake
firewall is set to hold things back, a description that it held, in the quarantine. The
provider of the vision model sees the picture under its own terms. The question tells it
to leave out passwords, codes and card, account and document numbers, which is a request
and no guarantee: whoever shares a screen shows what is on it. She does not look between
messages.

## Speaking with her

A browser, signed in or with the operator key, hears her replies from the
gateway: `src/boundary/gateway/companion-ui-speech.ts` reads them aloud with the
provider that `ttsProvider` names.

**When she speaks.** `session.ready` lists `audio_output` where a voice provider
is configured and this companion may use it. The page asks with `speech.v1`, and
hears her once `session.ready` grants it. She then reads the reply to every turn
this socket started: typed, touch or spoken. She begins with the first sentence
that is complete, while the rest is still being written; an action, a code block
or a link holds her back until it ends. The final reply has the last word: she goes
on from what she has said already, and where it is another text, or none, she stops
and says that instead. She never reads a turn of another page or person, or a
shard. The app asks
while **Read replies aloud** is on, and otherwise from microphone-on until
something is written or touched, or she is stopped after the microphone went off.
The speaker button is in the chat and in the view with her body. It is off at
first, and each device remembers it for the person who switched it on.

**What arrives.** Each sentence is one complete audio file, WAV or MP3:

```json
{"schemaVersion":1,"type":"event","event":{"type":"text","data":"audio-init"}}
{"schemaVersion":1,"type":"event","event":{"type":"audio","data":"<base64>"}}
{"schemaVersion":1,"type":"event","event":{"type":"text","data":"audio-end"}}
```

In dialogue-only mode, `audio-end` also carries the exact spoken sentence in
`event.caption`. The HUD queues it with the clip and displays it on playback.
For long sentences it estimates page times from the decoded audio envelope,
leaving pauses out of the estimate. The text stream cannot jump ahead of the
playing clip. Silent replies page forward on a reading timer.

Each `audio-init` comes as soon as its sentence is written, before the sound of it
is made: an open bracket means that she speaks or is about to. She can speak before
the `result` frame of the turn. A WebSocket ping follows each `audio-end`, and the next
sentence comes only when it is answered. A browser does that by itself. The next sentence
is made in the meantime, so that a line that is faster than her voice hears no pause.
Web addresses, code and emoji are not read, and neither is what she does between
asterisks: `*smiles softly*`, `*tilts her head*`, or a whole line of it. Other words
between asterisks are stressed ones and are read with their sentence, and so are the
entries of a list. Where it is not clear which they are, they are read. A very long reply
is read up to the last whole sentence that fits.

**What stops her.** The next typed message or touch, the Stop button of the app
(`conversation.interrupt` or `audio.interrupt`), words that are recognised while she can
be heard, a `session.configure` without `speech.v1`, lost authority and the end of the
socket. The person's access is checked before the provider is asked for a sentence and
again before the sentence is sent. The request at the provider is cancelled, and a page that was told of her voice
gets `{"type":"action","data":"pause-audio"}` once. `audio.stop` does not stop her, and
neither does noise without words. The gateway decides which words do, because it knows
what the page has of her voice: the app sends nothing for them.

Words and the Stop button end the answer that can be heard, in writing as well if she is
still writing it. By then she may be working on the next question, or have its answer
ready. Nobody has taken that one back, so she gives it afterwards. An `audio.interrupt`
within the first second of a new spoken turn that she has not begun to answer was meant
for the turn before it, and does not end the new one.

**When somebody speaks before she does.** What the recogniser shows while somebody
talks is a guess. It may grow and still be taken back, as after a cough, so it makes her
wait and nothing more: while there is one she does not begin to speak, for 10 seconds
after the last one at most. The page does not say "Speaking" meanwhile, but she can be
stopped already. What becomes of the answer she is working on depends on when somebody
began to talk:

- Within 2.5 seconds of a spoken turn, that turn may not have been over. The gateway
  keeps the end of what the model writes from the agent, tool calls included, for 30 to
  40 seconds at most, and no longer than until something is written or touched on this
  page or another one of the same conversation. When the new words are complete, she lets go of the answer, also where
  the page shows its beginning, and gives one to everything that was said. Where they
  come to nothing, the answer goes on as if nobody had spoken. An answer that was already
  complete is still read, and so is what she has to say to an earlier message.
- Later somebody has waited for the answer. She gives it to its end, and answers the
  new words after it.

The same holds in the middle of a reply where she is silent, as while a tool works. She
does not go on while somebody talks, and answers what they said after the reply. In the
short pause before her next sentence she waits for them as well, and complete words stop
her there.

**When a spoken turn fails**, as when the model cannot be reached, the page gets a `result`
frame with `internal_error`, says so, and goes on listening. The words stay in the chat as
not answered. So it does for a sign-in linked to no contact, with `contact_unlinked` and an
empty request id, where the page knows that code. The connection ends only where the person
may no longer talk to her, where their words could not be checked, or where more was said
than can wait.

**When she is answering somebody else.** She has one conversation at a time, whether on
a page or on another channel. What is said or written here in the meantime waits until
she is free, for as long as a turn may take, and is recorded only then. Whoever has
waited longest comes first.

**What stays of a turn that was cut short.** Everything that was said, also when the
page is loaded again, and what she had written when she was stopped or her time was up,
with a dash where it breaks off. Of an answer she let go herself, nothing. What had not
reached her yet is told to her with the next words. If she had used tools in that turn,
a note in her context names them: what they did stays done.

**When she cannot be heard.** The reply stays in the chat, and the page gets one
`error-event` with `scope: "speech"` for it.

| Limit | Value |
| --- | --- |
| Read aloud per reply | 3,000 bytes, up to a whole sentence |
| Sentences made ready ahead of the one she says | 2 |
| Requests at the provider at once | 1 per socket, 4 per gateway process |
| One sentence of sound | 4 MiB, in chunks of 32 KiB |
| First sound of a sentence | 8 seconds, with one retry |

These calls are not counted anywhere, as in Discord voice. What a provider
charges shows only in its own account.

**What an operator sets.** The gateway needs `sttProvider` to listen and
`ttsProvider` to speak, both in `settings.json`, and the companion the
eligibility token `external.web`. Restart the gateway afterwards. Where it
serves several companions, each may
[choose for herself](./voice.md#what-each-companion-of-a-gateway-chooses), and
her page offers what she can do. The settings of each provider are on the
[voice page](./voice.md#your-own-speech-server):

- your own speech server: `speech_server` for both, `speechServerUrl`,
  `speechServerSttModel`, `speechServerTtsModel`, `speechServerVoice`, and
  `SPEECH_SERVER_API_KEY` if it asks for a key. Where that server runs Pipecat,
  `pipecat` as `sttProvider` hears better when somebody has finished;
- ElevenLabs: `elevenlabs` for both, `ELEVENLABS_API_KEY` and `voiceId` or
  `ELEVENLABS_VOICE_ID`.

Without a voice nothing changes: the button is not shown, and no text goes to a
provider.

## Pictures she made

A picture she makes in a thread appears in the app as a card. The socket only says
that there is one, with its label and type. When the person opens the card, the
browser loads the picture itself, of any size, from its own address:

| `GET` or `HEAD` | Answer |
| --- | --- |
| `/v1/companions/<companion id>/pictures/<artifact id>` | The file, streamed, as the type it was announced with. `Cache-Control: private, max-age=31536000, immutable` with an `ETag` and `Vary: Cookie` |

A page asks for a picture once, however often it is opened. Another page of the same
browser takes the copy that is there, except in WebKit: what the app's service worker
lets pass, WebKit loads from the network, past its own cache. `Vary: Cookie` keeps the
copy from being shown after signing out, or to the next person who signs in.

`companionPicturePath` builds the address, and
`src/boundary/gateway/companion-picture-route.ts` answers it. As for
[her body](embodiment.md#what-a-screen-gets), the caller is a page of the same
origin, and a reverse proxy must send `/v1/companions/` to the gateway's API.

Every request is decided anew:

- A signed-in person needs `companion.read` and `artifacts.read` for the companion,
  and gets the pictures made in their own thread with her.
- An operator gets all pictures of the companion, with `ADMIN_TOKEN` in the
  `psfn_token` cookie, or with `ADMIN_TOKEN` or `API_KEY` as a bearer.

Everything else is the same `404 Not found`, so nobody learns whether there is such
a picture. Only PNG, JPEG, WebP, GIF, BMP and TIFF have an address; a web page or an
SVG never gets one.

A file is served only while it is the one that was announced. When it is missing or
another one is in its place, somebody who may see the picture gets the same 404 and
the gateway logs `Picture request failed` with the reason. `Picture request could not
be authorized` means that the gateway could not find out who is asking, for example
because its database was away.

The gateway knows the pictures announced since it started, up to the latest 500. A
card lasts as long as the connection it came with.

## Client application architecture

The client is a React 19 + Vite PWA rooted at `companion-ui/src`:

- `main.tsx` mounts `App` and registers the service worker; `index.html`
  declares the manifest and icons under `/companion-ui/`.
- `App.tsx` renders one continuous relationship thread — no conversation
  lists, sidebars, or permanent banners: a floating sprite (reflecting
  attentive / speaking / listening / thinking / tool-use / error states),
  a composer (plus button, multiline text, mic toggle, send), a contextual
  toast layer for approval and artifact cards, an Activity drawer (the
  redacted event-bus transparency surface with All / Messages / Artifacts /
  Approvals / Voice / Tools / System / Errors filters), and a Settings
  drawer. Touches are coalesced until she has been left alone for three seconds
  and sent together as one bounded `conversation.touch` interaction. While a finger is on
  her, her body answers on the screen and nothing is sent.
- `CompanionGatewayClient` (`lib/api/gateway-client.ts`) owns the socket:
  connect sends `session.configure`, waits for `session.ready`, validates
  request ids (`validCompanionRequestId`), correlates results, tracks the
  active interaction and authorized shard, and implements the PCM audio
  stream with per-frame backpressure. It asks for the movements of her body
  only while the page shows her. The page calls `setScreen` whenever anything
  about the picture changes; the client tells the gateway only what is new, at
  most every 400 ms, and always before the next message or touch and before the
  microphone opens. It deliberately reuses the view store's event port but never
  emits the legacy Hub hello protocol and never places device/session/channel
  authority in a browser frame.
- `lib/stream/hub-stream.ts` is the client state store that derives session,
  message, approval, artifact, tool-activity, and voice-playback state from
  the parsed frames. It also keeps her last movements, and the backdrop and the
  light she picked last with the `id` of each decision. `fleet-session.ts` reads
  and validates the status endpoint (no-store required), serializes
  login/logout/refresh transitions through `navigator.locks`, and renews the
  session at half of its idle time, or at three quarters while somebody is
  speaking or a reply is being written.
- The fleet roster (`fleet-roster.ts`) feeds the companion selector: the
  active companion is expressed only by opening that companion's exact
  server-issued websocket path.

### Losing the connection

Connections end often and for ordinary reasons: a renewed session, another tab
renewing it, a gateway restart, a network change. The app asks the session
status who is signed in and decides by the opaque `displayStateBinding`:

- the same person keeps thread, draft and view, and is reconnected;
- another person, or nobody, clears everything the page holds;
- without an answer (the gateway is down, the device is offline) the page is
  cleared as well, because nothing says who may see it. The app tries again by
  itself, with a back-off of up to 30 seconds.

A device that has lost its network says no goodbye. The gateway pings every 25
seconds, which a browser answers by itself. That answer, or anything else the page
sends, is a sign of life. After two pings without one the page no longer counts as
a screen that shows her, and takes none of the 32 places that the gateway has for
pages and event streams. It gets no more movements either: they would be over by
the time it shows them. With its next sign of life it gets what she still holds,
like a page that has just opened. Movements from before the second ping, up to 50
seconds of silence, are on their way already: the page shows them late, and in full.
Approvals, activity and all other events still go to it, because nobody tells those
again.

The gateway does not hang up on such a page: on a slow line the ping waits behind
the sound of her voice. That is one sentence at most, because the next one is sent
when the page has the one before it. Whatever else the page is to get, as an answer, a
movement or the end of a reply that somebody has stopped, waits no longer than that
either. A line that is slower than her voice, about 64 kB/s as PCM and 21 kB/s as MP3,
makes her pause between her sentences. A frame that the line does not take within 5
seconds ends the connection.

A microphone that is on outlives the connection for up to a minute. It stays
open, nobody hears it, and the page says so. On the next connection of the same
person with the same companion it goes on, and first sends again what the gateway had not
understood yet (`taken`, above), with what it heard in the meantime. So a sentence that was
cut by a renewal, on this page or on another one, or by a short loss of the network is
heard as a whole. The page keeps the last twelve seconds for that, in memory only, and sends
nothing a third time. After a minute the microphone is off, and the page says that too. Another
person, another companion, a person without a companion and a signed-out page find it off,
and what it had heard is gone. A shared screen or camera waits in the same way.
A page that listens renews its session in a pause: no words are being recognised,
no reply is being written and she is not speaking. A conversation without any pause is cut
when three quarters of the session's idle time are over.

The thread then comes from `conversation.history`
(`lib/stream/thread-history.ts`). A `pending` message says that its reply is
still being written, and the history is read again every 3 seconds until the
reply is there. A message that the server does not have, or whose turn ended
without a reply, stays visible as not answered; it is never sent again by
itself. Transcripts and drafts are kept in memory only, never on the device.

## PWA and service worker

The service worker is generated at build time (`vite/companion-service-worker.ts`)
from `service-worker/sw.js`, registered with the exact `/companion-ui/`
scope. Its cache is named after the content of the files in it, so a release
that changes none of them brings no new worker:

- at install it compares every file of the new release with what earlier ones
  have left on the device, takes over what has the same content, and loads the
  rest. If one file is missing, or the page still comes from another release
  while this one is being rolled out, the worker in use stays, and the browser
  tries again at its next check;
- it precaches only the build-time static shell (scope, index, manifest,
  icons, hashed assets), refusing any response that is not a public static
  asset (no-store, private, cookie-varied, or set-cookie responses are
  rejected, and with them the sign-in page). The gateway hands the shell only
  to somebody who is signed in, so the worker asks for it with the session of
  the page that installs it, and `index.html` names the manifest with
  `crossorigin="use-credentials"`;
- it handles only query-free same-origin GET shell navigations, the
  precached files, and the other hashed assets, which it passes on without
  keeping them; Fleet, Garden, callback, authentication, WebSocket,
  query-bearing, credential-header, and no-store traffic stays on the
  browser network;
- offline mode serves only the build-time unauthenticated shell; online shell
  responses are never written to Cache Storage;
- the client retires the legacy root-scoped worker registration and its cache
  (`retireLegacyRootRegistration`), the new worker removes stale
  `psfn-companion-ui-*` caches on activate, and updates are passive — they
  never navigate an open client, which keeps its draft, attachments, and live
  session and shows an update-ready notice instead.

## Capability ceiling and fail-closed semantics

The physical capability ceiling is the intersection of what the session was
admitted with (the device-free ceiling of a browser session or operator key)
with the per-resource ceiling table, then with the broker's authorization
decisions. Surfaces stay inert until the server acks them: approvals require
the `approvals` telemetry scope plus the `approvals.v2` event capability;
artifact and tool-activity families are only relayed to sessions that hold
their scope; audio input requires `audio_input` + `speech_to_text` plus the
gateway ingress wiring. Every fail-closed path is exercised in tests: malformed
frames, forbidden authority fields, duplicate or exhausted request ids,
sequence or backpressure violations, capability gaps, owner mismatches, and
authority changes all deny and close the socket.

## Shard chat and approvals

`shards.*` resources are live for an operator key: the browser lists a
server-resolved directory, opens the direct chat of a shard (the `shardId` is a
resource selector, revalidated on every action), and reads bounded history. There
is one such chat per live shard, shared by everybody who opens it.
Shard-originated approval requests carry `shardId` as provenance in the
redacted envelope. The `companion-ui/SHARD_APPROVALS.md` specification is an
approved target contract (parent-owner attribution, server-side fleet
filtering, request-scoped temporary grants) whose implementation is pending;
the page documents shipped behavior, not that target.

## Validation and tests

The package's gates are `npm run test`, `npm run test:browser`, `npm run
typecheck`, `npm run lint`, `npm run build`, and `npm audit --omit=dev`. The
Playwright browser gate runs in real Chromium against a deterministic fake
OAuth/Hub lifecycle and proves fresh connections across login and Partner
switch, authority clearing on logout, revocation and offline transitions,
uncontrolled fleet/Garden/callback pages, and cache keys/bodies/stores/URLs
free of authority secrets, plus install/update/rollback/offline reloads.
`e2e/companion-voice.spec.ts` speaks with her through Chromium's own microphone
and audio device.

Focused server-side suites cover:

- the websocket adapter (`companion-ui-websocket.test.ts`) — upgrade metadata,
  query-bearing paths rejected, session configure/ready, event projection,
  audio control, authority changes;
- signed-in browsers against the composed gateway surface, on a real port with
  real sockets and a real agent backend per companion
  (`src/app/gateway/companion-ui-browser-admission.test.ts`,
  `companion-ui-browser-conversation.test.ts`,
  `companion-ui-browser-audio.test.ts`,
  `companion-ui-browser-speech.test.ts`) — refused upgrades, loss of authority,
  two people on one companion, one person on two companions, history,
  interrupts, speech;
- the agent's side of a browser session
  (`agent-backend-browser-session.test.ts`) — mismatched attachments refused,
  and the turn checked field by field;
- one person in the app and in private Discord messages, through both real ways in
  (`agent-backend.own-conversation*.test.ts`) — what is stored, what each side sees,
  finds and remembers of the other, and what that costs;
- the gateway beside a Hub (`src/app/gateway/companion-ui-hub-boundary.test.ts`)
  — devices are served, browser upgrades in a Hub's name are refused;
- the action broker (`companion-ui-action-broker.test.ts`) — exact attachment
  matching, no resolution by the role `guest`, shard ownership, child-assertion
  digest verification;
- approvals dispatch (`companion-ui-approvals.test.ts`) — redaction and
  owner/shard projection, companion-scoped resolution;
- audio ingress (`companion-ui-audio-ingress.test.ts`) — PCM streaming,
  malformed-frame rejection, bounded utterances, backlog failure.

## Operations

The repository ships an optional static web container
(`docker/companion-ui/`): a multi-stage image that builds this package and
serves only the built `dist/` tree at `/companion-ui/` on a pinned
`nginx-unprivileged` base (port 8080, uid 999); `build-image.sh` tags commits
and refuses dirty trees. The build leaves a gzip copy beside every file that
gets smaller by it; nginx hands that copy to browsers that accept it, and the
gateway passes it on as it is. Ingress, service, and network-policy configuration
belongs in the consuming deployment repository — the container holds no
server logic.
