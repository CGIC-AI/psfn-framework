# Shakedown Layer A harness

Scripted Layer A tooling for the post-sprint shakedown. **The process is the
canonical [`docs/shakedown.md`](../../docs/shakedown.md)** — this README only
describes the mechanics. Run artifacts (round dirs, run JSONs, screenshots) live
outside the repo in the per-round root; only this harness is versioned.

## Rules baked in

- **Fail closed on env.** Every entrypoint reads all configuration from the
  sourced shakedown env and exits non-zero, naming the variable, if a required
  one is missing. There are no fallback path defaults and nothing points at a
  previous sprint tree.
- **One shared probe library.** `lib/` holds the reusable primitives; case files
  import them instead of copy-pasting.
  - `lib/env.mjs` — fail-closed env accessors (`requireEnv`, `requireEnvOneOf`, …).
  - `lib/probe.mjs` — chat transport (`/v1/chat/completions` with session /
    privacy / identity-claim headers), turn-record lookup, and the agent-busy
    retry loop. Proof comes from the persisted turn record, never reply text.
  - `lib/postgres.mjs` — Postgres proof queries from `POSTGRES_DATABASE_URL`
    (optional `COMPANION_PG_SCHEMA`). Runtime stores are Postgres-only; this
    replaces the old `sqlite3` CLI queries.
  - `lib/coverage.mjs` — parses the `docs/shakedown.md` coverage appendix.
  - `lib/target.mjs` — the deployment-target abstraction (below). Single place
    that resolves the transport contract for `local` vs `kube`, and owns the
    kube live tier-flip via the Garden settings API.

## Targets (`PSFN_TARGET`)

Every entrypoint resolves its transport contract through `lib/target.mjs` from
`PSFN_TARGET` (default `local`; any other value than `local`/`kube` is a named,
fail-closed error). The contract — chat base URL, Garden admin base URL, gateway
API key, admin token, Postgres — comes from the same env variables for both
targets, so nothing hardcodes a namespace, service, port, or `/mnt` path:

