---
type: concept
title: Session Runtime
description: The session layer (src/core/session/) — SessionManager as the facade over per-channel L0 session journals, logical session routing and break-glass resets, turn recording with authorship integrity and intake-screening metadata, cross-channel continuity and channel bonding, presence-windowed room content, prompt-assembly sink gating, entry attribution, and turn provenance.
tags: [session, runtime, session-manager, continuity, channel-bond, room-window, intake-firewall, attribution, turn-provenance, session-routes, compaction]
verified:
  - by: openwiki/0.4.3
    at: 2026-08-28T13:30:04.287Z
sources:
  - id: openwiki-source-feb0b60a83c447e8057bc85b
    resource: repo://src/app/agent/core-runtime.ts
  - id: openwiki-source-d345d4ad780aa8ec14d9e008
    resource: repo://src/app/startup/composition/composition.ts
  - id: openwiki-source-12e8ede8d04b71193ad5b440
    resource: repo://src/core/session/channel-bond.ts
  - id: openwiki-source-b825368b97ebaeeed7a34c1d
    resource: repo://src/core/session/continuity-artifacts.ts
  - id: openwiki-source-2b2a43c709e1e6510040ce3b
    resource: repo://src/core/session/continuity-provenance.ts
  - id: openwiki-source-91c1403af7a7395fd4f6fd13
    resource: repo://src/core/session/continuity-redaction.ts
  - id: openwiki-source-f8f20e258c458800d7b129cb
    resource: repo://src/core/session/continuity.ts
  - id: openwiki-source-6598363aa0055365309b12e6
    resource: repo://src/core/session/cross-channel-continuity-port.ts
  - id: openwiki-source-4e7b2052163c823021599944
    resource: repo://src/core/session/entry-attribution.ts
  - id: openwiki-source-b9bc0aef0bdddf01a0317a86
    resource: repo://src/core/session/intake-sink-gating.ts
  - id: openwiki-source-ee259a8f7c95d75cbb4a0d28
    resource: repo://src/core/session/manager-primitives.ts
  - id: openwiki-source-b0f0e77e717e1f1087e6a73b
    resource: repo://src/core/session/manager.ts
  - id: openwiki-source-ca4b19d0c2df1c8a0085a308
    resource: repo://src/core/session/manager/captured-session-owner.ts
  - id: openwiki-source-7a89f7be724c38a32533b489
    resource: repo://src/core/session/manager/compaction-boundary-store.ts
  - id: openwiki-source-116417a21e0e5d8dc2f3b9a3
    resource: repo://src/core/session/manager/context-builder.ts
  - id: openwiki-source-f1cf81b6ca2e20b278615bfb
    resource: repo://src/core/session/manager/context-support.ts
  - id: openwiki-source-82a88357760f56e9c9abb735
    resource: repo://src/core/session/manager/mirroring.ts
  - id: openwiki-source-724a559e402db7fcae8ae6ff
    resource: repo://src/core/session/rolled-out-session-boundary.ts
  - id: openwiki-source-815a45c9279be4c93f7a51ff
    resource: repo://src/core/session/room-content-window.ts
  - id: openwiki-source-3c67353c901533441b4fe0ea
    resource: repo://src/core/session/session-channel-persistence.ts
  - id: openwiki-source-7f9236fe39bdbf969a7650a4
    resource: repo://src/core/session/session-id.ts
  - id: openwiki-source-40bdf7d0e303409e07ff86a1
    resource: repo://src/core/session/session-routes.ts
  - id: openwiki-source-ea630fd98859ea196da592c4
    resource: repo://src/core/session/turn-provenance.ts
generated: { by: "openwiki/0.4.3", at: "2026-08-28T13:30:04.287Z" }
---

# Session Runtime

The session runtime (`src/core/session/`) owns everything between "a message
arrives on a channel" and "a turn's context is assembled": per-channel append-only
L0 journals, the mapping from physical channels to logical sessions, turn
recording with authorship and intake-firewall integrity, cross-channel continuity,
and the single context-derivation path that feeds prompt assembly. `SessionManager`
(`src/core/session/manager.ts`) is the facade the agent loop, scheduler, tools, and
memory faculties call; the narrower `SessionManagerTypeSurface` contract
(`src/core/session/manager/session-manager-type-surface.ts`) is what captured-turn
code may see.

