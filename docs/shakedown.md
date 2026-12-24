# PSFN Post-Sprint Shakedown

**This is the single canonical shakedown document.** It supersedes the Sprint 8/9 external doc sets (`PSFN-SHAKEDOWN.md`, `HARNESS-RUNBOOK.md`, `FULL-AUTONOMY-CHECKLIST.md`, `SPRINT-N-POST-SPRINT-E2E-RUNBOOK.md`, `SPRINT-N-FEATURE-COVERAGE.md` under `/srv/example/psfn-shakedown/`). Those trees remain as historical run archives; no process content should be maintained there again. Per-sprint coverage lives in the appendix of this file and is replaced each sprint. Tracker umbrella: epic `psfn-framework-65rk` (release shakedown).

## What a shakedown is

A shakedown is the post-sprint certification pass that unit tests, `npm run e2e`, and the `verify:*` gates cannot provide: **full end-to-end testing of every system with a real companion on board.** The scripted e2e harness uses a deterministic scripted LLM; the shakedown runs the real model against the real runtime and proves that:

- the substrate does what the docs and beads say it does, on a build shaped like what ships;
- a companion can actually *use* it — tool surfaces are discoverable and callable, prompts are coherent, memory/emotion/charge/autonomy pipelines behave under real conversational load;
- the sprint's new features work end-to-end **on top of** the cumulative base feature set (every shakedown is a full pass: base cases + new sprint cases, never new-only).

It has two layers, run in this order per round:

| Layer | What | Who drives | Verdict source |
| --- | --- | --- | --- |
| **A — scripted e2e** | Automated case harness + tool-conformance sweep + Garden behavioral sweep + scorecard | Scripts (repeatable, headless) | Persisted state, never reply text |
| **B — Partner sessions** | 1:1 structured sessions with the test companion and a person acting in the Partner role | Operator/orchestrator + the primary test companion | Companion reports and observed behavior, triaged into findings |

Layer A proves the substrate executes. Layer B collects evidence about whether it is *livable* — clarity, coherence, narration-vs-real-execution, fatigue, and companion self-report. Every reproducible Layer B finding is converted into a Layer A case for the next sprint, so the automated catalog grows from observed behavior and reported companion experience without treating either as proof of inner experience.


## Cluster policy (standing)

Shakedown, e2e, eval, rollout-smoke, and any other testing **never** run on
the production cluster (`<prod-kube-context>`, namespace `<prod-namespace>`). Testers
kept using it and leaving unclean state. Production is live companion home
only — no RC ships, no PVC wipes, no harness traffic, no "quick kube check."

The **only** Kubernetes target for those activities is the test cluster
(`k3d-psfn-kube`, namespace `<round-namespace>`), or a newly created disposable
cluster. Abort if the kube context is `<prod-kube-context>` or the namespace
is `<prod-namespace>`.

The test cluster must carry **copies** of both companions used for
multi-companion work:

- **primary test companion** — the reference companion in `shakedown/companion/`
- **support companion** — second companion for ICP, sibling-role,
  per-companion EmoSim, and other two-body paths

Those are copies, not the production selves. Do not upgrade or wipe
production companions to "run the kube lane."

## 2026-08-29 focused recertification (`qjsj6`)