| Variable | Both targets | Kube note |
| --- | --- | --- |
| `PSFN_TARGET` | `local` (default) / `kube` | — |
| `PSFN_API_BASE` | gateway API base | the fleet HTTPS origin (`fleet-auth.json` `canonicalOrigin`); the gateway refuses Garden requests that arrive through a plain port-forward |
| `PSFN_ADMIN_BASE` | Garden admin base (local target only) | omit for kube; kube admin and readiness traffic uses the unified gateway origin |
| `TESTING_HARNESS_API_KEY` | dedicated gateway credential for the persistent `api:testing-harness` room | required for ordinary conversational harness traffic; satellite-claim cases use the scoped bearer below |
| `PSFN_SHAKEDOWN_PHYSICAL_SATELLITE_API_KEY` | enrolled bearer for satellite-claim chat and telemetry cases | Helm `secrets.satelliteHubApiKey` (hub) or `secrets.extraSatelliteApiKeys` (additional satellites) feeds gateway `API_SATELLITE_KEYS`; list the derived principal in every synthetic fixture endpoint's `satellites.json` `auth.apiKeyPrincipalIds` |
| `HUB_DEVICE_ASSERTION_PRIVATE_KEY_PATH` / `HUB_DEVICE_ASSERTION_TTL_SECONDS` | mode-0600 canonical Hub signing key and 5–60 second TTL | the key must match the active `fleet-auth.json > hubDeviceAssertions` verifier; authority and enrollment are derived from owner files, assertions are minted afresh per HTTP attempt, and tokens are excluded from artifacts |
| `API_KEY` | shared gateway credential used to start a fresh local runtime | local bootstrap/restart only; never use it for harness chat |
| `ADMIN_TOKEN` / `PSFN_ADMIN_TOKEN` | independent Operator token and local Garden admin token | required on kube for every run: harness fixture sweeps/restores (prompt layers, harness skills, contact notes) and HITL confirmation resolution use this Operator door because the testing-harness Garden door cannot manage them; never reuse `TESTING_HARNESS_API_KEY` |
| `PSFN_OPERATOR_API_BASE` | optional versioned Operator API override; defaults to `PSFN_API_BASE` plus `/v1` | use only when the private confirmation endpoint has a distinct versioned base |
| `PSFN_OPERATOR_ADMIN_TOKEN` | optional Operator confirmation credential override; defaults to `ADMIN_TOKEN` / `PSFN_ADMIN_TOKEN` | must remain distinct from `TESTING_HARNESS_API_KEY` |
| `PSFN_SHAKEDOWN_IMAGE_PROVIDER` | image provider for `image_create` / `image_edit` / `selfie_create`: `settings` (omit provider; the deployment's `imageProvider` selects), or `auto` / `fal` / `comfyui` / `comfyui_mcp` / `openrouter` | defaults to `settings`; set it to prove a specific provider (e.g. `openrouter` for the OpenRouter-only variant) — an explicit provider other than `auto` must appear in a successful tool result; unknown values fail at startup |
| `POSTGRES_DATABASE_URL` | round Postgres | reach the deployment DB via a port-forward; proofs run against it |
| `PSFN_TIER_FLIP_CONFIRM_TIMEOUT_MS` | tier-flip confirm budget (default 30000) | kube only |
| `PSFN_TIER_FLIP_POLL_MS` | tier-flip confirm poll interval (default 1500) | kube only |
| `PSFN_ORIGINAL_TIER_FILE` | durable record of the whole pre-sweep owner object (default `$PSFN_MATRIX_DIR/original-capability-tier.json`) | the conformance sweep uses the same variable for its own record, which holds only the tier name |
| `PSFN_TIER_RESTORE_MAX_ATTEMPTS` | bounded restore retries on transient failure (default 5) | — |
| `PSFN_TIER_RESTORE_RETRY_DELAY_S` | delay between restore retries (default 2) | — |

**local** bootstraps a fresh split runtime; the tier sweep edits
`capability-tier.json` in the round `system-data` and restarts the runtime
between tiers. **kube** targets the test companion's persistent deployment: the sweep flips
the tier **live through the canonical owner-file editor** — `capabilityTier` is
an owner-mapped field that `PATCH /api/admin/settings` rejects (HTTP 400
`wrong_owner`), so the tier is only mutable via
`POST /api/admin/settings/capabilities` (`Content-Type`
`application/x-www-form-urlencoded`, body `configJson=<full owner JSON>`). A flip
to a standard tier GETs the current owner object from the same route, swaps only
`.tier` while **preserving `customTokens` and `disabledTools`**, and POSTs the
whole object back; success is HTTP 200 `capability-tier.json saved`. The
capability runtime hot-reloads on the persisted change (no redeploy, no PVC file
edit), and each write is **confirmed** by re-reading the whole owner object
before that phase's cases run — an unconfirmed write is a hard error that aborts
the phase. Do not bootstrap or wipe the kube lane and never write owner files on
the PVC to change the tier.

The three standard tiers grant every capability, so they cannot show that the
gate still refuses. The last phase, `custom`, replaces the whole owner object
with `lib/capability-matrix-custom-owner.json`: one fixed narrow token set and
one disabled tool.

On both targets the sweep saves the operator's whole owner object to the durable
record before the first flip, and deletes the record only after a restore whose
read-back matches. A record still on disk means that a restore is owed: the next
sweep refuses to start and prints the restore command.

`lib/target.mjs` doubles as a CLI the sweep drives (`get-tier`, `set-tier <tier>`,
`get-owner`, `set-owner <file>`, `check-gateway`, `check-postgres`, `resolve`);
each is fail-closed and prints no secrets.

## Entrypoints

| Script | Role |
| --- | --- |
| `run-shakedown-profile.mjs` | Profile runner: `--profile lite\|full`. `full` reproduces the standard scripted Layer A (matrix sweep + scorecard) with no profile stamp. `lite` runs the manifest's preflight gates, drives the sweep with ~10 stable-id smoke cases at the baseline tier + the capability-gate matrix in every phase under a sub-hour deadline (SIGTERM-on-deadline/signal so the sweep's trap restores the tier), then scores with `PSFN_PROFILE=lite`. See `docs/shakedown.md` → "Profiles: lite vs full" and "Lite on a disposable kube cluster" below. |
| `profiles/lite.manifest.json` | Declarative lite-profile manifest: preflight gates, the smoke case subset (by stable id), required tiers + coverage ids, and the sub-hour deadline. Consumed by both `run-shakedown-profile.mjs` and `shakedown-scorecard.mjs`. |
| `bootstrap-local.mjs` | One-command local bootstrap: validates protected roots before any write, builds the RC, seeds owner files, imports the reference companion, launches split runtime, and prints the exact persisted first-turn record. |
| `live-system-shakedown.mjs` | Tier-tagged case harness. One phase per run; writes a run JSON (tagged with `target`) to `PSFN_SHAKEDOWN_OUTPUT`. |
| `run-live-shakedown-matrix.sh` | Tier sweep: nursery → apprentice → autonomous → `custom`, for `local` or `kube` (`PSFN_TARGET`). The `custom` phase runs only the capability matrix. Captures the whole pre-sweep owner object, restores it on exit (trap) **and verifies the restore** — byte comparison for local, settings-API re-read for kube — even on SIGINT/SIGTERM, and emits one run JSON per phase. |
| `tier-conformance-sweep.mjs` | Kube 3-tier **tool-conformance** sweep. Flips the live tier nursery → apprentice → autonomous (reusing `lib/target.mjs`), triggers `POST /api/admin/tool-conformance/run` + `GET …/latest` at each tier, writes `tool-conformance.<tier>.json` per tier, and restores + confirms the pre-sweep tier on any exit (normal / error / SIGINT / SIGTERM). **Tier-insensitive for capability gating** — see the runbook below. |
| `restart-split-runtime.sh` | Restarts the split gateway/agent runtime for a lane (Postgres backend, health-gated). |
| `operator-ui-sweep.mjs` | Garden behavioral sweep (Playwright) — asserts behavior, not HTTP 200s. |
| `shakedown-scorecard.mjs` | Aggregates run JSONs; enforces the non-green taxonomy and cross-checks the coverage appendix. Exits non-zero if any case is non-green (unwaived) or any appendix surface is uncovered. |
| `coverage-map.json` | Maps each appendix surface to the case ids that exercise it (or an explicit disposition). Maintained per sprint. |