```mermaid
flowchart TD
    SM["SessionManager (src/core/session/manager.ts)"]
    ST["SessionStore: per-channel L0 JSONL journals + compaction summaries"]
    CB["context-builder: single capture + build context derivation"]
    CC["CrossChannelContinuityPort (UserContinuityStore per-user JSONL)"]
    RR["SessionRouteStore: source channel to logical session id"]
    GI["IntakeScreeningService + IntakeSinkGate (intake-policy.json)"]
    RW["RoomContentWindowPort (presence-windowed delivery)"]
    FB["AutoCompactionLane + compaction boundary store"]
    SM --> ST
    SM --> CB
    SM --> CC
    SM --> RR
    SM --> GI
    SM --> RW
    SM --> FB
    CB --> ST
    CB --> CC
    CB --> GI
```

## 1. Session identity and channel-type inference

Session ids are strings. `src/core/session/session-id.ts` is the single source of
truth for classifying them:

- `internal:` (including `subagent:` and `shard:`) ids are internal sessions
  (`isInternalSessionId`); they are not ordinary partner surfaces.
- `internal:reflection:` ids are reflection sessions; `internal:free-time:` is the
  canonical prefix for free-time continuity sessions, shared by every free-time
  call site (identity classification, retrieval access scope, ICP candidate
  source, scheduler channel resolution) so the scheduler trigger lane (quiet-hours
  vs idle) can never determine transcript identity (bible §10.4).
- `isExperientialSelfDirectedSessionId` treats free-time and reflection streams as
  evidence of the companion's own lived activity, while operational
  heartbeat/maintenance streams stay excluded.
- `isTestingSessionId` recognizes a `testing` namespace segment after the channel
  prefix (for example `api:<principal>:testing:<name>`), composing with routing
  prefixes without matching ordinary names that merely contain the word
  "testing".
- `inferSessionChannelType` maps a session id to a `ChannelType` ('discord',
  'telegram', 'api', …) from its prefix, from `discord-voice:`, or from a bare
  15–22 digit Discord snowflake-shaped id, and returns `'subagent'` for
  `subagent:` ids.

## 2. Logical session routing and lifecycle resets

A physical source channel maps to exactly one active logical session id through
`SessionRouteStore` (`src/core/session/session-routes.ts`), persisted as a
versioned atomic JSON snapshot (`SESSION_ROUTE_STATE_VERSION = 1`).

- **Refresh-on-read.** Gateway, agent, and Garden are separate processes over the
  same owner file, so every route read asks whether the atomic snapshot has
  changed and loads it again if so, instead of trusting the constructor-time
  copy; otherwise Garden could append released intake to a session the agent
  already retired (`session-routes.ts#L263-L275`).
- **Strict parse.** Route state with unknown fields, key mismatches, invalid
  versions, or malformed retired entries throws; the store fails closed on any
  shape it does not understand (`session-routes.ts#L192-L212`).
- **Reset.** `resetSourceChannel` retires the current logical session and creates
  a fresh id (`<sourceChannelId>:session:<compact-time>-<uuid8>`), increments the
  route generation, and records a `RetiredSessionRoute` with the reason, actor,
  mode (`fresh_split` or `break_glass_quarantine`, default
  `break_glass_quarantine`), and the fixed `SESSION_QUARANTINE_EXCLUDED_CONTEXT_CLASSES`
  list (recent entries, compaction summaries, focus knowledge, cross-channel
  continuity, session mirrors, memory retrieval, and others) — the classes a
  quarantined session may no longer contribute to context (`session-routes.ts#L336-L391`).
- **Manager-side effect.** `SessionManager.resetSourceChannelSession` clears focus
  session state and pending auto-compactions for both old and new ids and emits a
  `session.route.reset` event on the event bus (`manager.ts#L586-L605`).

`SessionManager.resolveSessionChannelId` resolves in a fixed order
(`manager.ts#L449-L484`): the route store first (deterministic and
scope-independent), then under an admitted turn the captured owner is the only
authoritative logical session — applying the mutable active context there would
mis-attribute the owner's work (the 9syj.9 wrong-session bug), so override-eligible
channels throw `CapturedSessionOwnerInvariantError` instead. Testing ids pass
through, and outside a captured turn `api:`/`terminal:` channels resolve to the
mutable `activeContextSessionId`.

