---
type: concept
title: Operations and Lifecycle
description: The three supported deployment lifecycles (Docker Compose, repository-native, Helm/Kubernetes) with their start/status/doctor/verify/restart/update/logs/down commands, the operator self-update job with post-rollout validation and automatic Helm rollback, scheduled backup/retention/restore behavior, and what data survives every lifecycle operation.
tags: [operations, lifecycle, compose, repository-native, helm, kubernetes, k3d, self-update, auto-rollback, post-rollout-validation, backups, retention, restore, encryption, session-repair, data-preservation, operator]
verified:
  - by: openwiki/0.4.3
    at: 2026-08-28T13:30:04.287Z
sources:
  - id: openwiki-source-056769c1f04b8200607c0b6c
    resource: repo://deploy/helm/psfn/templates/_helpers.tpl
  - id: openwiki-source-5b54a58d1b51cd490b0e7162
    resource: repo://package.json
  - id: openwiki-source-a22a5ed69a2d6a733b2e1081
    resource: repo://scripts/compose-lifecycle.ts
  - id: openwiki-source-4a9dbc3063c857d68328bbf5
    resource: repo://scripts/compose-verification.ts
  - id: openwiki-source-d9569c1f3b541cc65b667c20
    resource: repo://scripts/helm-lifecycle.ts
  - id: openwiki-source-7c246e8252d64c430a71a85c
    resource: repo://scripts/helm-native-garden.ts
  - id: openwiki-source-126098d0f933fde69a6fcc75
    resource: repo://scripts/local-lifecycle.ts
  - id: openwiki-source-316b0118b74e67f1e76ac41d
    resource: repo://scripts/verify-backup-restore.ts
  - id: openwiki-source-2ade7e8c553ba504d962984c
    resource: repo://src/app/maintenance/session-repair.ts
  - id: openwiki-source-19a1ddd9583fc45bf00572bb
    resource: repo://src/app/operator/kube-self-update-job-main.ts
  - id: openwiki-source-7fe0e447813f0b25b4eefa32
    resource: repo://src/app/operator/kube-self-update-transport.ts
  - id: openwiki-source-8358fa43671b27131ad6db25
    resource: repo://src/persistence/backups/backup-root.ts
  - id: openwiki-source-3a7438f67efa3f97ec8c8e99
    resource: repo://src/persistence/backups/config.ts
  - id: openwiki-source-bc54fd8c104d6e8ef96a92fe
    resource: repo://src/persistence/backups/encryption.ts
  - id: openwiki-source-638b8d6c38ed50ee24c97039
    resource: repo://src/persistence/backups/fleet-scheduler.ts
  - id: openwiki-source-188def125289a17460d60e2e
    resource: repo://src/persistence/backups/postgres-restore.ts
  - id: openwiki-source-d32c8155e5814d234d6991b1
    resource: repo://src/persistence/backups/retention.ts
  - id: openwiki-source-eccfa04d279cc36245001846
    resource: repo://src/persistence/backups/service.ts
  - id: openwiki-source-9d44cf78cea2be6e4d78139f
    resource: repo://src/system/config/backup-config.ts
  - id: openwiki-source-6073edacbd68b077d6a63168
    resource: repo://src/system/lifecycle/kube-auto-rollback.ts
  - id: openwiki-source-9165457506e48952c2400d2a
    resource: repo://src/system/lifecycle/kube-deploy-pipeline.ts
  - id: openwiki-source-685e1758eaa652d1ea9581cf
    resource: repo://src/system/lifecycle/kube-post-rollout-validation.ts
  - id: openwiki-source-0181fe007fab847b570a5ce4
    resource: repo://src/system/lifecycle/kube-self-update-job.ts
generated: { by: "openwiki/0.4.3", at: "2026-08-28T13:30:04.287Z" }
---

# Operations and Lifecycle

The repository owns complete lifecycle commands for exactly three public
deployment paths: **Docker Compose** (`scripts/compose-lifecycle.ts` +
`docker/compose.yml`), **repository-native** (`scripts/local-lifecycle.ts`
running the built entrypoints on the host), and **Helm / Kubernetes**
(`scripts/helm-lifecycle.ts` + `deploy/helm/psfn`). The split runtime —
gateway, isolated agent, operator — is the only supported runtime shape, and
Postgres (pgvector) is the only persistence backend; there is no SQLite runtime
path and no parallel Kustomize/proxy deployment tree. Live details of any
installation (addresses, kubeconfig, Helm values, credentials, host inventory,
infrastructure automation) are operator-owned and must never be committed.

Every lifecycle command runs from the same checkout and environment used for
installation, validates the required owner files and credentials before acting,
and never silently switches providers or deployment paths.

## Lifecycle map

| Operation | Docker Compose | Repository-native | Helm / Kubernetes |
| --- | --- | --- | --- |
| Start / install | `npm run compose:up` | `npm run local:up` | `npm run helm:up` |
| Inspect | `npm run compose:status` | `npm run local:status` | `npm run helm:status` |
| Diagnose | `npm run compose:doctor` | `npm run local:doctor` | `npm run helm:doctor` |
| Full persistence proof | `npm run compose:verify` | `npm run local:verify` | `npm run helm:verify` |
| Restart | `npm run compose:restart` | `npm run local:restart` | `npm run helm:restart` |
| Update | `npm run compose:update` | `npm run local:update` | `npm run helm:update` |
| Logs | `npm run compose:logs` | `npm run local:logs` | `npm run helm:logs` |
| Stop, preserving data | `npm run compose:down` | `npm run local:down` | `npm run helm:down` |

All three lifecycles use the same default local forwarding ports: Garden at
`127.0.0.1:10053` and the OpenAI-compatible API at
`http://127.0.0.1:10054/v1`. Ports are overridable per path: `PSFN_API_PORT` /
`PSFN_GARDEN_PORT` for Compose and Helm, `API_PORT` / `ADMIN_PORT` for the
repository-native path, whose in-process operator alert sink additionally
defaults to `PSFN_LOCAL_ALERT_PORT` 10055. Compose and repository-native take
the Garden `ADMIN_TOKEN` from the ignored `.env`; Kubernetes keeps it in the
retained application Secret and exposes it only through `npm run helm:token` on
explicit request.

Standalone browser login requires an explicitly configured HTTPS proxy origin
and immediate peer allowlist; local bearer automation remains available on
loopback. Compose and Helm refuse unconfigured non-loopback browser listeners.
See [Garden browser sessions](security/garden-browser-sessions.md) for configuration,
cookie lifetime, CSRF, logout, and proxy requirements. Lifecycle doctors probe
Garden with bearer credentials rather than browser login cookies.

## Authentication

**Fleet auth (SSO) is optional. A key unlocks everything SSO unlocks.** No
function of the runtime may require single sign-on: `fleet-auth.json` may ADD
the Discord SSO router, lifecycle ceremonies, and SSO principals, but its
presence never removes or replaces key authentication, never disables a
surface, never changes routing, and is never a precondition for a feature. A
one-person, one-companion deployment without `fleet-auth.json` reaches every
function — Hub device enrollment, `world.body` / `world.travel`, presence
follow, multi-companion routing when `companions.json` declares it — with keys
alone (operator rule 2026-09-09, bead `psfn-framework-n66dn`).

The key kinds, and what each opens:

| key | where it lives | what it unlocks |
|---|---|---|
| `API_KEY` | `.env` / app Secret | the OpenAI-compatible `/v1` API as the operator principal, and the Companion UI WebSocket (`/companion-ui/companions/<uuid>/ws`) as an operator key session when `COMPANION_UI_ORIGIN` (or fleet auth) pins its origin |
| `ADMIN_TOKEN` | `.env` / app Secret (`npm run helm:token`) | Garden login and the Garden admin API, the Fleet portal and usage summary, lifecycle and account authority, and the browser Companion UI (page, session status, roster, approvals, and its WebSocket through the HttpOnly `psfn_token` cookie set by `/fleet/login`), with or without fleet SSO |
| `API_SATELLITE_KEYS` | `.env` / app Secret | per-satellite `/v1` principals (`api-key-<sha256[:24]>`) that `satellites.json` `auth.apiKeyPrincipalIds` admits |
| `TESTING_HARNESS_API_KEY` | `.env` / app Secret | the testing-harness door declared in `channels.json` `api.testingHarness` |
| Hub device key (Ed25519) | operator-held private PEM on the hub; public half in the verifier ring | short-lived `X-PSFN-Hub-Device-Assertion` tokens that admit an enrolled Hub device — the authority behind `world.body`, `world.travel`, and device-bound turns |
| `GATEWAY_SESSION_HMAC_KEY` | `.env` / app Secret | session integrity; also seeds the Hub device audit pepper when `HUB_DEVICE_ASSERTION_AUDIT_PEPPER` is unset |