### Operator UI browser setup

`operator-ui-sweep.mjs` loads Playwright from `PSFN_BROWSER_PROBE_ROOT`. That
directory must contain a Playwright package whose version matches the installed
Chromium/browser bundle; after changing the Playwright version, install the
matching browser from that same root before running the sweep.

The sweep verifies TLS certificates by default. A local test cluster that uses
a deliberately untrusted development certificate may opt in with
`PSFN_UI_SWEEP_IGNORE_HTTPS_ERRORS=true`. This bypass is for local test clusters
only; leave it unset for production or externally reachable deployments.

## Sprint 10 coverage cases

`cases/sprint10.mjs` composes domain-focused modules into the existing catalog;
it does not fork the harness. The ten cases cover physical and placeless situated presence, virtual
mindspace and physical precedence, synthetic world telemetry with
`world list/perceive`, hub enrollment (or, on a fleet-admitted Garden, the trusted-subject refusal) with the hub turn situating the companion, API and
classified-satellite CogSec document quarantine, temporal history rendering
plus outbound stamp stripping, and incremental SSE first-content
timing. Each output row carries `tier`, `variants`, `feature`, and `proof`
metadata. Its verdict comes from the exact persisted TurnRecord and side
artifacts, never from the assistant's claim.

The physical, placeless, and hub cases require named synthetic satellite
claims. For each prefix below, set `_CLAIM_TYPE`, `_ID`, `_ENDPOINT_ID`, and
`_SESSION_ID`; `_CAPABILITIES` and `_TELEMETRY_SCOPES` are optional:

- `PSFN_SHAKEDOWN_PHYSICAL_SATELLITE`
- `PSFN_SHAKEDOWN_PLACELESS_SATELLITE`
- `PSFN_SHAKEDOWN_HUB_SATELLITE`

Those claims must match three synthetic entries in the round's canonical
`satellites.json`: physical (`living_room`), deliberately placeless, and hub
face telemetry (`kitchen`). The place IDs and labels can be overridden through
the corresponding `PSFN_SHAKEDOWN_*_PLACE_*` values in the companion env template.
The satellite claim cases additionally require
`PSFN_SHAKEDOWN_PHYSICAL_SATELLITE_API_KEY`, set to the enrolled bearer whose
derived principal ID is authorized for all three synthetic fixture endpoints.
The satellite CogSec document case reuses that same scoped bearer.
For Helm/k3s, provision the same bearer through
`secrets.satelliteHubApiKey` for the hub or `secrets.extraSatelliteApiKeys` for
an additional satellite; the chart feeds those values into the gateway's
`API_SATELLITE_KEYS`. List its derived principal under that endpoint's canonical
`satellites.json` `auth.apiKeyPrincipalIds`. It deliberately does not reuse or
widen the persistent testing-harness bearer.