```mermaid
flowchart TD
    A["resolveSessionChannelId(channelId)"] --> B{"route store has an active route?"}
    B -->|yes| C["return routed logical session id"]
    B -->|no| D{"captured session owner active?"}
    D -->|yes, owner channel| E["return captured owner logical session id"]
    D -->|yes, api or terminal channel| F["throw CapturedSessionOwnerInvariantError"]
    D -->|yes, other channel| G["return channelId unchanged"]
    D -->|no| H{"testing session id?"}
    H -->|yes| I["return channelId unchanged"]
    H -->|no| J{"activeContextSessionId set and api or terminal?"}
    J -->|yes| K["return activeContextSessionId"]
    J -->|no| L["return channelId unchanged"]
```

Ingress takes this route: recording a message, building the context and scope of
its turn, checking whether a chat session still has to be seeded, and leaving a
sensor note. So do the focus tools, which act on the conversation the companion is
in. Everything else that holds a session id reads, and leaves notes, through
`resolveStoredSessionId`. That follows a channel reset and, inside a turn, maps the
turn's own channel to the session it was admitted to, but never the active context.
A background lane therefore stays in the session it was given while the companion
is in another one.

A contact record holds no session id. It names the channel the person talks on, and
what they say there is stored wherever ingress sent it. Work about a person (their
reflections and daily review, the note a free-time block leaves them) therefore asks
`resolveSessionOfSourceChannel`, which returns the session of the channel's newest
turn record. Other people may be talking in that session too, so
`getRecentSourceMessages` and `getConversationEvidenceWindow` keep only what came in
on the channel itself.

**Captured session owner.** During an admitted turn the runtime stores an owner
identity (logical session id + source channel) in `AsyncLocalStorage` and hands
admitted work a `CapturedSessionReads` object whose operations are bound to that
owner (`manager/captured-session-owner.ts`). Mutable resolution entry points
(`resolveSessionForIngress`, `getActiveContextSession`, `buildContext`, …) assert
no captured owner is present and throw the invariant error otherwise; tool-time
`getActiveContextSessionForTool` is the owner-aware exception that returns the
owner's session mid-turn (`manager.ts#L439-L447`, `L617-L630`).

## 3. Write path: recording turns

All recording funnels through `resolveSessionWriteTarget` (`manager.ts#L404-L433`),
which splits the logical owner (`channelId`) from the immutable physical source
(`sourceChannelId`). An explicit `sourceChannelId` means the caller has already
captured both halves of the write identity — that logical owner is never sent back
through mutable route/active-context resolution, so a live route reset cannot
rebind an in-flight row.

- **`recordUserMessage`** (`manager.ts#L803-L957`): builds turn metadata
  (turnId, requestId, sourceMessageId, replyToMessageId, actorKind) and the
  optional role-envelope preview, classifies channel visibility from the source
  channel envelope, persists the entry (role `user` or, when the authorship guard
  fires, `system`), appends to cross-channel continuity, and mirrors to active
  sessions unless the authorship guard re-tagged the message.
- **Authorship integrity guard.** `detectInternalOriginForUserAttribution`
  (`entry-attribution.ts#L390-L414`) refuses user attribution at append time for
  internal-origin entries: `scheduler` author, `system:`/`internal:` author
  prefixes, intention-appraisal artifacts, and internal reflection requests.
  `recordUserMessage` re-tags the entry to role `system`, logs, and emits
  `session.authorship_guard.retagged` — internal messages can never persist as if
  the partner authored them (`manager.ts#L861-L890`).
- **`recordAssistantMessage` / `recordSystemMessage`** mirror the same shape with
  `actorKind: 'machine_intelligence'` / `'system'`; system recording also accepts
  intake envelope snapshots (`manager.ts#L959-L1126`).
- **`recordToolObservation`** (`manager.ts#L1138-L1230`): screens the RAW tool
  output through `intakeScreening` before persistence (htm9.2). Enforce-mode
  quarantine persists only the fixed withheld-content placeholder, so hostile tool
  output never reaches context assembly, memory extraction, or the
  emotion-appraisal feed; shadow mode persists the original text plus the envelope
  snapshot. A precomputed screening from the scheduler seam is reused instead of
  re-running the side-effecting `screenSync` (which would double the quarantine
  hold). Returns `{ entryId, intakeSnapshot }` so the outbound disclosure seam can
  gate a tool result without re-screening.
- **Fail-closed wiring.** Recording entries that carry intake envelope snapshots
  while `intakeScreening` is off throws — persisting unattributable screening
  state is refused (`manager.ts#L843-L857`, `L1078-L1093`).