The Hub device verifier ring is an owner-file block of its own
(`satellites.json` `hubDeviceAssertions`, or the file named by
`PSFN_HUB_DEVICE_ASSERTIONS_PATH`); `fleet-auth.json` may carry the same block
and wins when both exist, but is not needed. The key-only recipe is in
[operator/fleet-auth.md](operator/fleet-auth.md#hub-device-authority-without-fleet-auth).

## Credential migration

Chart and runtime credential validation uses the shared policy in
`deploy/helm/psfn/files/credential-policy.json`: 32–512 printable ASCII characters,
at least 12 distinct characters, no published placeholders, and no repeated
patterns. These checks are a screening rule, not a measurement of entropy;
generate each local credential independently from 32 cryptographically random
bytes. API, Garden, gateway HMAC, backup, role proofs, satellite and PostgreSQL
credentials are checked before serving their respective runtime surfaces,
including database URLs loaded from agent credential files. Chart-created
Redis and inline third-party credentials receive the same checks. The explicit
local insecure modes still allow absent credentials on their supported loopback
surfaces; they do not make a supplied weak credential acceptable.

Upgrading does not rotate credentials automatically. `helm:up` preserves valid
application and PostgreSQL values; a weak retained value or failed Kubernetes
Secret read stops the operation with a role-only diagnostic. Secret application
errors suppress Kubernetes response bodies, which may contain secret material.
Offline Helm rendering cannot verify the contents or existence of a named
external Secret; references must name operator-provisioned Secrets with the
configured required keys. Runtime checks remain active for those inputs.

For a deployment that used published defaults or shorter credentials:

1. Keep a tested restore point and the previous pinned release available. Stop
   all writers sharing the companion journals and database. Inventory the
   affected roles privately; do not paste values into tickets, logs or Helm
   values/history. Treat published defaults as compromised.
2. Generate independent replacement API, Garden, satellite and database
   credentials in the operator's secret store. Coordinate PostgreSQL role
   password changes with every corresponding credential URL/file and Secret;
   changing only the Kubernetes Secret does not change the database password.
   Update satellite clients and their governed principal bindings together.
3. Preserve journal integrity and backup readability before retiring keys.
   Using the previous pinned release offline, verify old journal chains, select
   a strong active HMAC key, and perform the sanctioned, reason-bearing
   `session:repair:integrity` re-sign procedure with a durable audit record and
   backup. Verify the resulting chains with the new key before removing the
   weak old key from the runtime keyring. Do not just replace the HMAC key.
   Restore/decrypt existing backup archives with their original keys and create
   verified replacement archives under a strong new backup key; retain original
   keys securely offline for as long as original archives are retained.
4. Update operator-owned Secrets without printing their contents, then run
   `helm:up` and `helm:doctor`. Verify authenticated API/Garden access, satellite
   principals, journal integrity and a backup/restore round trip before resuming
   ordinary operation. Keep the tested restore point until validation succeeds.

## Access and readiness

`*:doctor` is the routine readiness check on every path. It verifies the
supervisor/workloads, the Postgres role/schema topology, gateway
`/health` with the `memory`, `embeddings`, and `scheduler` subsystems healthy,
Garden `/health` and the bearer-authenticated Garden
UI. `*:verify` goes further: it runs one real provider-backed chat turn, proves
the exact user/assistant pair landed in the canonical `_turn_records` JSONL
journal, performs a full runtime restart (Compose restart, supervised restart,
or `kubectl rollout restart` of all three Deployments), and re-proves the same
persisted turn plus the authenticated surfaces afterwards.

Garden `/health` reports admin-transport reachability only (one companion, or
every registered fleet target). The Garden operator process opens no
PostgreSQL store, so a degraded optional store (model usage, analysis traces,
and so on) is reported by the process that owns it: the agent `/health`
`memory` check lists it under `meta.postgresReadiness.degradedStores`.

`*:down` on every path stops compute while retaining runtime data; resume with
the corresponding `*:up` and then run `*:doctor`. Manual volume deletion,
`docker compose down --volumes`, or Helm uninstall are not ordinary stop
operations.

## Docker Compose lifecycle

`scripts/compose-lifecycle.ts` is the supported persistent single-host
deployment. `loadContext` reads the ignored `.env` (explicit process
environment wins over file values), requires `COMPANION_ID`,
`PSFN_POSTGRES_SUPERUSER_PASSWORD`, `PSFN_COMPANION_DATABASE_PASSWORD`,
`PSFN_SHARED_MIGRATION_DATABASE_PASSWORD`, `API_KEY`, `ADMIN_TOKEN`,
`GATEWAY_SESSION_HMAC_KEY`, `PSFN_BACKUP_ENCRYPTION_KEY`, and
`PSFN_PROVIDER_API_KEY`, and rejects a `PSFN_IMAGE` ending in `:latest`. The
data root defaults to `data/` (`PSFN_DATA_ROOT`); the lifecycle injects the
host UID/GID (`PSFN_HOST_UID`/`PSFN_HOST_GID`) and records `PSFN_GIT_COMMIT` so
image builds carry provenance. Before any command runs, the required
system-data files (`settings.json`, `models.json`, `providers.json`,
`companions.json`) and companion files (`companion.json`, `scheduler.json`,
`capability-tier.json`) must exist, and the host directories for the
workspace, logs, tmp, backups, and models are created.

- `compose:up` / `compose:update` — validate the Compose file, run
  `docker compose up -d --build --wait --wait-timeout 900`, then `doctor`.
  `update` is the same safe, data-preserving convergence as `up`.
- `compose:status` — `docker compose ps`.
- `compose:doctor` — verifies the required services (`postgres`,
  `operator-alert-sink`, `gateway`, `agent`, `garden`) are running, gateway
  subsystems are healthy, Garden health/login/authenticated UI succeed, and the
  Postgres role/schema topology is exactly two roles
  (`companion_main_runtime`, `shared_schema_migration`) and three schemas
  (`extensions`, `companion_main`, `shared`).
- `compose:verify` — doctor, then a real provider-backed chat whose exact turn
  is asserted in the canonical TurnRecord journal, a restart of
  `gateway`/`agent`/`garden`, and a re-assertion that the same persisted turn
  survived.
- `compose:restart` — `docker compose restart gateway agent garden`, then
  `up -d --wait --wait-timeout 300`, then `doctor`.
- `compose:logs` — follows `gateway`, `agent`, and `garden` logs.
- `compose:down` — `docker compose down`; persistent data and the Postgres
  volume are preserved.

### Ephemeral onboarding smoke stack

`docker/docker-compose.smoke.yml` is a separate, disposable stack for the
"someone can run it" contributor path; it is not the persistent deployment above
and is explicitly not production-hardened. Drive it with `npm run smoke:docker`
(`scripts/smoke-docker.mjs`). It is the one local command that runs gateway,
agent, Garden, Satellite Hub, and companion-ui together: it brings the stack up,
proves the gateway API edge and the gateway/agent RPC, checks Garden `/health`,
verifies the Satellite Hub and companion-ui surfaces (including the hub
`session.ready` handshake decoded by companion-ui's own codec), and then drives
one chat turn while a hub websocket session is open. That turn's `post_turn`
`emotion.snapshot` must arrive on the session through the gateway companion
relay and the hub, which proves a relay payload end to end. Its exit codes are
`0` (all selected runtime journeys), `3` (hub/companion-ui source-contract divergence),
and `1` (failure). Host ports are loopback-only and overridable with
`PSFN_SMOKE_API_PORT`, `PSFN_SMOKE_HUB_PORT`, `PSFN_SMOKE_COMPANION_UI_PORT`,
and `PSFN_SMOKE_GARDEN_PORT`.
`--keep-up` leaves the stack running; the default tears it down with
`docker compose down -v`.

The smoke also drives the runtime journeys described in
[`testing.md`](./testing.md): streamed/durable turn agreement and restart,
automatic memory, failure/cancellation recovery, approval effects, and a real
key-auth browser. Each invocation owns a unique Compose project and chooses
available loopback ports unless explicitly configured. Evidence is written to
`PSFN_SMOKE_ARTIFACT_PATH` or the project's temporary evidence directory.

#### The keyless contract

**No provider account is needed, and none is accepted.** The stack ships a
deterministic OpenAI-compatible double, `provider-stub`
(`scripts/ops/psfn-compose-smoke-provider-stub.mjs`), on the internal-only
network, and its own owner-file fixtures under `docker/smoke-fixtures/` that the
seed lays into `SYSTEM_DATA_DIR` in place of the repository `providers.seed.json`
and `models.seed.json`. Those fixtures declare one `generic_openai` provider,
`smoke-stub`, at `http://provider-stub:3000/v1` with an `apiKeyRef` naming
`PSFN_SMOKE_PROVIDER_STUB_API_KEY`, and route all ten canonical model purposes at
its two models (`smoke-stub-chat` carries `supportsVision`; `smoke-stub-background`
is the second distinct model the L3 screener requires). The gateway holds that
bearer and nothing else — the compose file has no `OPENROUTER_API_KEY` slot.

This is a substitution of configuration, not a weakening of policy. Every
fail-closed path is intact and exercised:

- `assertScreenerBackendReady` still refuses to start intake screening when the
  screener provider has no gateway-resolved credential
  (`src/boundary/gateway/intake/screener-transport.ts`). It passes here because
  the gateway genuinely resolves the stub bearer through the credential vault.
- The double **authenticates**: a request without that exact bearer gets `401`,
  so a green smoke proves the gateway resolved and presented the credential.
- The double answers the real wire protocol (pi-ai always sends `stream: true`
  with `stream_options.include_usage`) and returns each intake screener's exact
  verdict schema, which those screeners still validate and still reject when
  malformed.
- Production seeds, Helm values, and `docker/compose.yml` are untouched. Nothing
  outside this disposable profile references the stub or the fixtures.

What the smoke stack therefore proves: the split runtime boots, migrations
apply, the gateway/agent RPC connects, the hub and companion-ui surfaces verify,
and runtime journeys produce their asserted durable outcomes. What it
does **not** prove: that a real provider account, model slug, or egress path
works. That is `npm run compose:verify` against `docker/compose.yml`, which
drives a real provider-backed turn. Do not point the smoke stack at a real
provider.

Because the double is part of the stack, the harness now requires the `llm`
health subsystem to be healthy alongside `memory`, `embeddings`, and
`scheduler`, and a non-2xx chat response is a plain failure — there is no
"stopped at the provider boundary" outcome left to excuse one.

Every PSFN deployment is a fleet, so the smoke stack must satisfy the same
multi-companion credential topology as the supported path: the shared
schema-migration authority and the companion runtime each authenticate as their
own PostgreSQL role. The `seed` service therefore waits for Postgres to become
healthy and runs `scripts/ops/psfn-compose-smoke-provision-db.mjs`, which
provisions `shared_schema_migration_smoke` and `companion_smoke_runtime` (schema
`companion_smoke`, database `psfn_smoke`) through the same
`scripts/ops/lib/postgres-tenancy.mjs` module the production
`scripts/ops/psfn-compose-bootstrap.mjs` uses, so the two topologies cannot
drift. The names are smoke-only on purpose: that provisioning step creates
login roles and resets their passwords from compose-supplied values, so it refuses any target whose database, host, or role
names are not the smoke stack's (psfn-framework-2xt9c). That database step runs after every owner-file,
manifest, registry, and card write: the seed's file-laying phase depends on
nothing external, so it is the seed's single external-state boundary. The superuser credential exists only inside the seed;
the gateway authenticates as `companion_smoke_runtime` (its
`POSTGRES_DATABASE_URL` must match the primary companion credential exactly),
and the agent receives that same credential as a 0600 file on the auth volume.
`npm run smoke:docker` generates the superuser and role passwords per run
(`PSFN_SMOKE_POSTGRES_PASSWORD`, `PSFN_SMOKE_SHARED_MIGRATION_PASSWORD`,
`PSFN_SMOKE_COMPANION_DB_PASSWORD`); pass them only to reuse a stack with `--no-up`. A gateway that exits with
`Shared schema migration database credential must authenticate as configured
topology role shared_schema_migration_smoke` means the seed's provisioning step did not
run or did not reach Postgres.

Three further fleet contracts the stack must satisfy, each of which previously
stopped startup after the credential topology passed:

- `satellites.json` declares `sharedDevice` authority naming the deployment's
  companion. A fleet refuses an ungoverned satellite, and every deployment is a
  fleet, so `scripts/ops/psfn-compose-smoke-satellites.mjs` writes the smoke
  companion as primary, sole emanation member, and sole observer.
- `workspaces/shared` is its own named volume. The gateway creates
  `workspaces/shared/artifacts` on startup and cannot write the root-owned
  image-layer directory; the seed chowns the volume to the runtime UID.
- The agent binds `ADMIN_TRANSPORT_SOCKET=/run/psfn/garden-admin-<companionId>.sock`.
  N agent processes cannot share one admin socket, so a fleet agent rejects the
  unsuffixed default.

## Repository-native lifecycle

`scripts/local-lifecycle.ts` runs the built runtime directly on the host under
a detached supervisor. `loadLocalContext` requires the full generated `.env`
(including `POSTGRES_ADMIN_DATABASE_URL`, the three role-bound database URLs,
`GATEWAY_SOCKET`, `ADMIN_TRANSPORT_SOCKET`, `PSFN_AGENT_AUTH_DIR`,
`BACKUP_ROOT_DIR`, and the workspace/character-card paths) and resolves every
path relative to the repo. It defaults `API_PORT` to `10054`, `ADMIN_PORT` to
`10053`, and `PSFN_LOCAL_ALERT_PORT` to `10055` (an in-process local operator
alert sink addressed by `NTFY_BASE_URL`/`NTFY_TOPIC`, default topic
`local-operator-alerts`), forces `NODE_ENV=production` and
`PERSISTENCE_BACKEND=postgres`, and creates the runtime-owned directories.
Runtime state lives in `local-lifecycle.json` (`RuntimeState`:
`starting`/`running`/`failed`/`stopped`, supervisor PID, component PIDs,
`gitHead`) and `local-release.json` (`ReleaseState`: last-good build dir,
recorded time, git head) under the temp dir, with a consolidated log at
`local-runtime.log`.

- `local:up` — preflights the three ports, removes stale Unix sockets (and
  refuses to replace a non-socket at a socket path), runs the Postgres
  bootstrap (`scripts/ops/psfn-compose-bootstrap.mjs`), ensures the runtime
  build (`npm run build:runtime`) and Garden UI build, prefetches the pinned
  local ONNX model assets on first start, then spawns a detached
  `tsx local-lifecycle.ts supervise` process.
- `supervise` — writes the `starting` state, then starts
  `operator-alert-sink` (`scripts/ops/psfn-compose-smoke-operator-alert-sink.mjs`),
  `gateway` (`dist/gateway-main.js`), `agent` (`dist/agent-main.js`), and
  `garden` (`dist/operator-main.js`). The agent receives role-bound credentials
  from `PSFN_AGENT_AUTH_DIR` (`agent-auth.env` lines must match the strict
  `export KEY=value` grammar and include `GATEWAY_COMPANION_AUTH_TOKEN`,
  `GATEWAY_SESSION_INTEGRITY_AUTH_TOKEN`, and `PSFN_BACKUP_ENCRYPTION_KEY`) and
  the `postgres-database-url` file; the gateway process is started with the
  superuser/migration credentials stripped from its environment. Startup waits
  up to 10 minutes for the gateway `/health` surface. If any child exits
  unexpectedly the state flips to `failed` and all children are stopped with
  SIGTERM then SIGKILL; SIGINT/SIGTERM to the supervisor performs the same
  graceful teardown and records `stopped`.
- `local:status` — prints state status, supervisor/component PID liveness, any
  recorded failure, and the log path.
- `local:doctor` — validates the state file, that every component PID is alive,
  gateway subsystems, the local alert sink, Garden health/login/UI, and the
  Postgres role/schema topology.
- `local:verify` — doctor, real chat with TurnRecord journal proof, full
  supervised restart, and re-proof of the persisted turn.
- `local:update` — doctor first, then copies the current `dist/` to
  `tmp/local-dist-good-<timestamp>` as the last-good build, builds the current
  checkout, restarts, and records the release state. On any failure it stops
  the runtime, preserves the failed build under
  `tmp/local-dist-failed-update-<timestamp>`, restores the last-good build, and
  restarts before throwing.
- `local:recover` — restores the last-good build recorded by the most recent
  `local:update`, preserving the replaced build.
- `local:logs` — tails the consolidated runtime log.
- `local:down` — SIGTERMs the detached supervisor and waits up to 30 seconds;
  owner files, workspace, memories, and PostgreSQL data are preserved.

## Helm / Kubernetes lifecycle

`scripts/helm-lifecycle.ts` requires `PSFN_KUBE_CONTEXT` explicitly and never
guesses a live cluster; `PSFN_HELM_NAMESPACE` and `PSFN_HELM_RELEASE` default to
`psfn` and must be Kubernetes DNS labels. It validates the 11 required system
owner files (including `trust-policy.json`, `intake-policy.json`,
`backup.json`, `mcp-servers.json`, `automata-policy.json`, `places.json`, and
`runtime-prompt-layers.json`) and six companion files (including
`charge-policy.json`, `skills.json`, and `partner-affect-shadow.json`), then
requires exactly one `companions.json` entry with valid UUID and the
`companion_main` / `companion_main_runtime` tenancy contract, and exactly one
enabled provider whose `apiKeyRef` names an uppercase environment variable.
Provider credentials are exported to the process environment and never enter
Helm values.

Images must be pinned: `PSFN_IMAGE` must be an exact tag or a
`@sha256:<64 hex>` digest — never `latest`/`main`/`main-latest`. When
`PSFN_K3D_CLUSTER` or `PSFN_HELM_LOCAL_BUILD=1` selects a local build, the
lifecycle builds and imports `psfn-framework:s11-<12-char-shortsha>` (digest
references are rejected for local builds), and the k3d cluster name must equal
the `k3d-<cluster>` context exactly.

- `helm:up` / `helm:update` — deploy, then replace the supervised
  port-forwards (a healthy pre-upgrade forward can remain attached to a pod
  Helm is terminating), reconcile the native Garden edge, and run `doctor`.
- `deploy` — ensures the chart's pinned cert-manager (`v1.20.3`) with an
  idempotent `helm upgrade --install`, ensures the namespace, stages the owner
  files into the `<release>-owner-files` ConfigMap, stages the
  `<release>-runtime-secrets` and `<release>-postgres-secrets` Secrets (existing
  secret values are retained across runs; the runtime role-proof tokens are
  derived with HMAC-SHA256 from `GATEWAY_SESSION_HMAC_KEY`), builds/imports the
  image, and runs `helm upgrade --install --atomic --wait --wait-for-jobs
  --timeout 30m` with the image, runtime, owner-file, and secret references
  passed as `--set-string` values. `fleet`, `fleetAuth`, `redis`, and `emosim`
  are disabled and `modelPrefetch` enabled by the lifecycle's own values.
- `helm:status` — Helm status, pod/PVC listing, and local connection state.
- `helm:connect` / `helm:disconnect` — start/stop the supervised loopback
  `kubectl port-forward` processes (`<release>-gateway` to the API port, and
  `<release>-garden` to the Garden port unless a native k3d Garden is in use).
  Forward PIDs are recorded in `/tmp/psfn-helm-<identity>.json` where identity
  is derived from `kubeContext\0namespace\0release`; stale forwards are
  detected and replaced. `disconnect` stops only the forwards — cluster
  workloads, the native k3d Garden binding, and a configured Tailscale Serve
  route keep running.
- `helm:doctor` — Helm release status `deployed`, exactly 1/1 ready for the
  `gateway`, `agent`, `garden`, and `operator-alert-sink` Deployments plus the
  `postgres` StatefulSet, gateway subsystems, Garden health/login/UI.
- `helm:verify` — real chat with `X-Session-Id` (`helm-verify-<uuid>`), reads
  the exact TurnRecord JSONL back out of the agent pod's PVC via
  `kubectl exec` (path
  `/runtime/companion-data/main/state/sessions/_turn_records/<channelId>.jsonl`),
  restarts all three Deployments with `kubectl rollout restart` + status, then
  re-asserts the same persisted turn and runs `doctor`.
- `helm:restart` — rollout restart of gateway/agent/garden, wait for readiness,
  reconnect, reconcile the Garden edge, `doctor`.
- `helm:logs` — follows all release container logs.
- `helm:token` — prints the runtime `ADMIN_TOKEN` from the Secret.
- `helm:down` — stops supervised forwards and scales every release Deployment
  and StatefulSet to zero, preserving PVCs, Secrets, the Helm release, owner
  files, memories, and Postgres data.

### Native k3d Garden and Tailscale

`PSFN_K3D_NATIVE_GARDEN=1` (requires `PSFN_K3D_CLUSTER`) maps
`https://127.0.0.1:<gardenPort>` directly to the k3d server node's Traefik
HTTPS ingress, bypassing the load balancer; the lifecycle creates the pinned
cluster when absent and fails without deleting or changing an existing cluster
with a different port mapping. `PSFN_TAILSCALE_SERVE=1` additionally requires
the native garden and a `PSFN_TAILNET_HOST` matching the currently connected
node (`*.ts.net`); Tailscale terminates browser-trusted HTTPS and forwards to
the same local route. Both roots must return exactly `302 Location: /login`,
preserving standalone Garden token authentication.

## Operator self-update job

The kube self-update operator job (`src/app/operator/kube-self-update-job-main.ts`)
is the production caller that turns the guarded deploy pipeline, the
post-rollout validation gate, and the Helm rollback safety net into one live,
credential-bearing flow. It constructs the docker/helm/kubectl transports in
the **operator** process only — the agent never carries them. It is invoked by
the operator (or CI) after an approved deploy is dispatched, and exits
fail-closed: any missing or invalid pinned config aborts before touching the
cluster.

`resolveKubeSelfUpdateJobEnvConfig` validates the whole job environment up
front: `PSFN_KUBE_SELF_UPDATE_ENABLED=true`, DNS-label namespace/release/
resource prefix, a 40-character `PSFN_GIT_COMMIT`, a pinned
`PSFN_KUBE_TARGET_IMAGE`, the repo/chart/dockerfile paths, the Garden health /
model route / chat completions URLs, the expected model id, the
`PSFN_CONFORMANCE_EXEC_CMD` and `PSFN_DIAGNOSTICS_EXEC_CMD` JSON arrays, and
optional `PSFN_HELM_GLOBAL_ARGS`/`PSFN_KUBECTL_GLOBAL_ARGS`.
`PSFN_AUTO_ROLLBACK_ENABLED` defaults to true; `PSFN_VERIFY_BACKUP_CMD` is
required at run time and is executed through the injected command runner.

The target image reference also selects how the built image reaches the node
(`src/system/lifecycle/kube-image-delivery.ts`):

- A loopback-registry reference (`localhost:<port>/<name>:<tag>` or
  `127.0.0.1:<port>/<name>:<tag>`) is delivered by `docker push`. The job then
  proves through the registry API (`http://127.0.0.1:<port>/v2/`) that the tag
  serves exactly the manifest digest Docker recorded for the push and that the
  manifest's config digest is the local image ID; any mismatch fails the
  `import` stage before Helm runs. This is the production path: kubelet image
  GC can delete an unused image at any time, and only a registry image can be
  pulled again. `PSFN_IMPORT_IMAGE_CMD` must be unset for these references.
- A registry-less `localhost/<name>:<tag>` reference (local k3d/k3s test
  clusters) is imported into containerd by the operator-supplied
  `PSFN_IMPORT_IMAGE_CMD`, which receives `PSFN_IMPORT_FROM`
  (`docker.io/library/<name>:<tag>`), `PSFN_IMPORT_TO`, and
  `PSFN_IMPORT_REFERENCE`. It is required for these references. Imported images
  exist only in containerd and are exposed to image GC.
- Any other reference (an off-host registry, a digest reference, a floating
  tag) is rejected while the configuration is resolved.

```mermaid
flowchart TD
  CFG["resolveKubeSelfUpdateJobEnvConfig: fail-closed validation"]
  PIP["runKubeSelfUpdateJob"]
  PRE["preconditions: clean tree at sourceCommit + verified restorable backup"]
  ARC["archive source + sha256"]
  GATE["quality gates"]
  BUILD["docker build + deliver: registry push with digest verification, or PSFN_IMPORT_IMAGE_CMD for localhost/ test images"]
  K3D["k3d validation"]
  HELM["helm upgrade: the only live mutation"]
  VERDICT["post-rollout gate writes bound verdict release + helmRevision + sourceCommit"]
  DEC{"decideAutoRollback"}
  H["healthy: report healthy"]
  RB["rollback to strictly-earlier deployed or superseded revision, wait, record act-once ledger"]
  SURF["surface to operator, never auto-rollback without a bound verdict"]
  NOPREV["surface no_previous_revision"]

  CFG --> PIP
  PIP --> PRE --> ARC --> GATE --> BUILD --> K3D --> HELM --> VERDICT --> DEC
  DEC -- "healthy" --> H
  DEC -- "unhealthy, not already acted, target exists" --> RB
  DEC -- "no verdict, mismatch, malformed, waived, or already acted" --> SURF
  DEC -- "unhealthy but no previous revision" --> NOPREV
```

*The self-update job runs the deploy pipeline, persists a post-rollout verdict bound to the exact rollout, and auto-rolls back exactly once when that verdict is unhealthy.*

### Deploy pipeline and fail-closed ordering

`runKubeDeployPipeline` (`src/system/lifecycle/kube-deploy-pipeline.ts`) runs
stages in order: `preconditions` (clean working tree at the source commit plus
a verified backup), `archive` (git archive + sha256), `gate` (quality gates;
empty gate lists are rejected outside a justified emergency recovery),
`build`, `import`, `k3d_validation`, `helm_upgrade`, and
`post_rollout_validation`. The Helm upgrade is the **only** stage that mutates
the running release; a failure in any earlier stage yields a record with
`liveUntouched === true` and no rollback. Live Helm values are captured before
upgrade and redacted (secret-bearing keys replaced with `[redacted]`) in the
record. The live transports (`createExecFileCommandRunner`,
`createLiveDeployPipelineRunner`, `createLiveHelmRollbackApi`,
`createLiveRollbackTargetResolver` in
`src/app/operator/kube-self-update-transport.ts`) shell out to
git/docker/helm/kubectl, propagate every command failure, and parse
`helm history` to resolve the current revision. The rollback-target resolver
only ever returns the highest strictly-earlier revision whose status is
`deployed` or `superseded` — never a `failed` or `pending-*` revision.
`helm rollback --wait` creates a new revision whose content is the target's,
and the resulting revision is read back from history.

### Post-rollout validation and auto-rollback

The post-rollout gate (`src/system/lifecycle/kube-post-rollout-validation.ts`)
runs nine checks against the live-rolled companion: `rollout_status`,
`garden_health`, `model_route`, `pgvector`, `redis_ping`, `agent_readiness`,
`chat_turn_probe`, `tool_conformance` (the only check that may be explicitly
skipped, with a recorded reason), and `log_scan`. It is fail-closed: any
inconclusive, erroring, or timed-out check counts as a failure, and the gate is
healthy only when every required check passes or the run carries a documented
emergency waiver with a non-empty justification. The verdict is persisted
(`post-rollout-validation-latest.json` style store with a bounded history) on
both the healthy and unhealthy paths before the rollback surface consults it.

`runKubeSelfUpdateJob` (`src/system/lifecycle/kube-self-update-job.ts`)
enforces three contracts: persist is always wired when auto-rollback is enabled
(and the job refuses to run without a validation runner then); every
`executeAutoRollback` call is serialized through a process-wide single-flight
guard so the act-once ledger's read-modify-write never races; and auto-rollback
is evaluated only after the rollout reached a live Helm revision.
`decideAutoRollback` (`src/system/lifecycle/kube-auto-rollback.ts`) trusts the
latest verdict only when it binds to the current rollout on
`(release, helmRevision, sourceCommit)`; a missing, malformed, or stale verdict
is surfaced to the operator and never read as health and never auto-rolled
back; a `waived` verdict is surfaced; a healthy verdict reports healthy; an
unhealthy verdict for the current rollout triggers exactly one rollback unless
the ledger already records one (act-once). The job exit codes are: `0` when the
pipeline succeeded and the rollout is healthy, `2` when the safety net rolled
back, and `1` for every other terminal state the operator must inspect.

## Backups and retention

Backup behavior is governed by the system owner file `backup.json`
(`src/system/config/backup-config.ts`: `intervalHours` ≥ 1,
`maxRotatingBackups` ≥ 1, `maxDailyBackups`/`maxWeeklyBackups`/
`maxMonthlyBackups`, `mirrorDir`, `verifyRestore`, `groupMode`, and
`encryption.mode: "required"` with an env `keyRef`), plus environment
overrides (`BACKUP_INTERVAL_MS`, `BACKUP_RETENTION_COUNT`, `BACKUP_MIRROR_DIR`,
`BACKUP_VERIFY_RESTORE`, `BACKUP_GROUP_MODE`, `BACKUP_ROOT_DIR`). Defaults are
a 12-hour interval, 9 rotating / 7 daily / 2 weekly / 1 monthly slots, and
`verifyRestore: true`; the encryption key environment variable is mandatory —
config resolution throws when it is missing. The backup root must be durable
and writable: `assertBackupRootWritable` (`src/persistence/backups/backup-root.ts`)
performs create/write/remove probes and fails closed with
`BackupRootNotWritableError` when the lane's volume was never mounted.

### Backup lanes

- **Single-companion**: the agent scheduler registers the `scheduled-backup`
  task ("Session + database backup") on the runtime scheduler
  (`src/app/agent/scheduler-runtime.ts`), skipping the first run by default.
  Each cycle runs `runBackupCycle`; a failure is recorded in the runtime
  diagnostics and emitted as a `backup.failed` event.
- **Multi-companion fleet**: exactly one process — the fleet leader,
  deterministically the first companion in `companions.json` order — runs a
  fleet backup cycle that captures every companion slice plus the
  shared/cluster artifact (or one whole-database family artifact in group
  mode); follower processes register no backup lane.
- **Fleet-auth consistent lane**: when `config.fleetAuth` is enabled the
  gateway owns a consistent fleet-auth backup cycle whose cadence survives pod
  restarts through the `fleet-auth-backup-watermark.json` file in the backup
  root; an unreadable watermark schedules a catch-up cycle rather than
  suppressing backups. Its package stores every schema dump once: the name in
  `postgres/` and the one in the recovery artifact's `database/` directory are
  linked in the archive, so unpack the archive as a whole, onto a file system
  with hard links (`tar` refuses the second name on FAT or exFAT).

### What a cycle captures and verifies

`runBackupCycle` (`src/persistence/backups/service.ts`) requires Postgres dump
configuration (a database-less backup is refused), then captures, under a
timestamp-named directory (`YYYYMMDDTHHMMSSFFFZ`): a schema-scoped
`pg_dump --format=custom` archive (schema names are strictly validated before
interpolation; credentials are redacted from errors), a copy of the session
`.jsonl` snapshots, the character card and history, the companion tree with the
L0 memories journal in it (excluding the sessions dir, backup roots, `backups`,
and `state/repair-backups`), the workspace tree
(excluding backup/mirror roots and protected paths — overlapping roots are
rejected up front), the system-config snapshot, an optional Kubernetes Helm
recovery snapshot, and a backup-contents manifest. With `verifyRestore`, the
cycle runs `pg_restore --list` on the dump, optionally restores into a
dedicated scratch database (dropping all user tables/sequences/views each run;
pgvector must be pre-created because it is untrusted on stock installs) and
compares per-table counts against the source, verifies every captured tree
against its manifest, and parses the L0 journal JSONL. When encryption is
configured the staged directory is packaged as `snapshot.tar.gz.enc` encrypted
with AES-256-GCM under an scrypt-derived key, with an `encrypted-backup.json`
manifest recording the KDF parameters, IV, auth tag, sha256, and size, and the
package is asserted immediately.

The cycle runs inside a process that also answers messages. Files are therefore
copied, hashed and checked one after the other in small pieces, between the
other work. The digest in a tree manifest belongs to the bytes that were read
from the source, so the check of the copy also finds damage done on the way. An
entry that was renamed or removed after its directory had been listed makes the
capture look at that directory once more; if entries go on disappearing there,
the cycle fails.

```mermaid
flowchart TD
  TICK["scheduled-backup task fires on the runtime scheduler"]
  DUMP["schema-scoped pg_dump custom archive, credentials redacted"]
  DATA["session .jsonl snapshots, character card and history"]
  TREES["companion tree with the L0 memories journal, workspace tree, system-config snapshot, optional Helm recovery snapshot, contents manifest"]
  VER{"verifyRestore?"}
  CHECK["pg_restore --list, scratch-db restore with per-table counts, tree manifest checks, L0 JSONL parse"]
  ENC{"encryption required?"}
  PKG["AES-256-GCM snapshot.tar.gz.enc package, asserted immediately"]
  RET["applyTieredRetention GFS tiers, newest backup always survives"]
  MIR["after the cycle, in a process of its own: copy to the mirror, removal of pruned copies there"]
  FAIL["runtime diagnostics + backup.failed event"]

  TICK --> DUMP --> DATA --> TREES --> VER
  VER -- "true" --> CHECK --> ENC
  VER -- "false" --> ENC
  ENC -- "yes" --> PKG --> RET --> MIR
  ENC -- "no" --> RET --> MIR
  TICK -. "cycle failure" .-> FAIL
  MIR -. "only the copy failed (mirrorOnly)" .-> FAIL
```

*A scheduled backup cycle captures Postgres, sessions, memories, and the companion/workspace/system trees, verifies restore fidelity when configured, encrypts when required, then applies tiered retention. The copy to the mirror follows after the cycle.*

### Tiered retention and mirroring

After a successful cycle, `applyTieredRetention`
(`src/persistence/backups/retention.ts`) applies GFS tiers: monthly (newest
backup per calendar month), weekly (newest per ISO week), daily (newest per UTC
calendar day), then rotating (most recent unprotected backups). Only
timestamp-shaped directory names participate, so operator inspection copies can
neither hijack the newest-survives invariant nor be pruned; the single newest
backup always survives even if every tier count is zero. Pruned directories are
removed recursively.

A configured mirror (`mirrorDir`, `BACKUP_MIRROR_DIR`) receives a recursive copy
of each completed backup and loses the copies of pruned ones. The mirror may be a
network mount, and a storage that does not answer holds whoever asks it, beyond
any signal. The runtime therefore makes no file call there: the cycle ends with
the local backup, and a child process does the rest
(`src/persistence/backups/backup-mirror.ts`). It has the time that
`scheduler.json` gives a scheduled job
(`healthDetectors.stuckJobs.schedulerTaskBudgetMs`). After that it is killed and
nobody waits for it any longer; as long as it still exists, no second one starts
beside it.

On the mirror a copy is called `.unfinished-<timestamp>` until it is whole, so a
directory with the name of a backup is always a complete one. What a stopped
process left behind is removed with a later backup. When a copy fails, the local
backup stays as it is, the older copies stay where they are, and the failure is
recorded and emitted as `backup.failed` with `mirrorOnly`, so that the alert says
that only the copy failed. There is no second attempt for that backup.

### Restore verification and rehearsal

`npm run verify:backup-restore` (`scripts/verify-backup-restore.ts`) validates
the generic backup/restore contract against the latest snapshot in
`BACKUP_ROOT_DIR` (or an explicit `--backup-dir`, or an auto-generated repo
fixture when neither exists). It decrypts encrypted packages to a temp
directory (cleaned up afterwards), lists the session snapshot files, verifies
the Postgres dump archive via `pg_restore --list`, optionally performs a full
restore-into-scratch-database fidelity check (`--postgres-restore-url`,
`--postgres-source-url`) with restored-vs-source row-count assertions, verifies
the companion/workspace/system-config tree snapshots, the backup-contents
manifest, and the Kubernetes Helm recovery snapshot when required, and prints a
JSON report. Legacy database snapshots that are not `.dump` archives are
rejected — SQLite backup verification is retired; current backups must use
Postgres dump archives and/or tree manifests.

A real recovery rehearsal must restore into an isolated target and prove owner
fingerprints, PostgreSQL state, sessions, workspace content, and post-restore
startup; retention rules, storage endpoints, and recovery evidence remain in
the operator's external configuration authority.

## Data retention across lifecycle operations

- `compose:down` stops and removes containers and the network but preserves
  named volumes and bind-mounted data.
- `local:down` stops the supervisor and all four host processes, preserving
  every persistent root.
- `helm:down` scales workloads to zero, preserving PVCs, Secrets, the Helm
  release, and the local k3d ingress/Tailscale coordinates.
- Updates never replace data roots: `local:update` swaps only `dist/` (with an
  automatic restore of the last-good build on failure), and the Helm seed init
  container imports owner files from the staged ConfigMap **only when absent**
  — once a file reaches its PVC, the PVC remains authoritative across upgrades
  and Garden changes. Helm's `--atomic` upgrade and the operator job's
  auto-rollback restore the previous release revision without touching
  application PVCs, the Postgres StatefulSet claim, or generated Secrets.
- Maintenance/repair CLIs create their own timestamped repair backups before
  mutation.

## Live owner-file reloads

`models.json` hot-reloads in every process: the agent and the gateway each poll
its mtime and apply an edit (a Garden save or a direct write) without a
restart. In the gateway that covers model routing, which reads the registry per
call, and the CogSec intake screeners, whose L2/L3/vision models are
re-resolved and re-verified against the provider backend; a reload that fails
to parse, or a screener selection that would not start, is logged and the
running selection stays.

A companion does not take over an edit that drops a slot its
`modelPurposeSelection` uses: its Garden shows `models` as diverged and names the
slot. The gateway has taken the edit over by then and refuses the calls that ask
for that slot, so put the slot back, or change the selection and restart the
agent. A Garden refuses such a save while its own companion uses the slot, by its
saved selection or by the one it still runs on until its restart.

`settings.json` is not reloaded. A save in the Garden reaches the companion
that Garden belongs to at once, but only for the settings the companion reads
from its config whenever it needs them. For every other setting, and for the
other companions of a fleet, the Garden says after the save which processes to
restart.

After that, each settings page speaks for its own companion only. It names the
settings that companion does not use yet, direct edits of the file included,
until that companion restarts. It does not know what the gateway or another
companion loaded: once its own companion is back, it is silent even if the
gateway was not restarted. So restart everything the notice names. A companion
that is still behind says so on its own page. A value pinned in a companion's
`settings.overlay.json` stays in use there, and changing another part of the same
setting does not copy it into `settings.json`. The gateway reads these files at its
start only: after a change of what it does with them for a companion, her
[speech](channels/voice.md#what-each-companion-of-a-gateway-chooses) and what wakes
her on Discord, restart it too.

`LIVE_SETTINGS_FIELDS` and `RESTART_REQUIRED_SETTINGS_FIELDS` in
`src/system/config/settings-contract.ts` say which setting is which.

Other owner files load at startup and need a restart after a direct edit unless
their own section says otherwise.

## Owner-file contract upgrades

A release that adds a required owner-file field ships two things: the field's
canonical default in `config/*.seed.json` (or, for a nested block, in the
scheduler defaults module), and a migration that writes it into an owner file
that predates it. The migrations are additive only — they seed a canonical
default where the operator set nothing and never rewrite a value that is
already there.

Under Helm the seed init container runs both on every upgrade, so a
chart-managed deployment needs no action:

- `node /app/dist/migrate-required-settings-blocks.js --data-dir <system-data-dir> [--companion-data-dir <dir>] --apply`
  — system owner files, `settings.json` included.
- `node /app/dist/migrate-scheduler-owner.js --data-dir <companion-data-dir> --apply`
  — the per-companion `scheduler.json`. Run it once per companion root.

**A deployment that manages its owner files outside the chart — bare docker,
compose, or a custom operator — must run the same two steps itself after
upgrading the image**, from a checkout with the new `config/` seeds:

```bash
npx tsx src/app/maintenance/migrate-required-settings-blocks.ts \
  --data-dir <system-data-dir> [--companion-data-dir <companion-data-dir>] --apply
npx tsx src/app/maintenance/migrate-scheduler-owner.ts \
  --data-dir <companion-data-dir> --apply
```

Both default to a dry run; drop `--apply` to see the exact paths a run would
add before it writes anything. `npm run preflight:startup-owner-files` performs
the settings half of this as part of its verification pass.

If you skip the step, the runtime no longer refuses to start. Each process
adapts the missing fields to their canonical defaults **in memory** and emits
one warning per owner file naming exactly which paths it filled in — for
example `Run migrate:scheduler-owner --apply; …/scheduler.json is using
canonical defaults for missing blocks: humanEscalation.retention`. Treat that
warning as a pending migration: the values are correct for this process, but
the owner file on disk is still behind, nothing is written to it (the app
containers run a read-only root filesystem and the fleet Garden mounts
companion data read-only), and the warning returns on every restart until you
run the migration. An owner file still carrying the retired pre-bundled
scheduler cadence (`salienceDecayIntervalMs`, `socialGraphBuilder.intervalMs`)
is *not* adapted — that rewrite is ambiguous and only
`migrate-scheduler-owner` resolves it, so startup still fails closed there.
The same holds for the retired blocks that no runtime code read,
`temporalWakeup.wakeSummary` and `artifactLifecycle`: loading fails with a
message naming `migrate-scheduler-owner`, whose run removes exactly those
paths (reported under `removedPaths`) and leaves every other setting as is.
Likewise the removed Buzz and Multica channel plugins: a system `channels.json`
still carrying a `buzz` or `multica` section (at the root or under `channels`)
fails startup with a message naming `migrate-required-settings-blocks`, whose
run strips exactly those sections (reported under `channels.removedPaths`).
Any other unknown channel plugin key still fails closed, in the migration and
at startup.

The settings half of the adaptation reads its defaults from
`$CONFIG_DIR/settings.seed.json` (`./config` when `CONFIG_DIR` is unset), which
the shipped images bake in and both `docker/compose.yml` and the chart set. A
deployment that ships owner files without a seed directory keeps booting exactly
as it did before — the adaptation is skipped with its own warning naming
`CONFIG_DIR`, and the required-field resolvers fail closed as they used to. A
seed that is present but malformed still stops the process: that is a contract
defect, not an upgrade gap.

## Recovery: session repair

`npm run session:repair` (`src/app/maintenance/session-repair.ts`) is the
read-only recovery scan for the canonical session journals: it scans every
`.jsonl` under the sessions dir, reports loaded vs quarantined lines per file
with the quarantine sidecar path, and sets exit code 1 when any corruption
exists — it never writes. The sanctioned L0 re-sign path
(`session:repair:integrity`), the derived-surface rebuilds
(`session:repair:attribution`, `session:repair:transcript-projection`), and
exact-session purge are documented on the maintenance scripts inventory page.

### Turn records and their copy in the database

Turn records are appended to `state/sessions/_turn_records/` and read from
`session_turn_records` in the companion's schema. The agent keeps the two
together by itself: the first start with these tables, and a start on a database
restored from an older backup, read what the tables lack in a helper process and
log `read turn records into the database` per channel. Chat goes on meanwhile; a
question about a channel waits until that channel is read. A line that cannot be
read is logged once as `turn_record_line_quarantined` with its place and stays in
the file. Files that a maintenance script rewrites are read again. A release from
before these tables runs on the same files and database; what it appends is read
when the newer one starts again.

## Recovery: stuck background work

The agent's durable post-turn lane (`companion_<id>.agent_background_work_jobs`:
memory extraction, intention hooks, emotion appraisal, auto-compaction) claims
work under a lease and re-claims stale rows at every startup. Two guards keep a
bad row from taking the foreground turn pipeline down with it:

- every TurnRecord eligibility fence wait is bounded (30 s to obtain a client
  and 30 s to acquire the advisory key; `PostgresTurnRecordEligibilityFence`).
  A job that cannot enter its fence lands in `retry_wait` with
  `handler_failed`, then `failed` after its attempt budget, and each terminal
  failure emits a `background_work_job_failed` health event;
- a claim whose lease expires three times without ever crossing an effect
  boundary (`lease_expiry_count`) is failed with `lease_expired` by the expiry
  sweep instead of being re-leased at the next restart, again with a health
  event. The fence also runs on its own bounded pool lane
  (`<process>-persistence-turn-record-eligibility-fence` in
  `pg_stat_activity.application_name`), so long-held fence clients can no
  longer exhaust the shared per-companion pool that `beginForeground` and every
  store draw from.
  That lane holds 8 clients and every fenced background session holds one,
  so the agent refuses to start when `scheduler.json`
  `backgroundWork.supervisor.maxConcurrentSessions` is 8 or more; foreground
  appends and handoff recovery always need a free lane client.

Two more holders have a lane of their own for the same reason, with 2 clients
each: a companion-to-companion turn keeps its fatigue lease while the model
answers (`<process>-persistence-icp-fatigue-lease`), and a companion keeps the
row locks of a handoff the gateway is deciding
(`<process>-persistence-icp-policy-hold`). The gateway keeps the claim of a model
budget alert while it is sent (`gateway-persistence-operator-alert`, also 2). With
all lanes one companion agent can open 25 connections and the gateway 20. Three
companions and the gateway come to 95 of the 97 connections that
`max_connections = 100` leaves to ordinary roles; a fourth companion needs a
higher limit.

A `deferred` job with `model_budget_refused` is not stuck: the model budget
refused its call before dispatch. It costs no attempt, asks again every
`backgroundWork.supervisor.retryMaxDelayMs` (five minutes by default) and runs
once the budget admits it. Only a budget that also stays closed through the whole
calendar month after the job's own ends it as `failed` with the same reason. An
agent release from before this reason code cannot start while a job row carries it
(its schema check rejects the row), so before rolling back past it, give those rows
a code that release knows:

```sql
UPDATE companion_main.agent_background_work_jobs
SET reason_code = 'handler_failed'
WHERE reason_code = 'model_budget_refused';
```

Symptoms of a poisoned lane on an older build: every chat turn on every channel
logs `[IntakeScreening] ... released` and then nothing (no `[ModelFallback]`
line, no model call), `/health` still answers, a restart re-claims the same
jobs and stalls again, and `pg_locks` shows idle `agent-persistence` sessions
holding advisory locks whose key is
`hashtextextended('["turn-record-source-eligibility-v2","<schema>","<turnId>"]', 0)`.

Inspect and retire with the maintenance CLI (it connects with the companion's
own `POSTGRES_DATABASE_URL` and tenant schema/role, prints content-free rows
including `lease_expiry_count`, and is a dry run unless `--apply`):

```bash
npm run background-work:jobs -- list --state retry_wait --channel-prefix hub-device:
npm run background-work:jobs -- retire --channel-prefix hub-device:          # dry run
npm run background-work:jobs -- retire --channel-prefix hub-device: --apply  # or --job <id> ...
```

`retire` marks the selected non-terminal jobs `stale_discarded` (keeping the
reason code they got stuck on), skips any `running` job whose lease is still live (stop the
agent first), and writes the retired rows to an audit file under
`<data-dir>/repair-backups/background-work-retirement-<timestamp>/`. The SQL
below remains the fallback.

Inspect before acting (read-only):

```sql
SELECT job_id, kind, state, reason_code, attempt_count, lease_expiry_count,
       lease_owner, source_channel_id, source_turn_id
FROM companion_main.agent_background_work_jobs
WHERE state NOT IN ('succeeded', 'failed', 'stale_discarded')
ORDER BY created_at_ms;
```

To retire the rows of one source (here everything a Hub-device channel
enqueued) so the supervisor stops re-claiming them, stop the agent, run the
update, then restart. `stale_discarded` is terminal and is purged by the
ordinary retention sweep; the turn's memories are simply not extracted.

```sql
UPDATE companion_main.agent_background_work_jobs
SET state = 'stale_discarded'
WHERE source_channel_id LIKE 'hub-device:%'
  AND state NOT IN ('succeeded', 'failed', 'stale_discarded');
```

Substitute the companion schema and a narrower `WHERE` (`job_id = ...`,
`source_turn_id = ...`) when only specific rows are stuck. Never edit a row in
`running` state while its `lease_owner` process is alive; stop the agent first.

## Recovery: failing memory pipelines

Episode synthesis (per session) and observed group-memory extraction (per
channel range) record every failure durably with its full cause chain, retry it
on a bounded exponential backoff, and stop after an owner-file attempt cap. A
failing unit never blocks other sessions or channels. Each failure emits a
content-free `memory_pipeline_failed` health event (the repeated-failure
detector opens `background_work_failures_opened` for the pipeline), and the
failure that exhausts the cap emits a standalone `memory_pipeline_quarantined`
incident. The cause text stays in the durable record, never in the health
stream.

Tunables live in `scheduler.json`: `episodeSynthesis.sessionFailure`
(`maxAttempts`, `retryBaseDelayMinutes`) and
`groupMemoryExtraction.failureRetry` (`maxAttempts`, `baseDelayMinutes`,
`sweepIntervalMinutes`). Both blocks are optional; an owner file without them
takes the seeded defaults.

**Episode synthesis.** A quarantined session keeps its checkpoint, so none of
its source is lost; newer activity in the session re-enables it with a fresh
attempt budget. A claim held by a build without failure tracking enters the
bounded path on its next failure. To inspect and release without new
activity (it connects with the companion's own `POSTGRES_DATABASE_URL` and
tenant schema/role, and `release` is a dry run unless `--apply`):

```bash
npm run memory:workset-quarantine -- list
npm run memory:workset-quarantine -- release --session <logical-session-id>          # dry run
npm run memory:workset-quarantine -- release --session <logical-session-id> --apply
```

`list` prints each quarantined session's attempt count, failed stage and
recorded cause. Fix that cause first, or the released session quarantines again
after another full budget.

**Group-memory extraction.** The agent process sweeps failed ranges every
`sweepIntervalMinutes` and retries each one once its backoff has elapsed,
without needing new traffic in the room; live traffic honours the same
backoff. A failed watermark written by a build without timed retry is due on
the first sweep with a fresh budget. The record in
`<data-dir>/group-memory-watermarks.json` shows `consecutiveFailureCount`,
`nextFailureRetryAt`, `failureRetryExhaustedAt` and `lastFailure.error` (the
cause chain). After the cap, fix the cause and replay the range with the
Garden group-memory backfill (`POST /api/admin/group-memory/<channel>/backfill`,
`mode: "dry_run"` first); a processed span clears the retry state. A live run
answers with its report when it ends. The Garden waits 20 minutes for it; a proxy
in front of the Garden can have a shorter limit of its own. After a timeout the
run goes on in the agent: follow it in the same record.

## Diagnosis order

When `*:doctor` fails, inspect in this order:

1. the lifecycle's status output and component/workload logs;
2. persistent-root separation, volume attachment, ownership, and free space;
3. required owner files and settings-contract versions;
4. PostgreSQL/pgvector readiness and migration-role access;
5. gateway-to-agent transport and role-bound authentication;
6. model-prefetch completion and provider authentication/quota/model access;
7. Garden native ingress or existing-context loopback forwarding for Helm.

Do not weaken policy or add a second configuration path to make a failed health
check green. Repair the owning file, credential, volume, or workload and rerun
the same lifecycle command.

## When a start waits for a table

Every start runs the schema migrations again, and some of them need a table to
themselves for a moment. If another transaction keeps that table, for example the
dump of a backup, the start waits 1.5 seconds and then lets go, so that nobody
queues behind it. It logs `Another transaction keeps a table of this schema change;
trying again` and starts over after a pause of at most four seconds. After 14 tries,
a little more than a minute, it gives up with an error. If that happens to a store
the process needs, the start ends. An optional one, such as the wiki's semantic
search, stays off until the next restart, and `/health` lists it as degraded.

A dump ends by itself. To find anything else that keeps a table:

```sql
SELECT pid, application_name, state, xact_start
FROM pg_stat_activity
WHERE xact_start < now() - interval '10 seconds'
ORDER BY xact_start;
```

## What a log line keeps

A text value can name a person or quote a prompt, a reply, or a file, so
`src/shared/diagnostics/redaction.ts` decides by key which ones a log line shows.
A key it does not list reads `[REDACTED_CONTENT]`. The listed ones read:

- Codes and ids our own source writes, and model names: as they are, if the value
  is one word in the expected shape. The oldest keys, such as `status`, `phase`,
  `source`, `runId`, and `taskId`, also accept a short phrase.
- Ids that can spell out a person, a room, or a typed name: the start of their
  SHA-256, for example `sha256:57eaafbdf83134a9`. The same id reads the same on
  every line, and the Satellite Hub logs that digest under `<key>Tag`. A bare
  UUID stays as it is.
- Errors: their kind and `[REDACTED_ERROR_DETAIL]`, for example
  `TypeError ECONNREFUSED [REDACTED_ERROR_DETAIL]`, or
  `sqlstate_23505 [REDACTED_ERROR_DETAIL]` from PostgreSQL. The full text stays
  where only the operator can read it: the failure record of the job, session, or
  action that the line's ids point to.

To find the lines about an id, hash it:
`printf %s '<id>' | sha256sum | cut -c1-16`. To find the record behind a line,
compare its digest with
`left(encode(sha256(convert_to(<column>, 'UTF8')), 'hex'), 16)` in PostgreSQL.
Keep logs private all the same: whoever can guess an id, such as a phone number
or a name, can confirm the guess.

To log a new field, add its key there. Do not put the value into the message: a
message is checked only for credentials and a few known phrases. Some older
messages still name a companion, a channel, a task, a prompt layer, a template,
or a URL, or quote an error (psfn-framework-zbbxj.5).

A process that stops at startup logs `Fatal error` and no reason. The owner-file
check prints the refused setting: `npm run preflight:startup-owner-files` in a
checkout, `node dist/preflight-startup-owner-files.js` in the deployed image
with the same environment and volumes.

## Public/private deployment boundary

The generic public deployment authorities are `scripts/compose-lifecycle.ts`
with `docker/compose.yml`, `scripts/local-lifecycle.ts` with the runtime
entrypoints, and `scripts/helm-lifecycle.ts` with `deploy/helm/psfn`. There are
no parallel Kustomize, proxy, or deployment trees. Private operators may wrap
these public lifecycles, but their values, overlays, service names, addresses,
cluster definitions, credentials, and run evidence stay outside the application
repository; the public source never identifies or infers a live deployment.