Those satellite-bearer turns still carry the run's `x-testing-harness-*`
provenance headers, which the gateway refuses from any principal that is not
the testing-harness principal. Testing-harness devices
(psfn-framework-ajgo2) are the sanctioned path: mark each synthetic fixture
satellite with `testProvenance` in `satellites.json` and set
`PSFN_TESTING_HARNESS_DEVICES=true` on the gateway and the agent (the flag
is refused when `api.testingHarness` is not configured). With both keys the
fixture's bearer may attach provenance and the turn is stamped exactly like
a harness-principal turn (session metadata, derived-memory fence, exact
purge); a satellite without `testProvenance`, or a deployment without the
flag, keeps the 403. The Hub-device cases additionally need the bearer to be
satellite-scoped (a key from `API_SATELLITE_KEYS`).
Each chat attempt invokes the framework's canonical Satellite Hub assertion
issuer from `PSFN_REPO_ROOT`. It re-reads `fleet-auth.json` and `satellites.json`
to derive the active verifier and exact endpoint enrollment, then binds the
token to that enrolled device, companion, place, and satellite session. The
signing key must be an untracked mode-0600 file whose public key matches the
active Hub verifier key. The token is attached only to the live request and is
never copied into a request summary, diagnostic, or proof artifact.
The local single-companion setup preserves the generated matching key at
`$PSFN_SHAKEDOWN_HOST_ROOT/hub-device-assertion-private.pem` (default
`$HOME/psfn-shakedown`) and verifies it against the seeded owner file.
The hub probe resets to the physical fixture, creates and revokes its own opaque enrollment,
then restores the physical place so a rerun starts from the same precondition
(`PSFN_SHAKEDOWN_HUB_IDENTITY_ID` may override the generated handle). The CogSec
document cases require the disposable round's `intake-policy.json` mode to be
`boundary` or `strict`; shadow mode is intentionally not accepted as quarantine proof. Both
cases prove the held item through the Garden queue, await the memory and emotion
background jobs, assert zero hostile/notice leakage, and discard the synthetic
fixture through Garden's two-step decision path.

The scorecard unions a successful artifact's top-level `coverageCaseIds` with
successful harness case IDs. This is how the real-process multi-companion support
artifact and per-tier capability-conformance artifact cover their appendix
rows without duplicating those runtimes in the chat catalog. Generic external
artifacts must report `status: "passed"` (or `ok: true`); an unrecognized or
failed status makes the scorecard red. The real-HA control, shared-wiki toaster
test, hub/PWA/touch walk, and final Garden UX pass remain explicit manual or
partner dispositions.

## Non-green taxonomy (enforced in `shakedown-scorecard.mjs`)

Only `ok` is green. Every other case status is a failure and is bucketed into
`coverage_hole`, `semantic_failure`, `dispatch_aborted`, `completed_after_abort`, `agent_busy`,
`runtime_stale`, `matrix_aborted`, `unproven_tool_claim`, `unledgered_charge`,
or `other_failure`. A pre-dispatch case configuration failure is a
`coverage_hole` with a stable reason such as `missing_env:<VARIABLE>`; it makes
the scorecard red but does not abort later cases or tiers. Failures count unless
the operator records an explicit waiver (`PSFN_SCORECARD_WAIVERS`).

## Coverage cross-check

The scorecard parses the `docs/shakedown.md` coverage appendix and, for each
in-scope surface, requires ≥1 executed mapped case (via `coverage-map.json`) or
an explicit `manual` / `partner` / `waived` disposition. A green scorecard whose
coverage rows are untouched is itself a failure.

## Running

Source the env first (two stages, both `set -a`; see `docs/shakedown.md` and
`shakedown/companion/shakedown.env.template`). The bootstrap host must have `psql`
available for the pre-write disposable-database proof. Then:

```bash
# Fresh local lane. PSFN_LIVE_DATA_ROOTS in the sourced round env is mandatory
# and colon-separated. The env also captures the stage-1 live PostgreSQL URL,
# names an exact dedicated round database + non-default schema, and disables
# external channels unless dedicated shakedown accounts are explicitly opted in.
# A dirty root refuses unless resume is explicit.
npm run shakedown:bootstrap

# Resume a bootstrap that has a matching .bootstrap-state.json. Immutable
# completed stages are skipped; runtime readiness and first-turn proof rerun.
PSFN_SHAKEDOWN_RESUME=1 npm run shakedown:bootstrap

# local tier sweep (writes per-tier run JSONs under $PSFN_MATRIX_DIR)
PSFN_TARGET=local \
PSFN_TIER_FILE=$SYSTEM_DATA_DIR/capability-tier.json \
PSFN_MATRIX_DIR=$SHAKEDOWN_ROOT/artifacts/matrix \
  shakedown/harness/run-live-shakedown-matrix.sh

# kube tier sweep — flip via the unified-origin settings API, no PVC edit,
# direct Garden port-forward, or redeploy. Needs the environment listed under
# "Lite on a disposable kube cluster".
PSFN_TARGET=kube \
PSFN_API_BASE=https://fleet.example.test \
PSFN_MATRIX_DIR=$SHAKEDOWN_ROOT/artifacts/matrix \
  shakedown/harness/run-live-shakedown-matrix.sh

# scorecard over the sweep plus external support/conformance/UI proof artifacts
PSFN_SCORECARD_INPUTS="$PSFN_MATRIX_DIR/live-system-shakedown.nursery.json,$PSFN_MATRIX_DIR/live-system-shakedown.apprentice.json,$PSFN_MATRIX_DIR/live-system-shakedown.autonomous.json,$PSFN_MATRIX_DIR/live-system-shakedown.custom.json,$PSFN_SUPPORT_ARTIFACT,$PSFN_UI_ARTIFACT" \
PSFN_SCORECARD_JSON=$SHAKEDOWN_ROOT/artifacts/shakedown-scorecard.json \
PSFN_SCORECARD_MD=$SHAKEDOWN_ROOT/SHAKEDOWN-SCORECARD.md \
  shakedown/harness/shakedown-scorecard.mjs
```