- **Persistence boundary.** `shouldPersistSessionChannel`
  (`session-channel-persistence.ts`) excludes `internal:reflection:` channels:
  they never write an L0 journal. User/assistant messages on non-persistent
  channels still append to cross-channel continuity with
  `sourcePersistence: 'non_persistent'`; persisted channels append with the L0
  `sourceEntryId` (`manager.ts#L892-L941`, `L989-L1006`).
- **System lanes.** `appendSystemNote` writes an internal lane
  (`sessionLane.kind 'internal'`) hidden from ordinary context builds, while
  `appendContextSystemNote` writes a context-visible attributed system note
  (`sessionLane.kind 'system_note'`) rendered as `[SYSTEM: ...]`
  (`manager.ts#L1663-L1748`).

## 4. Cross-channel continuity store

`UserContinuityStore` (`src/core/session/continuity.ts`) is a per-user secondary
index over recent messages from ALL channels: one JSONL file `user_<id>.jsonl`
under the sessions directory, with an in-memory cache capped at `maxEntries`
(default 20; the JSONL keeps every row for audit). Each appended row carries a
`continuity` provenance envelope — `continuityUserId`, `sourceChannelId`,
`sourceVisibility`, `sourceRole`, `recordedAt`, optional `sourcePersistence`
(`l0` | `non_persistent`) and immutable L0 `sourceEntryId`
(`continuity-provenance.ts`). `getRecent` filters by disclosure continuity with
the current channel, and `getActiveChannels` returns channels seen within a time
window (default 30 minutes) for mirror fan-out.

The port abstraction (`cross-channel-continuity-port.ts`) has three states:
`wired` (`createUserContinuityPort`), `disabled` (intentionally off), and
`missing_wiring` (store not provided); health reporting distinguishes them. The
wired port:

- merges canonical + fallback user ids chronologically, deduped by content key,
  filtered by channel eligibility, and capped at the request limit
  (`getMergedContinuity`, `manager/context-support.ts#L297-L341`);
- validates each entry's provenance against the current channel
  (`resolveValidatedCrossChannelContinuityProvenance`): the persisted
  sourceChannelId, role, timestamp, and visibility must match the entry, and a
  source channel that conflicts within the same session family (different thread
  of the same `api:`/`telegram:`/`discord:` base) is rejected
  (`cross-channel-continuity-port.ts#L88-L153`);
- resolves frozen continuity copies against their immutable L0 origin rows:
  `resolveContinuityEntryContent` (`continuity-redaction.ts#L124-L200`) re-reads
  the exact source entries by id range and serves the LIVE content; every
  unprovable state — missing source ref, resolver error, absent source, identity
  mismatch, or a redacted source — heals to the `[redacted: source entry removed
  from the session journal]` notice, never the secondary-index plaintext.

## 5. Context assembly (read path)

Context derivation has a single path (E2.2, `manager/context-builder.ts`):
`captureTurnSessionContext` derives the `TurnSessionContextSnapshot` once,
pre-turn (the turn pipeline persists it in the PromptPlan snapshot); `buildSessionContext`
is a pure consumer of that snapshot — there is no parallel live re-derivation
branch. `SessionManager.buildContext` captures inline for direct callers
(`manager.ts#L1536-L1660`). The derivation pipeline:

1. Collect recent entries within the configured history span, through the
   compaction-boundary store and (when enabled) the shared session tail cache.
2. Apply the room content window gate (see §7).
3. Apply the temporal session history window: same-day/recent-hours narrowing with
   a 12-conversational-entry floor and up-to-24-hour backfill so a casual temporal
   cue ("today", "just now") never severs the live conversation
   (`manager-primitives.ts#L241-L277`).
4. Apply focus compaction ranges and observation masking (masked tool
   observations window).
5. Interleave the bonded channel timeline when a channel bond is active (§6).
6. Merge cross-channel continuity entries (provenance-validated, L0-resolved),
   gating room-origin continuity on the presence window.
7. Assemble history to the token budget, render messages with attribution and
   provenance stamps, and let the prompt-assembly sink gate withhold or mark
   entries (§8).

`entriesToMessages` (`manager/context-support.ts#L343-L469`) renders entries as
context messages: minute-resolution `[Weekday MM-DD-YY HH:MM]` stamps wrap
user/system content (never the companion's own assistant turns, which would make
the model mimic the prefix — psfn-framework-2x37.10), mirror notes render as
`[Mirror note from <channel>]`, bonded foreign entries render with the place they
were said in, as `[via Discord]` or `[via the app]` (suppressed when the intake
gate has withheld the content, and never on assistant turns; nothing reads it
back), and public-visibility content is wrapped
as structurally untrusted context. Leading assistant responses without preceding
user/system context are dropped.