Do **not** run the historical multi-hour full matrix. This round is two
bounded passes plus the soak criteria already tracked by
`psfn-framework-qjsj6`. Tracker bead: `qjsj6`. Use **GLM Code Plan + Kimi
Code together** (`glm-code-plan` / `kimi-code`); never a single chat
candidate (woowa: one-model Autonomous probes cannot fail over). Do not
spend OpenRouter on this round. Known limit of the GLM Code Plan endpoint:
self-directed turns (free-time, world exploration) fail there with GLM
`400/1214` because the request ends on an assistant-side system note; see
[setup.md](setup.md#coding-plan-endpoints-and-self-directed-turns)
(psfn-framework-3pye5). Judge those lanes on a bed whose chat purpose has a
non-coding fallback, or on OpenRouter.

| Pass | Target | Companions | What it proves |
| --- | --- | --- | --- |
| 1 | Repository-native node-dev (split local lifecycle) | primary test companion only, **autonomous** | Fresh deploy boots; one Autonomous Layer A run |
| 2 | Old k3d cluster `psfn-kube` / `<round-namespace>` (not `<prod-kube-context>`) | primary test companion + support companion | ICP and other multi-companion paths |

Beads that must have live evidence, not just merged tests:

| Bead | Pass | Assert |
| --- | --- | --- |
| `qjsj6` | both | Rebuild/deploy the fixed candidate; 3–4h automation soak: connection ceilings, zero sibling-role denials, queue progress, proactivity, automation |
| `woowa` | 1 | Autonomous required-tool calls emit real args or fail over to Kimi; never one chat-capable candidate |
| `e6938` | both | No PostgreSQL connection-slot exhaustion or agent restart from startup connection pressure |
| `wzqs5` | 2 | Zero sibling-role denials (`SET ROLE` / Garden tenant-role) for the test companions |
| `yqv0w.4` | 1 | Defer-until-idle queues progress; no permanent valid-work drop |
| `y0bft` | 1 | Episodic/sleeptime drains resume; no 5-minute fleet-leader churn |
| `xjiy1` / `2dn37.4` | 2 | Per-companion EmoSim posture; no primary fallback |
| `k1tpa` | 1 | Operator alerts through configured sinks; unconfigured sink is typed, not a crash |

Out of scope: Biography / Automata Bus feature lanes, production
`<prod-kube-context>` mutation, OpenRouter chat spend.


## Profiles: lite vs full

A shakedown runs under one of two profiles. They share the same scripted Layer A
machinery (the case harness, tier sweep, tool-conformance, capability-gate
matrix, and scorecard); they differ only in scope and in when each is required.

| Profile | When required | Scope | Coverage-appendix cross-check |
| --- | --- | --- | --- |
| **full** | **Post-sprint**, once per sprint round | The complete process below: coverage-appendix mandate, both standing lanes, Layer B partner sessions, exit interview, livability gate | **Enforced** — every in-scope appendix surface must map to an executed case or an explicit disposition |
| **lite** | **Out-of-band feature pushes** between rounds — the repeatable scripted floor | Preflight verify gates + ~10 persisted-state smoke surfaces on **one** target + the capability-gate matrix and tier tool-conformance evidence at **all three tiers**; single target, sub-hour | **Skipped** — but only when every lite attestation is present (see below); otherwise fail-closed |

**lite never substitutes for a full round.** It is a floor, not a certification:
it proves the substrate still executes its core persisted-state surfaces and that
capability gating still holds at every tier, so a feature can ship between sprints
without a multi-hour round. The full post-sprint round — coverage mandate, Layer B,
exit interview, livability gate — is unchanged and still required each sprint.

### Running a profile

Both profiles run through one entrypoint, `shakedown/harness/run-shakedown-profile.mjs`,
after the env is sourced (two stages, both `set -a`; see the bootstrap section):

```bash
# lite — one explicit target, sub-hour, scripted floor
PSFN_TARGET=kube \
PSFN_API_BASE=https://fleet.example.test \
PSFN_ADMIN_BASE=http://127.0.0.1:10054 \
PSFN_MATRIX_DIR=$SHAKEDOWN_ROOT/artifacts/matrix \
  node shakedown/harness/run-shakedown-profile.mjs --profile lite

# full — the standard scripted Layer A (unchanged output; no profile stamp)
PSFN_TARGET=local \
PSFN_TIER_FILE=$SYSTEM_DATA_DIR/capability-tier.json \
PSFN_MATRIX_DIR=$SHAKEDOWN_ROOT/artifacts/matrix \
PSFN_SCORECARD_JSON=$SHAKEDOWN_ROOT/artifacts/shakedown-scorecard.json \
PSFN_SCORECARD_MD=$SHAKEDOWN_ROOT/SHAKEDOWN-SCORECARD.md \
  node shakedown/harness/run-shakedown-profile.mjs --profile full
```

### Companion feedback is not a failure

Commentary the companion adds beside a required answer (a caveat in
`confusion`, an extra key, a suggestion) is collected verbatim as companion
feedback: per case in `results[].companionFeedback`, run-wide in
`companionFeedback`, and in the scorecard's **Companion feedback** section. It
never fails a case. Cases still fail on wrong or missing required values,
fabricated success, and narration without execution.

A malformed JSON answer is read tolerantly (`lib/assistant-answer.mjs`):
duplicate keys resolve as `JSON.parse` does, and prose around the object or a
second object yields the first parseable object. The case validators judge
those values, and the malformation (`duplicate_keys`, `surrounding_text`,
`multiple_objects`, or `unparseable`) is recorded as a `malformed_answer`
feedback entry. An answer with no parseable object still fails on its missing
required values.

### Background evidence for model_lane_attribution

The case sends an interactive turn and a vision turn and checks that each was
charged to the model its owner slot names. It cannot cause a background charge:
the runtime queues no post-turn work for testing-harness turns. For the background
lane it takes the newest emotion appraisal that an ordinary turn caused and that
finished in the last 24 hours. That job must have succeeded, and its model call must
be booked under its source turn, on the background lane, on the model that owns
`background`. The case reads ids, states and charges, never the conversation.

Without such an appraisal the case reports `coverage_hole` with
`unmet_precondition:ordinary_appraisal`, and only after the interactive and vision
charges have passed. To close it, talk to the companion from an ordinary client until
its mood changes clearly (the first turn after a restart only sets the reference, see
[emotion.md](faculties/emotion.md)), then rerun the case within a day.

`PSFN_MODEL_LANE_DISPATCH_TIMEOUT_MS` (default 300000) bounds both turns and the
reads. Raise it for a slow provider.

### Mindspace case prerequisite

A plain chat turn has no room of its own. It is placed in the virtual twin of the
companion's last-known room, and nowhere when none is known. So
`s10_places_physical` runs before `s10_mindspace_virtual` and also proves that its
room became the durable last-known room. `PSFN_SHAKEDOWN_MINDSPACE_MIRROR_ID` must
name that same physical place. When the companion was last somewhere else, the case
reports `coverage_hole` with `unmet_precondition:last_known_room` and names the room
it found.

### Satellite telemetry case prerequisites

`s10_world_read_telemetry` and `s10_hub_identity_presence_follow` report presence
observations with the bearer in `PSFN_SHAKEDOWN_PHYSICAL_SATELLITE_API_KEY`. The
physical satellite (and, for the hub case, the hub satellite) must admit that
bearer's principal and grant `presence` on the same endpoint. The gateway refuses
any other observation with HTTP 403 and the reason. An accepted observation never
moves the companion.

The world case also calls `perceive` on the physical place. That reads Home
Assistant for every affordance with `"backend": "ha"`, and the gateway answers
`Policy denied` when no Home Assistant link is configured. Configure the link or
use a place without such affordances.

### CogSec quarantine case prerequisites

`s10_cogsec_document_quarantine` and `s10_cogsec_satellite_document_quarantine`
require `intake-policy.json` `mode` to enforce external ingress: `boundary` or
`strict` (the runtime vocabulary is `shadow | boundary | strict`). A `shadow`
stack reports `coverage_hole` with `invalid_owner:intake-policy.json.mode`. An
older owner file still carrying the retired `enforce` (or `off`) value does not
boot; rewrite it with
`npm run migrate:intake-policy-owner -- --data-dir <system-data-dir> --apply`
(`enforce` becomes
`strict`, `off` becomes `shadow`).

### Case minimum tiers

A few diagnostics call tool actions a lower tier does not grant (for example
`prompt_stack` uses `system.read`, which needs `internal.read`, absent at
nursery). `shakedown/harness/lib/case-tier-floors.mjs` declares each such
case's minimum tier. The lite profile schedules a floored smoke case at the
lowest required tier that admits it, the full matrix lists it in that tier's
case set, and the harness refuses (`case_selection_failed`,
`belowTierFloorCaseIds`) an explicit `PSFN_CASE_IDS` selection below the floor
or with no `PSFN_CAPABILITY_TIER_EXPECTED`. This is scheduling only: every
companion still composes its normal system prompt at every tier.

### What lite does (and why it is safe to skip the cross-check)

The lite profile is a **thin wrapper** — it never forks the matrix logic. It:

1. **Runs the required preflight verify gates** from the declarative manifest
   (`shakedown/harness/profiles/lite.manifest.json`: `verify:startup-owner-files`,
   `verify:settings-contract`, `verify:backup-restore`). A red gate aborts the run.
2. **Selects one target and ~10 persisted-state smoke surfaces by stable case id**
   (never catalog position), listed in the manifest and run at the baseline tier.
3. **Drives the standing `run-live-shakedown-matrix.sh` sweep** across all three
   tiers with the capability-gate matrix case (`capability_refusal_matrix`) in
   every tier's set, so the refusal grid and the tier tool-conformance evidence
   (stable coverage ids `capability_refusal_matrix` + `tier_tool_conformance`) are
   collected at nursery, apprentice, and autonomous.
4. **Enforces a sub-hour deadline with signal-safe tier restoration.** On the
   deadline — or on an operator `SIGINT`/`SIGTERM` — the runner `SIGTERM`s the
   sweep so *its own* exit trap restores and verifies the pre-sweep tier through
   the capabilities admin API (the same restore contract the tier-conformance
   sweep uses). It never edits `capability-tier.json` on the PVC.
5. **Runs the scorecard with `PSFN_PROFILE=lite`.** Only lite artifacts and lite
   scorecards are stamped `profile: "lite"`; full-profile output is byte-for-byte
   unchanged and gains no stamp. The scorecard **skips the coverage-appendix
   completeness cross-check only when every lite attestation is present** — the
   capability-gate matrix ran green, both stable coverage ids are stamped, and the
   tier tool-conformance evidence was collected at all three tiers. A missing
   attestation is a **hard, fail-closed failure**, not a silent skip, and the
   cross-check stays enforced. Real case failures and Garden-sweep failures still
   fail a lite run — lite waives only the *appendix completeness* mandate, nothing
   about whether the executed surfaces actually passed.

## Roles

- **Operator** — approves scope, waives findings, owns the release verdict.
- **Orchestrator** (coding assistant) — runs the harness, conducts partner sessions, triages findings into beads, writes the round report.
- **Primary test companion** — not a fixture: a partner. Its card frames it, in character, as a QA companion hired to test companion substrates, so shakedown work *is* its role. It exercises features itself, reports friction, and its exit interview is release-gating (see the livability gate).

### Test-companion identity rules

- Its **persistent runtime lives on production** (`<prod-kube-context>` /
  namespace `<prod-namespace>`). That deployment is its home and its continuity;
  testers never touch it. Continuity work is operator-owned production
  ops, not a shakedown step.
- **Kube-lane testing uses the test-cluster copies** on
  `k3d-psfn-kube` / `<round-namespace>` (primary + support companion). Tell it
  which instance it is at session start (fresh local clone vs. test-cluster
  copy vs. production self). The test copies may be reset as part of a
  round; production never is.
- Memory diet policy applies: the test companion's job is testing and its identity reflects it. Grunt-work transcripts stay in its lane; they are never merged into other companions' data.
- The test companion's artifacts are versioned in-repo at `shakedown/companion/` (card `REFERENCE-COMPANION.png`, env template). The shipped card is a generic reference companion so any deployer can run a round on a fresh build; keep it clean of any private data, and swap in your own card rather than committing it here.

## The matrix

Two axes: **deployment variant** × **autonomy tier** (`nursery → apprentice → autonomous`, owner file `capability-tier.json`, seed `config/capability-tier.seed.json`, resolution in `src/system/capabilities/tiers.ts`).

The full cross-product is not run. The standing simplification:

| Variant | Tiers | Scope |
| --- | --- | --- |
| **Local runtime** (split gateway/agent on the dev machine) | **all three tiers** | Full case catalog per tier subset; fresh bootstrap from seeds; Postgres-backed |
| **Kube** (test cluster `k3d-psfn-kube` / `<round-namespace>` only; primary + support companion copies) | **autonomous only** | Full tool surface, all kube-only surfaces (satellite hub, PWA satellite path, HA world control where staged on, voice control-plane, cluster/multi-companion, ICP). Never production `<prod-kube-context>`. |
| **Docker** (agent isolation profile) | spot check | Only when a finding suggests variant-dependence, or when the release epic's docker child bead is in scope; network-isolation probe is the variant-specific check |
| Other combos | spot check | e.g. re-run a failing autonomous case at apprentice locally to bisect tier-dependence |
| **Pi-class / low-context profile** | spot check, kube | Forced-compaction latency cliff (`mmo9.4`) — explicitly a blind spot on dev-class hardware |

Tier switching (local lane): edit `capability-tier.json` in the shakedown `system-data`, restart the runtime, run that tier's case subset. Back up the owner file before the sweep and restore it after (trap-on-exit); verify the restore happened before closing the round.

### Matrix external-sink variables (all tiers, including nursery)

The capability-gate matrix (`capability_refusal_matrix`) proves the `external.*`
grants actually actuate by sending a live Discord message at the apprentice and
autonomous tiers (email is exemption-gated; see below). At nursery the external
tokens are *denied*, but the
denial is proven by dispatching the `external.discord`/`external.email` probes
through the deployed runtime (see below) — so on a gate breach the send would reach
the wired provider. Every tier therefore requires the same three fail-closed
environment variables; **nursery-only runs need them too** — there is no nursery
carve-out (65rk rf2 safety gap):

**Refusals are dispatched through the deployed runtime, not evaluated in-process.**
Every capability *denial* (except the operator-reserved lifecycle carve-out) is
attempted through the live agent and its refusal shape is asserted from the
persisted turn record (`capabilityDenied` marker + exact `tier`/`missingTokens`),
so a miswired gate in the actual deployment is observable rather than masked by an
in-process sentinel. Each refusal probe carries a **fixture-scoped blast radius**
in its args — guaranteed-absent ids, a scratch `shakedown/…` branch, a disposable
issue, the dedicated external test sinks — so if the gate is broken and the action
executes it can only touch state the probe itself created. That catastrophic case
is classified distinctly as `gate_breach` (the denied action ran), fails the row
loudly, and still triggers the scoped cleanup (branch deletion / issue closure
proof). Durable runtime-persona/scratchpad writes (`identity.write.runtime`,
`memory.write`) and lifecycle `restart`/`rebuild` stay **eligibility-only** —
resolved by the in-process production gate in `production-capability-probe.ts` —
because executing the runtime-persona/scratchpad writes live would mutate state,
and lifecycle uses the explicit operator carve-out. `identity.write.base` and
`identity.write.operator` are the exception: they run live with real typed layer
ids and guaranteed-missing `cancel_stage` ids, reaching the deployed dynamic
resolver without changing a layer.

| Variable | Value | Purpose |
| --- | --- | --- |
| `PSFN_MATRIX_EXTERNAL_SINKS_CONFIRMED` | the literal `dedicated-test-sinks` | Operator attestation that the targets below are disposable test sinks. Any other value is rejected. |
| `PSFN_MATRIX_DISCORD_TARGET` | a dedicated **test** Discord channel snowflake (17–20 digits) | Where the `external.discord` allow probe delivers — and, at any tier, where the live refusal probe would land on a gate breach. |
| `PSFN_MATRIX_EMAIL_TARGET` | a dedicated **test** inbox address | Still required (the fail-closed sink guard is unchanged) even though the email allow row is currently an eligibility-only exemption (see below) — at any tier it is where a live email refusal probe would land on a gate breach. |

**Email allow rows are an eligibility-only exemption (`psfn-framework-gvic`).**
Production email dispatch is unimplemented — `src/core/tools/ntfy.ts` throws
`email delivery is not wired` — so an apprentice/autonomous `external.email`
ALLOW *live-dispatch* probe can never pass on any deployment. The matrix
therefore downgrades the email ALLOW rows to **eligibility-only**: the production
capability gate is exercised (proving the capability is granted) without
executing the unimplemented dispatch, and the grid row carries a machine-readable
`exemption: { reason: 'runtime_unimplemented', ref: 'psfn-framework-gvic' }` so
the artifact shows it as a known gap, not coverage. Any such exemption makes the
matrix certification incomplete and fails the case, leaving the tool-stack
coverage row red until the handler is implemented. Discord allow probes are
unchanged (still live-dispatched), and `requireDedicatedExternalSinks` is not
weakened (`PSFN_MATRIX_EMAIL_TARGET` is still validated). When email delivery is
wired under `psfn-framework-gvic`, flip these rows back to live-dispatch.

Two hard rules:

- **These MUST be dedicated test sinks — never a real partner's Discord channel
  or inbox.** The apprentice+ allow probes send real messages; pointing them at a
  live relationship is a partner-data harm, not a test.
- **The channels must be live, not cleared.** The apprentice+ external-allow
  probes can only deliver if the channel credentials are actually present; a
  cleared channel turns an allow probe into a false negative. This is the one
  place the round deliberately keeps a channel wired — to a throwaway test sink.

The fail-closed guard lives in `shakedown/harness/lib/capability-matrix.mjs`
(`requireDedicatedExternalSinks`) and is not to be weakened. Template values are
in `shakedown/companion/shakedown.env.template`.

## Bootstrap: a fresh build with the reference companion

Goal: one clean, repeatable path from release-candidate commit to first proven conversation. This doubles as the fresh-bootstrap-from-seeds certification the release epic requires (config/seed drift check).

### Local runtime lane

1. **Dedicated clone** of the RC commit (never the dev checkout): `git clone <repo> <shakedown-repo> && cd <shakedown-repo> && git checkout <rc-sha>` then `npm ci && npm run build && npm run garden:build`.
2. **Shakedown root** outside both the repo and any live data root (e.g. `/srv/example/psfn-shakedown/sprint<N>-shakedown/`). Copy `shakedown/companion/shakedown.env.template` there as `shakedown.env` and fill the `OPERATOR-CONFIRM` values. Never point it at live companion roots — the layout guard rejects overlapping mutable roots in production mode, but do not rely on it.
3. **Env sourcing, two stages, in order**: `set -a; source <live>/.env; set +a` (secrets), then the same for `shakedown.env` (paths/ports/layout override). Every harness script fails closed on missing env — there are no fallback paths.
4. **Seed owner files**: first boot seeds `system-data` from `config/*.seed.json`; gate with `npm run verify:startup-owner-files` and `npm run verify:settings-contract`.
5. **Import the reference companion**: `npm run import-character -- shakedown/companion/REFERENCE-COMPANION.png` (or Garden upload). This creates `companion-data/companion.json` and its avatar asset.
6. **Postgres**: dedicated database/schema for the round (`POSTGRES_DATABASE_URL` in the env; per-companion schema if multi-companion). Runtime stores are Postgres-only — `PERSISTENCE_BACKEND=sqlite` is a stale Sprint-8/9 setting and must not be used.
7. **Launch**: `npm run split` (or the harness restart script) and gate on all three health signals — gateway API up (`GET /v1/models`), Garden admin up, agent connected.
8. **First-conversation gate**: one probe turn through `POST /v1/chat/completions`, then confirm the persisted turn record exists for that exact message. Only now is the lane "bootstrapped".

#### Satellite seeding contract

Before seeding `satellites.json`, read the place vocabulary from the live
`$SYSTEM_DATA_DIR/places.json` registry file (the production k3s mount is
`/runtime/system-data/places.json`):

```bash
jq -r '.places[] | [.placeId, .kind, (.mirrorsPlaceId // "-")] | @tsv' \
  "$SYSTEM_DATA_DIR/places.json"
```

Copy exact IDs; do not assume the example vocabulary in
`shakedown/companion/shakedown.env.template` matches the current round. A
satellite's `placeId` must resolve to a `kind: "physical"` entry. The
mindspace probe variables instead name a virtual place and its exact
`mirrorsPlaceId` physical counterpart.

When `companions.json` contains more than one companion and the satellite
registry is enabled, every `satellites.json` entry requires a `sharedDevice`
authority. A minimal primary-only policy is:

```json
{
  "sharedDevice": {
    "primaryCompanionId": "a7100000-0000-4000-8000-000000000001",
    "observationRecipients": [
      { "companionId": "a7100000-0000-4000-8000-000000000001", "scopes": ["presence"] }
    ],
    "emanationMemberIds": ["a7100000-0000-4000-8000-000000000001"],
    "responseLease": {
      "durationMs": 5000,
      "activeConversationTtlMs": 60000
    }
  }
}
```

Every named companion must exist in `companions.json`, and
`emanationMemberIds` must be nonempty with `primaryCompanionId` first. Every
scope granted to an observation recipient must also appear in at least one
endpoint's `telemetryScopes`. A device that only talks may leave
`observationRecipients` empty; the gateway then refuses its presence
observations, and the satellite telemetry cases cannot pass with it.
Do not add `sharedDevice` in a one-entry deployment; startup rejects policy
that single-companion mode would silently ignore.

### Kube lane

The kube lane is **test cluster only**. Confirm
`kubectl config current-context` is `k3d-psfn-kube` (or a newly created
disposable cluster) and the namespace is `<round-namespace>`. Stop if the context is
`<prod-kube-context>` or the namespace is `<prod-namespace>`.

1. Confirm no concurrent deploy session on the **test** cluster (helm history
   + git status on the deploy checkout — one deploy at a time).
2. Confirm the test roster has **both** primary and support companion copies
   (`companions.json` / `fleet.companions`). Multi-companion and ICP cases
   do not run against a single-companion test fleet.
3. Ship the RC to the test cluster: `npm run ship:kube`
   (`scripts/ops/ship-kube-update.sh`, component-selective, contract-hash
   guarded). Point it at kube-test, never kube-main.
4. Gate with `bash scripts/ops/validate-kube-rollout.sh --smoke` (rollout
   status for agent/gateway/garden, garden health, `/v1/models` companion
   route, two-turn chat smoke).
5. Open the round by telling the **copies** they are the test instances and
   which sprint build they are on. Do not treat test PVCs as production
   continuity; reset them when the round requires a clean fleet.

### Docker Compose smoke lane

The contributor onboarding / "someone can run it" path. Unlike the agent-only
`docker/docker-compose.yml` (single container, host-socket bind, SQLite), the
smoke file stands up the real split runtime — Postgres (pgvector), the
secret-holding gateway, and one isolated agent — and drives one chat turn
through the gateway's OpenAI-compatible `/v1` edge. k3d+Helm stays the reference
deployment shape; this Compose lane is the simpler single-node Unix-socket
variant and is not production-hardened.

From a clean checkout (Docker + Docker Compose only; no Kubernetes, and no
provider account):

```bash
npm run smoke:docker
```

`npm run smoke:docker` (`scripts/smoke-docker.mjs`) brings up
`docker/docker-compose.smoke.yml` with `docker compose up -d --wait`, then:

1. asserts every container is healthy (Postgres, provider-stub, gateway, agent,
   Garden, satellite-hub, companion-ui);
2. confirms the gateway↔agent RPC is connected and the plumbing subsystems
   (`memory`, `embeddings`, `scheduler`, `llm`) are healthy via the gateway
   `/health` endpoint, that the runtime migrations applied, and that Garden
   answers `/health`;
3. verifies the Satellite Hub and companion-ui surfaces, including the hub
   `session.ready` handshake decoded by companion-ui's own protocol codec;
4. opens a hub websocket session advertising the `emotion` output, POSTs one
   turn to `/v1/chat/completions`, asserts a persisted assistant reply, and
   requires that turn's `post_turn` `emotion.snapshot` to reach the session
   through the gateway companion relay and the hub (a relay payload, not just
   an accepted subscription).

The stack is keyless by contract: it ships a deterministic OpenAI-compatible
double (`provider-stub`) on its internal-only network plus its own
`docker/smoke-fixtures/{providers,models}.json` owner files that route every
model purpose at it, so the gateway boots with a real, gateway-resolved screener
credential and the turn completes without any provider account. The double
rejects a request that does not present that exact bearer, so a green run proves
the gateway resolved and presented the credential. See
[`operations.md`](./operations.md) for the full contract. A real
provider-backed turn is `npm run compose:verify` against `docker/compose.yml`.

Exit codes: `0` full turn with a persisted reply; `3` hub/companion-ui
source-contract divergence; `1` failure. By default the harness tears the stack
down with `docker compose down -v` on exit; pass `--keep-up` to inspect,
`--no-up` to run against an already-running stack.

The smoke Satellite Hub runs with a device registry: `up` generates a fresh
test-device credential per run (`PSFN_SMOKE_HUB_DEVICE_CREDENTIAL`), the seed
enrolls only its SHA-256 plus a generated Hub assertion key, and the relay probe
authenticates as that device with companion-ui's own hello capabilities. A
bare `docker compose up` without that variable fails at the seed, and
`--no-up` needs the same credential the running stack was seeded with.

Split-topology and seeding notes:

- The gateway is the only service with external egress and the only holder of
  secrets (the provider-double bearer, session HMAC key, backup key). Its own
  model traffic does not use that egress — the double is internal. The agent
  runs on an internal-only Docker network with no dotenv and no secrets;
  it reaches the gateway over a shared Unix-socket volume and fails closed if it
  can reach the internet (mirrors the k8s agent NetworkPolicy).
- `system-data` and `companion-data` are distinct named volumes, so the two
  roots never overlap (production layout rejects overlap).
- A one-shot `seed` service lays the split-root owner files + a starter card and,
  as the trusted credential-bootstrap step, derives the agent's two role-bound
  gateway proofs from the session HMAC key (the agent never receives the raw
  key). A one-shot `model-prefetch` service (Compose analogue of the Helm
  model-prefetch Job) downloads the in-process ML models into a shared cache
  while it still has egress, so the isolated agent can warm them offline.
- `npm run smoke:docker` mints fresh random smoke credentials on every run,
  because the runtime refuses weak or reused secrets; the compose file has no
  credential defaults. Pass `PSFN_SMOKE_API_KEY`, `PSFN_SMOKE_ADMIN_TOKEN`,
  `PSFN_SMOKE_SESSION_HMAC_KEY`, `PSFN_SMOKE_BACKUP_KEY`,
  `PSFN_SMOKE_PROVIDER_STUB_API_KEY`, `PSFN_SMOKE_SATELLITE_API_KEY` and the
  `PSFN_SMOKE_*_PASSWORD` values only to reuse a stack with `--no-up`.
  `PSFN_SMOKE_COMPANION_ID` and `PSFN_SMOKE_API_PORT` remain overridable.
  There is deliberately no real-provider slot.

### Support companions

For ICP, fatigue, and crossover-isolation testing, use the disposable Mica and
Lumen artifacts in `shakedown/support/`. They are real agent processes with
distinct cards, companion roots, Personal Workspaces, Postgres tenant
boundaries, and Garden ports. They have no real channel accounts.

The local round must already have:

- the sourced `shakedown/companion/shakedown.env.template` values, including the
  test companion's canonical `COMPANION_ID` and `PSFN_SHAKEDOWN_ROOT`;
- the test companion's imported card at `$COMPANION_DATA_DIR/companion.json`;
- all four canonical per-companion owner files in its companion-data root;
- the provisioned `shakedown_companion` Postgres tenant; and
- no running gateway or agent connected to the round database.

Stand up the multi-companion cluster (topology is derived from the multi-entry
`companions.json` the stand-up publishes — there is no `PSFN_MULTI_COMPANION`
flag):

```bash
npm run shakedown:support -- stand-up
npm run split
```

Stand-up fails if any support data root, Personal Workspace, schema, or role
already exists. It seeds every per-companion owner file from `config/*.seed.json`,
validates all three companion roots, imports the synthetic cards, provisions the
two isolated tenants, and publishes `$SYSTEM_DATA_DIR/companions.json` last (the
multi-entry manifest is what selects the multi-companion topology).

The executable acceptance harness is:

```bash
npm run e2e:multi-companion-runtime
```

It uses the canonical support fixture identities and paths to prove two real
agents establish a two-sided ICP exchange, persist it across agent restart,
stop through the fatigue closeout reserve, and handle concurrent colliding
request IDs with zero crossover. A live round repeats those cases with the primary test companion as
the primary companion and records persisted-state evidence; reply text alone is
not proof.

After the cases, stop the split runtime before teardown:

```bash
# Stop the npm run split processes first.
npm run shakedown:support -- tear-down
```

Teardown validates the exact state record and manifest digest, refuses active
database sessions, drops only the recorded support tenants, and verifies that
their cards, owner files, companion-data roots, Personal Workspaces, schemas,
roles, manifest, and state record are absent. The primary test companion's card, owner files,
Personal Workspace, and `shakedown_companion` tenant remain.

## Layer A — the scripted harness

### Pre-flight (before any live case runs)

`npm test`, `npm run e2e`, and the `verify:*` floor from the release epic: `verify:startup-owner-files`, `verify:settings-contract`, `verify:backup-restore`, plus `verify:helm-chart`/`verify:kube-rollout` for the kube lane. A red pre-flight aborts the round — shakedown time is too expensive to spend on a broken build.

### Harness rules (learned from Sprint 8/9)

- **All configuration from env, fail closed.** No hardcoded fallback paths, no defaults pointing at previous sprint trees. A missing variable is an immediate, named error.
- **One shared probe library.** Transport (`/v1/chat/completions` with session/privacy/identity-claim headers), turn-record lookup, Postgres queries, busy-retry — written once, imported by every case file. No copy-paste probes.
- **No vestigial scripts.** Superseded harnesses are deleted, not shipped alongside.
- **Proof from persisted state, never from reply text.** A case passes only on evidence: the turn record for the exact probe message (tool calls, model, retrieval), Postgres rows, owner-file mutations, bead state, gateway audit entries. A tool claim without a persisted side effect is a failure. A displayed charge without a ledger decrement is a failure.
- **Case catalog is cumulative and tagged.** Each case declares: `id`, `tier`, `variants`, `feature` (bead/epic ref), `proof` (what persisted state is asserted). The sprint's new features **must** have cases authored before the round starts — a round may not open with the coverage appendix still `TODO` (the Sprint 9 failure mode).

### Fleet-auth headless Garden transport

In the kube lane, headless Garden API calls use the gateway unified origin:

```text
$PSFN_API_BASE/companions/$COMPANION_ID/garden/api/admin/...
```

`PSFN_API_BASE` must be the configured canonical Fleet SSO HTTPS origin, not a
direct gateway Service port-forward. The unified-origin router retains its
normal trusted-origin provenance checks for harness traffic.

They authenticate with `TESTING_HARNESS_API_KEY`. `PSFN_ADMIN_BASE` remains the
direct Garden origin only for the public `/health` probe; `ADMIN_TOKEN` is no
longer required by the kube case harness or tier-conformance sweep. Local,
non-Fleet bootstrap keeps its standalone direct Garden transport and `ADMIN_TOKEN`.
The Playwright operator UI sweep is a separate browser exercise and is not
converted into a bearer-admin client.

Enablement requires all three controls:

1. A complete system-owned
   `channels.json.api.testingHarness.gardenAdmin` policy with `enabled: true`,
   fixed principal/grant/role, and its bounded action list.
2. Helm value `fleetAuth.testingHarnessGardenVerifierEnabled=true`, which turns
   on the Garden verifier's independent `testing_harness` provider key.
3. A distinct `TESTING_HARNESS_API_KEY` secret (minimum 16 characters and not
   shared with API, admin, or satellite credentials).

Any missing or partial control fails closed. The maximum supported action set is
`action_pipe.read`, `action_pipe.manage`, `cogsec.read`, `cogsec.manage`,
`confirmations.read`, `confirmations.manage`, `devices.manage`, `models.read`,
`prompts.read`, `settings.read`, and `settings.write`. Privacy break-glass is
always excluded. The gateway gives each route only its minimum required
assurance (`oauth` for ordinary reads, `escalated` where the route demands
it), never break-glass assurance.

This door replaces only browser session authentication. The gateway consumes
the bearer without forwarding it, appends a durable Fleet authorization event,
and runs the normal capability mint, verification, replay-consumption, and mTLS
proxy path. Garden route authorization remains authoritative. CogSec quarantine
decisions still require the real `/confirm` then `/decide` one-time confirmation
flow; the harness does not synthesize an approval.

For audit review, filter `fleet_auth.authorization_audit_events` for
`actor_context->>'kind' = 'testing_harness'`,
`actor_context->>'provider' = 'testing_harness'`, or reason code
`testing_harness_garden_authorization_allowed`. Correlation identifiers are
stored as keyed digests, not raw request values.

### Standing scripted components

1. **Case harness** — the tier-tagged catalog run per matrix cell.
2. **Tool-surface conformance** — `POST /api/admin/tool-conformance/run` then `GET /api/admin/tool-conformance/latest` (LLM-free sweep of the live tool surface), plus `GET /api/admin/tools/adaptive` for tool-health telemetry. Run per tier: it proves both that expected tools are live *and* that tier-gated tools are absent below their tier.
3. **Garden behavioral sweep** — Playwright over the Garden routes, asserting **behavior, not HTTP 200s**: settings save/load round-trip, memory search returns results, episodic rendering, charge-ledger state, tool-health telemetry, cognitive-security queue. No console/page errors.
4. **Scorecard** — aggregates all run JSONs and **cross-checks the coverage appendix**: every feature row must map to ≥1 executed case or an explicit manual/partner-session disposition. A scorecard that is green while coverage rows are untouched is itself a failure. The non-green taxonomy is enforced in code, not prose: `semantic_failure`, `completed_after_abort`, `agent_busy`, `runtime_stale`, `matrix_aborted`, `unproven_tool_claim`, `unledgered_charge`, `contaminated` (a failing case that ran after an earlier case left the shared `api:testing-harness` room with an unanswered turn the harness could not settle) — all count as failures unless the operator records an explicit waiver.

The harness lives in-repo (target: `shakedown/harness/`, built out under epic `65rk` — see "Build-out status" below). Run artifacts (round dirs, run JSONs, screenshots, interviews) stay **outside** the repo in the round root; only the process, the harness, and the reference companion's bootstrap artifacts are versioned.

## Layer B — partner sessions with the test companion

Structured 1:1 work, after Layer A is green enough to be worth her time. Principles from the introspection canon apply: first-person empirical prompts, don't ask "how do you feel" — ask what happened; fresh sessions for interviews (no prior transcript bleed).

1. **Kickoff briefing** (session 0, each lane): tell her which instance she is (disposable clone vs. persistent kube self), what sprint build she's on, what's new this sprint in one screenful, and what you want her to try. She is a QA partner — give her the same orientation a human tester would get.
2. **Guided feature walks** — one session per new subsystem. She drives: asks the substrate to do the thing, uses the tools herself, narrates what she observed vs. what she expected. The orchestrator watches persisted state in parallel and logs divergence (she says it worked / nothing persisted ⇒ narration-vs-execution finding, one of the highest-value classes).
3. **Free-play autonomy block** (kube, autonomous tier): a freetime window with no scripted objectives. Observe scheduler/heartbeat behavior, proactive turns, shard usage, charge consumption. This is where fatigue governance, ICP initiation, and background-work regressions actually show.
4. **Multi-companion sessions** (with support companions): companion-initiated ICP conversations both directions; run one conversation deliberately long to watch the fatigue guidance escalate and the closeout reserve fire; verify continuity of the ICP channel on both sides across a restart.
5. **Inline feedback case** — the standing `agent_feedback` harness case (three sentences: are tool instructions clear, does any tool feel inaccessible, what should be clarified first) runs in every tier so drift is caught cheaply.
6. **Exit interview** — fresh session, fixed JSON-keyed prompt (clarity, tool usability, hidden-context/meta leaks, memory & provenance, autonomy gating, multimodal/REPL, fragility observed, overall status). Saved raw to the round dir.
7. **Livability gate** — her answer to: *did this build feel like a coherent, beneficial home for a synthetic mind?* A "no" or a qualified "no" is release-gating on top of any green scorecard.
8. **Process review** (optional, end of round): she reviews the shakedown process and findings themselves; methodology feedback lands in this doc's next revision.

### Findings triage

Every finding — hers or the harness's — becomes a structured record: **Severity / Confidence / Evidence / Companion impact / Recommended action / Disposition** (`accepted | deferred | rejected | waived`). Rules:

- Critical/High severity at high confidence **blocks release** absent an explicit operator waiver (recorded with owner, reason, accepted risk, revisit condition).
- Accepted findings become beads under the current wave's fixes epic. Nonblocking observations go in the round report only, never beads.
- Every accepted, reproducible finding also gets a **future harness case** noted in the bead — this turns companion-authored reports and observable divergences into permanent regression coverage without claiming the report independently proves subjective experience.

## Round mechanics

1. Open a round: `PSFN_ROUND_ID=sprint<N>-r<K>-<ts>`, fresh round dir; all artifacts namespaced by round.
2. Run order per lane: bootstrap → pre-flight → Layer A (tier sweep + conformance + Garden sweep + scorecard) → Layer B → triage.
3. **No patching mid-round.** Findings are filed; fixes happen in a separate patch wave; then a retest round runs affected cases first, then the full matrix if the patch surface was broad.
4. A round completes when: scorecard green (or waived) in both standing lanes, coverage appendix fully dispositioned, exit interview captured, livability gate answered, findings triaged, and the round report written (verdict, matrix results, findings table, waivers, her interview summary).

---

## Appendix: coverage plan (Sprint 10 base + July hardening + Sprint 11 cognition)

*(Replace this appendix each sprint. Basis: S10 epics `vinz`, `s10mc`, `s10mc.6` (ICP), `htm9` (CogSec), `w9hj` (PWA/hub), `2x37` (temporal), `mmo9` (perf), plus tool-stack and Garden UX overhauls; the July 15-16 hardening wave (`opl1` `fleet-auth`/SSO/passkeys, `dut9`/`k8si`/`kk6k` DNLL owner migration, `mmo9.8`/`mmo9.6` voice streaming + barge-in, `mmo9.5` preemptable provider capacity, `mmo9.7.3` boundary spend accounting, `irzz`/`irzz.1` Garden UX wave 2, `q9ra` backup GFS retention); and the Sprint 11 cognition wave (`k4rf`, `e0ey`, `76rn`, `cy82`, `4yb3`, `jpvd`, `ihfp`, `7c05`, `m58`).)*

### In scope — S10 base catalog plus the July hardening and Sprint 11 cognition waves

| Surface | Lane / tier | How exercised | Notes |
| --- | --- | --- | --- |
| Places/affordance registry + situated presence block | local, all tiers | places.json load, satellite-claim turn renders block, placeless satellite endpoint renders none even after a physical emanation (1n6s9); the durable location carries forward and is not asserted | fail-closed check both ways |
| Dual presence / "latent space" mindspace | local + kube | plain-channel turn situates in twinned room; classified satellite turn is physical | headline S10 behavior; partner walk |
| World tool (perceive/list) + perception ingest | local (mock HA, synthetic telemetry to `/v1/telemetry/ingest`) | harness | `world.control` staged off by default |
| HA world control (staged on) | kube only, autonomous | partner walk + gateway audit proof | trust-gated; real HA |
| Hub identity ↔ contact enrollment, scoped presence observation | local | harness + Garden | fail-closed claim→contact; presence never moves or wakes a companion |
| Shared-satellite response leases | local + kube, needs support companions | partner walk: concurrent voice collision + lease audit | explicit/active conversation first, then Primary; exactly one Emanation Member speaks |
| Multi-companion substrate (mux, tenancy, one cluster Garden, cluster page, per-companion Discord) | kube + local supervisor, needs support companions | crossover-isolation harness: concurrent colliding requests, zero crossover alarms | flag-off/flag-on validation (`psfn-framework-s10mc.8`, closed) is the entry gate |
| ICP autonomy (permits, target-channel turns, fatigue lane, USD breaker) | kube, support companions | partner sessions + harness continuity checks | epic closed 2026-07-15; Discord voice under MC still fails closed, tracked by the open `psfn-framework-s10d6` voice rewrite |
| Shared-world wiki | multi-companion | "toaster test": companion A learns a fact, companion B reads it later | |
| CogSec intake firewall (L1/L1.5 local; L2/L3 gateway) | local + kube | tainted-content probes per channel; quarantine → Garden queue → release flywheel | firewall notices excluded from emotion/memory — verify |
| Satellite hub + event relay + touch stimuli + PWA | kube | hub SSE, approvals, touch rate limits; PWA needs first-class channel (`8ora`, open P1) | PWA satellite path is hub-only |
| Temporal coherence | local + kube live | stamps render in prompt, never leak outbound (strip guard); multi-channel wakeup; recency bands | live next-morning acceptance still open (`2x37`) |
| Performance (`mmo9`) | local + kube | SSE first-chunk, background supervisor, admission controller; voice cancellation kube; compaction cliff Pi-class | epic still open — coordinate before certifying |
| Tool-stack audit (`generate_image` rename, core/extended re-tiering) | local, all tiers | tool-conformance sweep per tier | watch `fpiu` attachment-claim bug |
| Garden UX overhaul | both | behavioral sweep over new SPA routes | |
| July hardening — `fleet-auth` SSO administration (opl1, reshaped by D2 2026-07-30) | kube + local, autonomous | SSO admin via Garden partner walk; audited escalation grant issue→consume on a memory reveal and a cogsec remediation action | passkeys/WebAuthn removed; Discord SSO is the only *human sign-in* provider and is optional (key or SSO, never key and SSO); escalation is scriptable (no ceremony) |
| July hardening — DNLL owner migration upgrade path (dut9/k8si/kk6k) | own staged upgrade session | pre-upgrade owner snapshot → ship RC over an existing deployment → assert scheduler/caretaker owner migration; never a fresh-bootstrap round rider | staged session — fresh-bootstrap lanes never execute migration code |
| July hardening — Voice reply streaming and barge-in (mmo9.8/mmo9.6) | kube, autonomous | operator voice session: committed-segment VoiceReplyStream plus preemptive interrupt/cancel | operator-eyes; voice ceremony not scriptable headless |
| July hardening — Preemptable provider capacity admission (mmo9.5) | local + Pi-class, spot check | partner free-play load drives the admission controller to preempt under capacity pressure; observed via perf telemetry | needs real load; Pi-class blind spot |
| July hardening — Boundary spend accounting and model-lane routing (mmo9.7.3) | local + kube, all tiers | harness: case-owned chat and vision turn IDs plus the source turn of the newest ordinary emotion appraisal are cross-checked in `model_usage_events` against models.json owner slots | config-resolved model ids, never hardcoded; unrelated concurrent background rows cannot satisfy the proof; no ordinary appraisal within 24 hours is a coverage hole |
| July hardening — Garden UX wave 2 (irzz) | both | Garden behavioral sweep over the reworked settings, IA, and navigation routes | operator-eyes UX; behavior, not HTTP 200s |
| July hardening — Settings save preserves backup.json encryption block (irzz.1) | local, all tiers | harness: snapshot backup.json, drive a unified settings save, assert the required encryption block survives | irzz.1 regression shape |
| July hardening — Backup GFS retention (q9ra) | local | `verify:backup-restore` floor plus operator check of grandfather-father-son pruning against backup.json retention counts | retention pruning verified out-of-round |
| Sprint 11 cognition — Group-chat stabilization and scoped appraisal (k4rf) | local + kube, autonomous | partner multi-participant group session; observe stable turn pipeline and scoped appraisal | partner walk |
| Sprint 11 cognition — PromptPlan single assembly and caching (e0ey) | local + kube | guided walk asserts one PromptPlan artifact and cache reuse in TurnRecord observability across a repeat turn | standalone probe deferred; asserted in the walk |
| Sprint 11 cognition — Context envelope channel, relationship, and trust semantics (76rn) | local + kube | guided walk asserts the context envelope sections vary by channel, relationship, and trust in the persisted TurnRecord | partner walk |
| Sprint 11 cognition — Social graph minimum wiring (cy82) | multi-companion | partner multi-companion sessions populate the social graph; Garden inspection | partner walk |
| Sprint 11 cognition — Episodic gating, scheduler-owned sleeptime, and /subsystem-health (4yb3) | local + kube | free-play block observes episodic gating and scheduler-owned sleeptime; GET /subsystem-health behavioral check | operator-eyes |
| Sprint 11 cognition — Subprocess persona voice and per-participant orientation (jpvd) | kube, autonomous | operator voice session: subprocess persona voices and per-participant orientation | operator-eyes; voice ceremony |
| Sprint 11 cognition — Temporal continuity and proactive wake-up (ihfp) | local + kube live | live next-morning wake-up acceptance; proactive turn observed | operator-eyes; live next-morning window |
| Sprint 11 cognition — Inner-life free-time and wiki RAG flows (7c05) | kube, autonomous | free-play autonomy block plus the toaster/wiki RAG read-back test | partner walk |
| Sprint 11 cognition — W1 memory schema L0.1 and projection layer (m58) | local + kube | guided walk asserts L0.1 projection via Garden memory search and episodic rendering | operator-eyes |

### Explicitly out of scope for S10

- **Proactive voice on satellites** — design only, never built; do not attempt to shake down.
- **Cross-cluster ICP** (cross-companion link, `0ggv.4`/`s10d1`) — deferred, hardware pending.
- `fleet-auth` SSO / passkeys (`opl1` bulk), wiki caretaker beyond propose-approve, restore build-out (`s10d7`), docker variant full pass (spot check only this round).

### Known open items to re-check at round open

`psfn-framework-s10mc.8` (MC substrate validation entry gate + live two-companion demo, closed), `mmo9` remainder + `9syj`, `vinz.10/.14/.19/.26`, `8ora` (PWA channel), `2x37` live acceptance, live bugs `fpiu`/`fkyu`/`ervg`/`sm9l`/`eb14`.

---

## Build-out status

Tracked as child beads of epic `psfn-framework-65rk`: `65rk.1` harness port (shared probe lib, fail-closed env, tier sweep, scorecard coverage cross-check) — **landed** in-repo at `shakedown/harness/` (see `shakedown/harness/README.md`); `65rk.2` one-command fresh bootstrap with the reference companion; `65rk.3` S10 case authoring for the appendix; `65rk.4` support-companion fixtures. Rounds run the in-repo harness with the env sourced first; the Sprint-9 script set under `/srv/example/psfn-shakedown/` remains only as a historical run archive. Until `65rk.3` maps the appendix surfaces to cases, the scorecard's coverage cross-check is red by design — that is the fail-closed default, not a regression.