## Lite on a disposable kube cluster

Never point this at production: the run changes the live companion's capability
tier, writes test memories and can send test messages. It talks only to the
gateway and to Postgres; it never runs `kubectl`.

### What the cluster needs

- **Fleet auth.** The gateway serves the Garden routes only with it: Helm
  `fleetAuth.enabled=true` and a `companions.json` that lists the companion. No
  OAuth app is needed, see "Fleet auth without any SSO provider" in
  [`docs/operator/fleet-auth.md`](../../docs/operator/fleet-auth.md).
- **An HTTPS origin** that the harness host can reach and that equals
  `canonicalOrigin` in `fleet-auth.json`. The gateway refuses Garden requests
  that arrive through a plain port-forward. The chart's ingress works. So does one
  TLS proxy of your own in front of a port-forward, if it keeps `Host` and sets
  `X-Forwarded-Host`, `X-Forwarded-Proto: https` and one address in
  `X-Forwarded-For`.
- **The harness Garden door:** Helm
  `fleetAuth.testingHarnessGardenVerifierEnabled=true` and this entry in
  `channels.json`. The actions are exactly the ones a lite run uses.

  ```json
  {
    "api": {
      "companionId": "a7100000-0000-4000-8000-000000000001",
      "selectableCompanionIds": ["a7100000-0000-4000-8000-000000000001"],
      "testingHarness": {
        "principalId": "testing-harness",
        "tokenRef": { "kind": "env", "envName": "TESTING_HARNESS_API_KEY" },
        "gardenAdmin": {
          "enabled": true,
          "principalId": "testing-harness",
          "operatorGrantId": "shakedown",
          "role": "admin",
          "allowedActions": [
            "action_pipe.manage",
            "action_pipe.read",
            "confirmations.manage",
            "confirmations.read",
            "models.read",
            "prompts.read",
            "sessions.read",
            "settings.read",
            "settings.write"
          ]
        }
      }
    }
  }
  ```

- **A harness contact with trust `regular` or higher.** Every new contact starts
  as `public`, and the product withholds personal reads (the values journal,
  workspace files, contacts) from such a contact. The harness's first turn
  creates its contact. So on a new cluster the first run sends that one turn,
  stops, and prints the one command that raises the trust: a
  `PATCH /api/admin/contacts/<id>` with `{"trustLevel":"regular"}` and the Operator
  token. Run it once, then start the run again.
- **The in-cluster alert sink:** Helm `operatorAlertSink.enabled=true`, the
  default. The `external.web` probe and the approval probe notify the operator,
  and this sink accepts and discards those notices. Your own ntfy topic or
  operator Discord channel would receive them instead.
- **A chat model on the `openai-completions` API,** the default. Nearly every case
  orders a tool by name, and the runtime cannot force that through
  `openai-responses`.
- **That model must be fast enough.** A run is about 75 chat turns plus 12
  minutes of fixed pauses. With the 55-minute deadline that leaves 35 seconds per
  turn; a run that hits the deadline restores the tier and ends without a
  scorecard. `PSFN_STEP_DELAY_MS` and `PSFN_CASE_DELAY_MS` (default 10000) shorten
  the pauses, and `PSFN_LITE_DEADLINE_MS` can go up to just under 3600000.

### Environment

All of these are required, except where the table says otherwise.