## 6. Channel bonding

Channel bonding (`src/core/session/channel-bond.ts`) makes the channels of a
contact operate as ONE logical conversation once the owner has marked their
identities as `bonded`, which the Garden's contact page calls "Cross-channel
capable". Physical session logs stay split per channel: the bond is a read-time
interleave of the other channels' conversational lines into the current channel's
timeline, ordered by time and annotated with the place they were said in. It moves
no message and no session, and replies go where the question came from.

### 6.1 The own conversation

Someone who writes private messages on Discord and also talks in the app has one
conversation with the companion, not two. For a turn in a private one-to-one
channel of a contact, that contact's other private one-to-one channels therefore
count as this conversation. `OwnConversationResolver`
(`src/core/session/own-conversation.ts`) decides which ones, once per turn, and the
answer travels on as data: `OwnConversation`
(`src/shared/contracts/own-conversation.ts`) lists each channel with the ids its
current session is stored under. No model, no request header and no part of an id
has a say in it.

A channel is an own channel only when all of this holds. Otherwise it stays a
conversation of its own, one channel at a time:

1. The turn was written by a `bonded` identity of the contact, on the platform of
   its channel, and belongs to the current session of that channel. The channel is
   private and one to one: no group, no room with a presence window, no companion DM.
2. The platform of the other channel has a `bonded` identity of the same contact.
   So at least two identities are marked, and at least one of them is not the app,
   whose mark the sign-in sets by itself. An archived contact has no identities.
3. The other conversation is stored as `private`. Its own persisted labels say so,
   and a classifier default does not replace a missing one.
4. A bonded identity of this contact on that platform wrote every line with the role
   `user` that is stored in it, not only the lines that are shown, and there is at
   least one. All ids the search index keeps the conversation under count, archives
   included. Lines with an author id of the runtime itself (`scheduler`, `system:…`,
   `internal:…`) prove nothing either way: older conversations keep a few of them
   with the role `user`, from before the authorship guard (§3).
5. It is one to one as well. Companion DMs are never an own channel, and the rules
   for reading in a companion DM are asked first and win.

Rules 4 and 5 are asked of the turn's own conversation too: a platform may call a
chat one to one that somebody else has joined. Only its first message need not find
a line of the person there.

If no other channel passes, the turn has no own conversation and is handled as if
the others did not exist.

- **Which channels are asked.** The channels in the contact's own record, however
  long ago they were used. Each is read through its current logical session (§2):
  what the owner has reset is not part of the conversation.
- **Cost of rule 4.** The search index remembers for each conversation who wrote
  these lines (`readUserLineSpeakers`,
  `src/persistence/sessions/postgres-user-line-speakers.ts`). It asks the database
  once per conversation after a start, with one indexed query, and adds the author
  of every line it stores after that. A conversation whose lines may be missing in
  the index is not proven until the index is repaired.
- **Finding out why a channel stays apart.** `Channel stays a conversation of its
  own` is logged with the channel and the rule that refused it, once per process
  until the reason changes: at debug level, or at info level when it was an own
  channel before.

An own channel counts as "the same channel" wherever something is readable because
it was said or lived in the channel of the turn:

- the timeline (§6.2), and how long ago somebody spoke: the temporal frame and the
  last-message block of the prompt;
- transcripts, in `list`, `resume`, `search` and `grep` of the session tool
  (`src/core/session/session-viewer-access.ts`). The readable ids are those of the
  current session and its archives, never those of a retired session;
- remembered episodes (`isEpisodeVisibleForTurn`), when all of their spans come from
  own channels, and facts, origin-only claims and scratchpad notes that were made in
  one of them.

The audience is exactly the same person, so trust is not asked between own
channels. It decides everything else as before. The set is not persisted: it is a
field of the request context beside `viewerTrustLevel`. A subagent that answers the
turn's conversation inherits it, and it is checked against the session routes again
each time that subagent runs. A shard has a chat of its own and gets none.

### 6.2 The merged timeline

- **What is read.** From an own channel the newest lines, as many as the history
  budget of the current channel estimates for itself, and never more than fit into
  the token budget. Tool lines stay where they are, but a message that she answered
  with a movement alone says so. Lines that the channel's latest compaction summary
  covers are left out. A bonded channel that is not an own one, such as an
  invite-only room only this person wrote in, is found among the Partner's recent
  activity (§4) if its last line is at most 7 days old, and contributes at most 40
  lines.