| Variable | What it is | Safe disposable value |
| --- | --- | --- |
| `PSFN_TARGET` | the transport | `kube` |
| `PSFN_API_BASE` | the HTTPS origin above | — |
| `COMPANION_ID` | the companion's id in `companions.json` | any RFC 4122 UUID that the cluster was installed with |
| `TESTING_HARNESS_API_KEY` | the harness bearer, as in the cluster Secret | random, at least 16 characters |
| `ADMIN_TOKEN` | the Operator token, as in the cluster Secret | random, at least 32 characters with 12 different ones, and not the harness key |
| `POSTGRES_DATABASE_URL` | the companion's database, through a port-forward | the disposable database's own login |
| `COMPANION_PG_SCHEMA` and `PSFN_GATEWAY_PG_SCHEMA` | only if the companion has a named schema, and then both; the same value for the primary companion | — |
| `PSFN_REPO_ROOT` | a checkout of the deployed commit with its dependencies; the in-process rows prove that checkout | — |
| `COMPANION_DATA_DIR` | the deployment's companion-data root: the volume itself, or a mirror of its `state/sessions` that a loop refreshes every few seconds. The run waits there for each new turn record, so a one-time copy does not work | — |
| `SYSTEM_DATA_DIR`, `WORKSPACE_PATH` | must be set, but a kube lite run needs nothing from them | any path |
| `PSFN_MATRIX_DIR` | the output directory | a new, empty directory |
| `PSFN_MATRIX_EXTERNAL_SINKS_CONFIRMED` | your statement that the two targets below are test sinks | `dedicated-test-sinks` |
| `PSFN_MATRIX_DISCORD_TARGET` | the Discord channel id the probe names, 17 to 20 digits | `100000000000000000` |
| `PSFN_MATRIX_EMAIL_TARGET` | the address the probe names | `shakedown@example.invalid` |

Leave `BACKUP_ROOT_DIR` unset unless it holds a real snapshot, because the
`verify:backup-restore` gate stops the run otherwise. Set `NODE_EXTRA_CA_CERTS`
if the origin uses a private certificate.

### Run

```bash
npm run shakedown:lite
```

It writes one `live-system-shakedown.<phase>.json` per phase,
`shakedown-scorecard.lite.json` and `SHAKEDOWN-SCORECARD.lite.md`. This lists
every case that is not `ok`, with its reasons:

```bash
jq -r '.results[] | select(.caseStatus != "ok")
  | [input_filename, .caseId, .caseStatus, .failureReason // empty, .semanticFailureMatches[]?.sample]
  | join("\n  ")' "$PSFN_MATRIX_DIR"/live-system-shakedown.{nursery,apprentice,autonomous,custom}.json
```

`memory_recall_public` proves only that a turn in a public conversation completes.
It proves nothing about memory privacy: every harness turn shares one room, and
the case before it put the secret into that room's history. So
`repeatedSecret: true` in its evidence is not a leak.

If the model is too slow for the deadline, run the same steps by hand. The
evidence is the same; only the sub-hour promise is gone:

```bash
npm run verify:startup-owner-files && npm run verify:settings-contract && npm run verify:backup-restore

PSFN_NURSERY_CASES="$(jq -r '[.smoke.caseIds[], .capabilityMatrixCaseId] | join(",")' shakedown/harness/profiles/lite.manifest.json)" \
PSFN_APPRENTICE_CASES=capability_refusal_matrix \
PSFN_AUTONOMOUS_CASES=capability_refusal_matrix \
  shakedown/harness/run-live-shakedown-matrix.sh

PSFN_PROFILE=lite \
PSFN_SCORECARD_INPUTS="$(printf "$PSFN_MATRIX_DIR/live-system-shakedown.%s.json," nursery apprentice autonomous custom)" \
PSFN_SCORECARD_JSON=$PSFN_MATRIX_DIR/shakedown-scorecard.lite.json \
PSFN_SCORECARD_MD=$PSFN_MATRIX_DIR/SHAKEDOWN-SCORECARD.lite.md \
  node shakedown/harness/shakedown-scorecard.mjs
```

### The Discord and email probes

A healthy cluster sends neither, with or without a Discord token. The three sink
variables are still required, because a broken gate would send to those targets.
Without them the matrix case is a `coverage_hole` in every phase.

- **Discord** must be refused in every phase. `custom` does not grant the
  capability. The three standard tiers grant it, and then the disclosure rule
  refuses: a Discord send may only leave from a turn that began in that same
  Discord room, and harness turns begin in the harness's own API room.
- **Email** has no delivery in the product. The three standard tiers record the
  row as an exemption, and `custom` must refuse it.

The exemption alone keeps `capability_refusal_matrix` at `semantic_failure` in
the three standard phases, so a lite scorecard is red on every cluster, also on a
healthy one. A run shows no product defect when `custom` is `ok` and this is the
only failure line of the other three phases:

```text
capability matrix certification is incomplete: unimplemented exemption(s) external.email (psfn-framework-gvic)
```

The scorecard gives three reasons for that red: the three failed cases, the
incomplete attestation, and uncovered appendix surfaces, because it skips that
cross-check only when the attestation is complete. So judge such a run by the case
list above, not by the exit code.

## Running the kube tier-conformance sweep

`tier-conformance-sweep.mjs` is the committed, repeatable version of the ad-hoc
3-tier probe that was run against the primary test companion on the k3d
cluster. It flips the **live** capability tier nursery → apprentice → autonomous,
triggers the Garden tool-conformance sweep at each tier, captures the per-tier
result JSON, and **guarantees** the pre-sweep tier is restored on any exit.

> **Tier-insensitive caveat (read first).** The default tool-conformance sweep
> probes only **safe reads and schema shapes** (`probeKind` `read_only` /
> `schema_only` / `rejection_check`); it does **not** attempt gated actions. So
> its results are **expected to be identical across all three tiers** — identical
> output is NOT evidence of a gating bug, and this probe does **not** certify
> capability gating. What it proves is that the live tier-flip + confirmed-restore
> contract works and the conformance surface stays healthy while the tier is
> flipped. That the gate refuses what a tier does not grant is proven by the
> `custom` phase of `capability_refusal_matrix`, not by this probe.

### Cluster access

Kube context and namespace are round-specific (example: context `k3d-psfn-kube`,
namespace `<round-namespace>`). Fetch the tokens from the app secret (names
only — never paste the values into any committed file):

```bash
kubectl config use-context k3d-psfn-kube
export ADMIN_TOKEN="$(kubectl -n <round-namespace> get secret psfn-app -o jsonpath='{.data.ADMIN_TOKEN}' | base64 -d)"
export TESTING_HARNESS_API_KEY="$(kubectl -n <round-namespace> get secret psfn-app -o jsonpath='{.data.TESTING_HARNESS_API_KEY}' | base64 -d)"
```

The harness reaches the gateway and Garden through the fleet HTTPS origin, so
only Postgres needs a port-forward (pick a free local port):

```bash
kubectl -n <round-namespace> port-forward svc/<release>-postgres 19432:5432 &
```

### Environment

Export (values elided; `POSTGRES_DATABASE_URL` is required because the shared
`resolveTarget` resolver reads it fail-closed for both targets):

```bash
export PSFN_TARGET=kube
export PSFN_API_BASE=https://fleet.example.test  # canonical Fleet SSO origin
export ADMIN_TOKEN                              # independent Operator credential fetched above (required on kube)
export TESTING_HARNESS_API_KEY=…                 # dedicated harness key from the secret above
export POSTGRES_DATABASE_URL=…                   # round Postgres (resolver requires it)
export COMPANION_ID=…                            # selected fleet companion UUID
export PSFN_MATRIX_DIR=$SHAKEDOWN_ROOT/artifacts/matrix   # or PSFN_ROUND_DIR — output dir
```

On kube, `ADMIN_TOKEN` (or `PSFN_OPERATOR_ADMIN_TOKEN`) is required and must
differ from `TESTING_HARNESS_API_KEY`: prompt-marker and harness-skill residue
sweeps and the per-case prompt/skill restores are operator maintenance on the
companion's identity material, which the bounded testing-harness Garden door
cannot manage (`prompts.manage` / `skills.manage` are outside its action list by
design). They run through the audited ADMIN_TOKEN Garden door on the unified
origin (bead `psfn-framework-xpgnr`); the harness never falls back to its own
key for them.

Gateway-owned tables (`gateway_audit`, the fleet `model_usage_events` spend
ledger) live in the fleet gateway's schema, the primary tenant, not in each
follower's (bead `psfn-framework-ypah0`). Whenever `COMPANION_PG_SCHEMA` is set,
also set `PSFN_GATEWAY_PG_SCHEMA` to that gateway schema. For a follower run it
differs from `COMPANION_PG_SCHEMA`, so `PSFN_GATEWAY_POSTGRES_DATABASE_URL` must
name an operator-provisioned credential that can read it (read-only is
enough); the harness never reads gateway tables through the follower tenant
role, and preflight fails if `gateway_audit` is not readable.
Declare that credential's role as `postgres.gatewayAuditReaderRole` in
`companions.json` and create it `LOGIN NOINHERIT CONNECTION LIMIT <n>` with no
grants: the gateway grants it exactly `SELECT` on those two tables at startup
and refuses to boot on any undeclared grantee on its schema (bead
`psfn-framework-jqg13`).