- **What came before.** The latest summary of each own channel stands in front of the
  history, as untrusted derived context without a time, also when the token budget
  leaves none of that channel's lines. Lines that the budget cuts off can be in no
  summary yet, because each channel is summarized by its own size alone. The prompt
  says about how many there are, and that search finds them.
- **How far back.** Both reach back as far as the history of the current channel does:
  36 hours by default, or the newest five lines if fewer are that young. Of an own
  channel nothing older than 7 days is shown even then. Search and episodes have no
  such limit. A word of time in the message (§5, step 3) narrows the own conversation
  as a whole: all of its channels begin at the same point, and the floor of 12 entries
  counts the entries of all of them.
- **Privacy.** Every line is judged on its own, by its persisted label against the
  current channel. A line of higher privacy never renders in a channel of lower
  privacy, and a line without a readable label never crosses. One room or one
  unlabelled channel therefore affects its own lines only. Lines of a channel that
  is not an own one also need the consent of the trust and memory policy, and with
  two bonded identities none of its private lines cross. While nothing is joined
  (rule 2), marking a single identity does not bring its rooms together either: the
  least private of them decides for all, and one without a readable label shuts all
  of them out.
- **Foreign entry identity.** Merged foreign entries get namespaced negative ids
  (`-Math.abs(id) - 1`, so the "foreign ids are always negative" contract holds
  even for a source id of 0) so id-keyed machinery — current-turn exclusion, leak
  guard, compaction coverage — can never bind them to own-channel entries. They
  carry a `channelBond` metadata marker (source channel + parsed source
  visibility); entries whose metadata envelope cannot be preserved never cross.
- **Redaction.** A turn record keeps where a foreign line was said, not its words.
  They are read again from there, under the rules of §4. When a line has been
  redacted or removed there since, the record shows neither it nor any foreign text
  in the messages of the prompt, and withholds the captured provider request.
  Summaries stay in the record as they were shown, like those of the own channel.
- **Mirror suppression.** Own-log mirror notes whose source conversation is
  interleaved directly are dropped — the originals supersede the truncated mirror
  copies.
- **Ordering.** `sortBondedTimelineEntries` orders by timestamp, own-before-foreign
  at the same instant, then id, then source channel — also used to re-interleave
  after compaction.
- **Compaction isolation.** The compaction trigger and compactor run on the current
  channel's entries only; bonded foreign entries are excluded (they would
  inflate the token total, force foreground compaction, and summarize away the
  Partner's own history while bypassing compaction) and are re-interleaved afterward
  (`manager/context-builder.ts`).

## 7. Presence-windowed room content

Privacy for PRIVATE rooms is enforced at delivery time, never by filtering memory
extraction (`src/core/session/room-content-window.ts`, bead s10rm): an occupant
receives room chat only from their join until their exit. `RoomContentWindowPort`
resolves one of three windows per resolved channel:

- `unwindowed` — serve everything (public rooms and every non-room channel; the
  default when no port is wired is byte-identical behavior);
- `windowed` — serve only content with `timestamp >= floorMs`, the recipient's
  current presence window start (their `companion_presence.since`). Rejoining
  opens a NEW window; earlier-window content is not served (it lives on in
  extracted memory, not the live room context);
- `closed` — serve nothing when not present or unresolvable; fail closed.

`composeRoomContentWindowPorts` lets one manager slot serve multiple disjoint
channel families (companion-room + Discord-voice): the FIRST non-`unwindowed`
verdict wins, and each port must own a disjoint family so one owner's verdict is
never overridden. The gate is applied to EVERY served room surface — history
entries, compaction summaries (by creation time), wake-return artifacts, and
room-origin continuity — while focus knowledge/ranges (untimestamped) are dropped
wholesale on windowed channels. Presence-windowed rooms never channel-bond, since
the bond is a 1:1 continuity surface that must not be widened by foreign timelines
(`manager/context-builder.ts#L205-L297`). `SessionManager.setRoomContentWindowPort`
wires the port (composition sets it only in multi-companion mode;
`manager.ts#L1868-L1881`).

## 8. Intake firewall gating at record and read time

The intake firewall has two session-layer halves:

- **Record time (htm9.2).** Screened surfaces persist the screening's
  `effectiveText` as entry content — enforce-mode quarantine means the hostile
  text itself never lands in the entry — and the `intakeScreening` metadata key
  (`src/core/session/intake-screening-metadata.ts`) carries the envelope
  snapshots (labels, state, decision context) plus mode, withheld flag, and the
  read-time data-marking plan. Downstream consumers (emotion appraisal, memory
  extraction) read WHAT was decided without re-screening.