`COMPANION_ID` selects the fleet companion for **both** lanes: the Garden route
(`/companions/<id>/garden/...`) and chat, where the harness sends the gateway's
Bearer companion selector (`X-PSFN-Companion-ID`) on every testing-harness
dispatch (bead `psfn-framework-gz50o`). To run Layer A against a follower,
list it in `channels.json` `api.selectableCompanionIds` and point
`COMPANION_ID`, `COMPANION_PG_SCHEMA`, `COMPANION_DATA_DIR` and
`WORKSPACE_PATH` at that companion. An unknown or unselectable companion fails
closed (404 `bearer_companion_not_found` / 403 `bearer_companion_unauthorized`);
the harness never falls back to the pinned primary.

Optional knobs (all have safe defaults): `PSFN_ROUND_DIR` (alias for the output
dir), `PSFN_ORIGINAL_TIER_FILE` (durable pre-sweep record, default
`$PSFN_MATRIX_DIR/original-capability-tier`), `PSFN_CONFORMANCE_RUN_TIMEOUT_MS`,
`PSFN_CONFORMANCE_LATEST_TIMEOUT_MS`, `PSFN_CONFORMANCE_SETTLE_MS`,
`PSFN_TIER_FLIP_CONFIRM_TIMEOUT_MS`, `PSFN_TIER_FLIP_POLL_MS`,
`PSFN_TIER_RESTORE_MAX_ATTEMPTS`, `PSFN_TIER_RESTORE_RETRY_DELAY_MS`.

### Run

```bash
node shakedown/harness/tier-conformance-sweep.mjs
```

It writes `tool-conformance.nursery.json`, `tool-conformance.apprentice.json`,
`tool-conformance.autonomous.json` and `original-capability-tier` under the output
dir, and prints a per-tier summary (`total`, `ok:false` count, and each failure as
`toolName/action -> classification (error)`).

## Safety and manual restore

Both sweeps flip the **live** companion's tier. Each writes a durable record under
`$PSFN_MATRIX_DIR` **before any flip**, and restores + re-reads the tier on normal
exit, on error, and on SIGINT/SIGTERM. A restore that never confirms after the
bounded retries is a **loud FATAL** that names the record.

If a run is hard-killed (SIGKILL / crash) so no restore trap fires, restore by
hand through the same fail-closed CLI, with the environment of the run (still via
the settings API, **never** by editing `capability-tier.json` on the PVC).

The matrix sweep (`run-live-shakedown-matrix.sh`, also inside the lite and full
profiles) records the whole owner object:

```bash
node shakedown/harness/lib/target.mjs set-owner "$PSFN_MATRIX_DIR/original-capability-tier.json" \
  && rm "$PSFN_MATRIX_DIR/original-capability-tier.json"
# local target: mv "$PSFN_MATRIX_DIR/original-capability-tier.json" "$PSFN_TIER_FILE"
```

The conformance sweep changes only the tier, so its record holds only the name:

```bash
node shakedown/harness/lib/target.mjs set-tier "$(cat "$PSFN_MATRIX_DIR/original-capability-tier")"
```

Prefer the settings-API path above. Direct PVC edits of `capability-tier.json`
are **discouraged** (the harness rule is: change the tier through the settings
API, never by writing the owner file on the PVC). As a genuine last resort — the
settings API is down but the tier must be corrected — you can read, and only if
unavoidable rewrite, the owner file via `kubectl exec` into the companion pod
(`<agent-deploy>` = the agent/runtime deployment, `<system-data-mount>` = the
`system-data` root, both from the live Helm values):

```bash
# inspect first
kubectl -n <round-namespace> exec deploy/<agent-deploy> -- cat <system-data-mount>/capability-tier.json
# emergency in-place fix (runtime hot-reloads on mtime change); resume the settings-API path ASAP
```

### Tier-flip contract — correct vs rejected

The tier is only mutable through the canonical owner-file editor. Editing it via
the general settings route is **rejected**:

| Contract | Result |
| --- | --- |
| `POST /api/admin/settings/capabilities`, `Content-Type application/x-www-form-urlencoded`, body `configJson=<full owner JSON>` | ✅ 200 `capability-tier.json saved` (whole-file replace; a flip to a named tier preserves `customTokens` and `disabledTools`) |
| `PATCH /api/admin/settings {capabilityTier}` | ❌ HTTP 400 `wrong_owner` — `capabilityTier` is owner-mapped and rejected by `validateSettingsPayload` before any mutation |