- **Read time (htm9.3).** `applyPromptAssemblySinkGate`
  (`src/core/session/intake-sink-gating.ts`) checks every entry carrying
  `intakeScreening` metadata against the `prompt_assembly` sink before context
  assembly. In enforce mode a denied entry renders as the fixed, operator-reviewed
  withheld-content placeholder; shadow mode evaluates and audits without altering.
  Malformed intake metadata fails closed in enforce mode (content withheld, error
  logged, never swallowed). Data marking (htm9.13) is applied at READ time so
  markers never exist in persisted content and inbound re-scans only ever see
  forged markers, within a 256 KiB prompt-assembly marking work budget
  (`intake-sink-gating.ts#L224-L318`).

`screenSelfAuthoredMutation` extends the gate to model-authored mutations
(persona, wiki, trust): every string leaf gets its own envelope, the active
turn's envelopes join the proposed-content envelopes (a clean-looking derivative
cannot shed hostile provenance), and a partially wired runtime fails loudly —
empty envelope lists and unscreened sink paths are refused. Persona mutations are
audit-only: CogSec evaluates and audits the exact proposed text but is not an
independent persona authority and must not replace a companion-authored value
(`intake-sink-gating.ts#L84-L205`).

## 9. Entry attribution and turn provenance

- **Read-time normalization.** `normalizeSessionEntryAttribution`
  (`entry-attribution.ts#L309-L370`) re-tags entries when building context:
  explicit `speakerRole` from the turn envelope wins; intention-appraisal
  artifacts classify as system; scheduler authors and internal reflection
  requests classify as system; everything else falls back to the persisted role.
- **Group speaker contract (charter Laws 17–19).** In multi-speaker conversation a
  Partner turn renders with the canonical prefix
  `DisplayName (stableId): <content>` — `formatGroupUserMessageContent` is the
  ONLY code allowed to construct it and `parseGroupUserMessageContent` the only
  code allowed to interpret it (tooling/tests only; runtime trust never parses a
  rendered string back). `stableId` is the trustworthy identity anchor;
  `DisplayName` is cosmetic and sanitized (parentheses, colons, control/format
  chars stripped) but never trusted for identity decisions. Prefix-shaped text
  inside Partner content is neutralized by `escapeAttributionForgery` so a speaker
  can never masquerade as another (`entry-attribution.ts#L22-L198`).
- **Turn provenance.** `buildSessionMetadataWithTurn`
  (`turn-provenance.ts#L70-L106`) persists a `turn` envelope (schemaVersion 1)
  with turnId (UUIDv7), requestId, sourceMessageId, replyToMessageId, role,
  speakerRole, and actorKind (`human` | `machine_intelligence` | `system` |
  `unknown`). `resolveSessionEntryTurnContext` returns the persisted turnId or a
  deterministic backfilled legacy seed and reports `turnRecordExpectation`
  (`not_expected` for `observed_message` entries); malformed JSON or invalid
  field types THROW rather than degrade provenance, and `resolveSessionEntryActorKind`
  throws on unknown actor kinds. `resolveLatestTurnContext` finds the latest
  user/assistant turn's context (`turn-provenance.ts#L149-L212`).

## 10. Session mirroring

`mirrorMessageToActiveSessions` (`manager/mirroring.ts#L50-L128`) fans lightweight
mirror notes into recently active sessions of the same continuity user: after a
user or assistant message lands, every other channel active within the mirror
window (default 30 minutes) receives a truncated (`[Speaker from <source>]:
<text>` capped at 220 chars) system entry with `type: 'mirror'` metadata. Each
target is gated by disclosure continuity between source and target visibility and
by the trust/memory policy (a public-source note never leaks into a private
target). Mirroring is configurable per channel family via
`sessionMirrorChannelOverrides` (exact ids, prefixes, `discord` bare-id matching,
and `*` glob prefixes) and globally via `sessionMirrorEnabled`
(`manager/mirroring.ts#L19-L48`).

## 11. Compaction and the between-turns lane

- **Compaction boundary store.** `createCompactionBoundaryStore`
  (`manager/compaction-boundary-store.ts`) proxies the L0 store so context reads
  see only entries after the latest compaction summary's `coveredUpTo`;
  `insertCompaction` marks summaries as untrusted records and
  `getCompactionSummaries` wraps them as untrusted context, tagging the
  addressable latest summary.
- **Auto-compaction lane.** Between-turns compaction runs on a durable
  `AutoCompactionLane` that foreground turns do not await: the foreground turn
  builds on the last-committed revision and surfaces
  `compactionManifest.pending` plus the `compaction_wait` telemetry marker
  (`manager.ts#L632-L646`). The durable job commits atomically regardless of
  foreground turns (never abandoned). Foreground compaction remains available for
  callers that opt in.
- **Partner-activity wake targets.** `listRecentlyActiveChannels`
  (`manager.ts#L692-L749`) returns channels whose most recent genuine partner
  (role 'user') message falls within the lookback, for temporal wake-note
  fan-out; the store's last-activity-descending order breaks the loop at the
  lookback edge, and each candidate is confirmed by a partner-activity scan that
  grows geometrically (128 → hard ceiling 8192) so a partner turn behind a long
  companion/system tail is not missed.
- **Rolled-out boundaries and artifacts.** `createRolledOutSessionBoundary`
  (`rolled-out-session-boundary.ts`) pairs a logical session id with a cutoff
  timestamp so a time-only lookup can never widen into other logical sessions
  sharing a physical channel; `SessionContinuityArtifactStore`
  (`continuity-artifacts.ts`) persists `checkpoint`/`wake_return` artifacts with
  `task`/`relational`/`life` facets and `wake`/`return` occasions.

## 12. Fail-closed invariants

- A bond never widens anything it cannot prove safe: a channel becomes part of the
  own conversation only when all five rules hold for it, and a line without a
  readable privacy label or of higher privacy than the current channel stays where
  it was said.
- A `closed` or undeterminable room window serves nothing; windowed channels drop
  untimestamped derived content wholesale.
- Malformed `intakeScreening` metadata withholds content in enforce mode and logs
  — never silently serves the raw text.
- Continuity content whose L0 origin cannot be proven renders as the redaction
  notice, never the secondary-index plaintext.
- Recording intake envelope snapshots with the screening service unwired throws.
- Internal-origin user submissions are re-tagged to system at append time; they
  can never persist as partner speech.
- Mutable session resolution under a captured turn owner throws
  `CapturedSessionOwnerInvariantError` instead of silently attributing work to the
  wrong session.
- Session route state that fails strict parsing throws; reads always refresh the
  cross-process snapshot.
- Malformed turn provenance throws rather than backfilling an untrustworthy id.

## 13. Configuration and wiring

- **Continuity.** Composition enables the store only when `enableContinuity` is on
  AND `continuityChannelIds` (channels.json) is provided; the port's eligibility
  filter is the configured channel set. Without a store the port reports
  `missing_wiring` (`src/app/startup/composition/composition.ts#L270-L284`).
- **Intake firewall.** `intake-policy.json` builds one `IntakeSinkGate` per agent
  process (`maybeCreateIntakeSinkGate`) wired into the SessionManager
  (`sessionManager.intakeSinkGate` / `sessionManager.intakeScreening`) and
  threaded to every consequential sink: prompt assembly, memory write, wiki
  write, skill write, persona mutation, trust mutation, and the egress tool guard
  (`src/app/agent/core-runtime.ts#L470-L513`).
- **Room windows.** `setRoomContentWindowPort` (multi-companion mode only); unset
  means every channel is unwindowed.
- **Mirroring / history budgets.** `sessionMirrorEnabled`,
  `sessionMirrorChannelOverrides`, `sessionMirrorMaxChars` (default 220),
  `sessionMirrorActiveWindowMs` (default 30 min); context budgets come from the
  shared adaptive budget profile (`sessionHistoryTokens`, `continuityMessageLimit`
  default 10, `maxHistorySpanMs` default 36 h) and the active temporal frame
  (`configureActiveTemporalFrame`).

## Related pages

- `/openwiki/runtime/chat-turn-lifecycle.md` — where the session write and
  context paths sit inside one end-to-end turn
- `/openwiki/channels/overview.md` — channel adapters that feed
  `recordUserMessage` / `recordToolObservation`
- `/openwiki/runtime/scheduler.md` — scheduler lanes that write through the same
  manager and read continuity / free-time identity
- `/openwiki/memory/overview.md` — L0 archives (the SessionStore) and extraction
  that reads persisted session entries
- `/openwiki/security/attribution.md` — the authorship and attribution trust model
- `/openwiki/faculties/contacts.md` — where bonded contact identities and trust
  levels come from
