# PSFN Helm chart

This is the generic public Kubernetes deployment for PSFN. Its supported
single-companion path runs PostgreSQL, gateway, isolated agent, Garden, pinned
model prefetch, an internal operator-alert sink, and cert-manager-backed mTLS.
Persistent owner files, continuity state, workspace, backups, models, and
PostgreSQL each use retained storage.

Use the repository lifecycle instead of assembling a long Helm command. It
creates the owner ConfigMap and runtime Secrets safely, bootstraps PostgreSQL
tenancy, pins/builds the application image, waits for all workloads, and creates
loopback-only Garden/API connections.

## Prerequisites

- Node.js 24.24.0 or newer in the Node 24 LTS line and `npm ci`
- `kubectl` and Helm
- an existing Kubernetes cluster with a default StorageClass
- Docker and k3d only when building directly into a local k3d cluster
- outbound HTTPS for the pinned image/model/cert-manager artifacts and provider

Generate owner files first:

```bash
npm run onboard
```

Choose **Kubernetes / Helm**. Export the provider credential under the exact
environment-variable name shown by onboarding and referenced by the generated
`providers.json`.

## Registry-backed cluster

Use an immutable application tag or digest:

```bash
export PSFN_KUBE_CONTEXT=my-cluster-context
export PSFN_IMAGE=registry.example/psfn:0.1.0
export PROVIDER_API_KEY='<provider credential>'

npm run helm:up
npm run helm:verify
```

`PROVIDER_API_KEY` is illustrative; use your generated provider variable name.
The lifecycle rejects floating `latest`/branch-style tags.

## Local k3d cluster

The lifecycle can build this checkout, tag it with the exact Git revision, and
import it into an existing k3d cluster:

```bash
export PSFN_KUBE_CONTEXT=k3d-psfn-local
export PSFN_K3D_CLUSTER=psfn-local
export PROVIDER_API_KEY='<provider credential>'

npm run helm:up
npm run helm:verify
```

The k3d name must correspond to `PSFN_KUBE_CONTEXT`. The lifecycle does not
create, delete, or select clusters.

## Operation

```bash
npm run helm:status       # Helm status, pods, PVCs, local connection
npm run helm:doctor       # complete readiness and authenticated Garden
npm run helm:verify       # real provider turn, persistence, restart proof
npm run helm:restart      # restart application workloads and recheck
npm run helm:update       # atomic upgrade of current checkout/image
npm run helm:logs         # follow all release containers
npm run helm:connect      # recreate loopback Garden/API forwards
npm run helm:disconnect   # stop only local forwards
npm run helm:token        # explicitly print the Garden login token
npm run helm:down         # scale to zero and retain persistent state
```

Standalone Garden requires an explicit HTTPS proxy: set `ADMIN_PUBLIC_ORIGIN`
and `ADMIN_TRUSTED_PROXY_ADDRESSES` (or the corresponding `gardenBrowser` chart
values). Native ingress also needs `ADMIN_TLS_SECRET_NAME`, an existing TLS
Secret for the exact Garden host. Doctors use bearer authentication through the
configured public origin. See [Garden browser sessions](../../../docs/security/garden-browser-sessions.md).
Keep `workloads.garden.replicaCount=1`: standalone browser challenges, sessions,
and revocation are process-local, so the chart rejects other counts. Multiple
standalone replicas or a horizontal autoscaler require a shared session authority
that this chart does not provide.

The local Garden forwarding port defaults to `127.0.0.1:10053`; the API defaults to
`http://127.0.0.1:10054/v1`. Override the local ports with
`PSFN_GARDEN_PORT` and `PSFN_API_PORT`. Override the default `psfn`
namespace/release with `PSFN_HELM_NAMESPACE` and `PSFN_HELM_RELEASE`.

## Persistence and updates

The chart annotates application PVCs and the PostgreSQL StatefulSet claim for
retention. The lifecycle also retains generated application/database Secrets.
`helm:down` is the ordinary stop operation: it scales workloads to zero without
uninstalling the release. `helm:up` resumes it with the same owners, workspace,
memories, sessions, models, and database.

Upgrades are atomic. A failed readiness check rolls the Helm release back while
retained storage remains in place. Owner files from onboarding are copied only
when absent, so an upgrade does not overwrite changes made through Garden.

## Advanced chart use

Direct `helm install` is an advanced integration boundary. The default values
contain empty secret inputs and fail rendering or installation until credentials
are supplied. `secrets.allowMissingRequired=true` is rejected. They also expect
the named owner ConfigMap;
the supported lifecycle creates those objects without leaking credential values
into Helm history. Operators who bypass it must provide an existing Secret and
owner ConfigMap, pin the application image, preserve all volume-retention rules,
and independently satisfy the tenancy and mTLS contracts.

The chart and runtime share `files/credential-policy.json`: credentials require
32–512 printable ASCII characters, at least 12 distinct characters, and no
published placeholders or repeated patterns. Generate each role independently
with 32 cryptographically random bytes (the lifecycle uses 64 hexadecimal
characters). API, administrator, HMAC, backup, worker, satellite, database and
cache credentials must not be reused across roles. Inline third-party credentials
also receive the strength and separation checks. An offline render can validate
an existing Secret reference, but cannot inspect its contents; runtime startup
and lifecycle validation still apply to credentials read from it.

Every `secrets.keys` entry must select a distinct Secret data key, including
optional provider/channel credentials, testing-harness authentication, Home
Assistant, Hub credentials, and `satelliteApiKeys` (the combined Hub and extra
satellite key list). This also applies to existing Secrets: custom key names
are supported, but one data key cannot supply multiple credential roles.
The same separation applies across application, PostgreSQL, Redis, bootstrap,
Fleet, Voxta, custom `extraEnv` Secret references, and subordinate references
when their Secret name and key coincide. TLS private-key tuples are reserved
for their certificate identities. This inventory is evaluated after existing
Secret names, key overrides, and per-companion database URL defaults resolve.
PostgreSQL password and URL keys must differ. The runtime database URL may be
shared by its consumers (including the bootstrap companion URL); references
to different Secret names may use identical key spelling.
Voxta's `satelliteHub.voxta.authTokenSecretRef` must select its own credential:
never select an administrator, API, HMAC, backup, database, satellite, provider,
Eidoverse, Fleet, or TLS private-key tuple. Prefer a dedicated external Secret.
A shared existing app Secret may hold the distinct key selected by
`secrets.keys.voxtaAuthToken` (default `VOXTA_AUTH_TOKEN`). For nonproduction
chart-owned Secrets, `secrets.values.voxtaAuthToken` supplies that role and
receives the same strength and value-distinctness checks as other credentials;
set the Voxta reference to the rendered app Secret and that key explicitly.
External Secret contents remain opaque to an offline render: distinct tuples
must also contain independently generated values. Errors name roles and fields,
without including Secret key names or values.

Credential environment names (`provider.envName`, Eidoverse `tokenRef`, and
`fleetAuth.credentialEnv`) must not alias another credential role or a managed
or security-sensitive variable. Distinct custom names remain supported.
`fleetAuth.credentialEnv` takes Secret references. A plain value is readable in
the pod spec and in Helm's release history, so rendering fails on one, except
for `API_CORS_ALLOWLIST` and `NODE_EXTRA_CA_CERTS`, which are not secret.
`extraEnv` cannot replace chart-managed, security-sensitive or custom credential bindings, nor
repeat a name. On upgrade, move any such overrides to their dedicated chart
settings (for example `fleetAuth.testingHarnessGardenVerifierEnabled`) and
give each external credential its own key and environment name.
PostgreSQL URLs must not carry routing or authentication query overrides such
as `?password=`; encoded parameter names are rejected too. Non-authentication
options such as `application_name` and `sslmode` remain supported.
Serialized HMAC rotation keys are checked against other credential roles at
startup. Trimmed version labels must match `[A-Za-z0-9][A-Za-z0-9._-]{0,63}`;
JavaScript prototype-property names are forbidden. Duplicate version labels
fail. Multiple labels may retain the same HMAC key during migration, but no
rotation key may reuse an API, administrator or other role's credential.

Lint and render checks use an explicit non-production fixture containing only
external Secret references:

```bash
helm lint deploy/helm/psfn -f scripts/fixtures/helm-nonproduction-values.yaml
npm run verify:chart-render
```

The render verifier generates fresh temporary credentials for scenarios that
test chart-created Secrets. Never install the fixture into a real deployment.
For upgrades from placeholder or weak credentials, follow the staged rotation
procedure in [operations](../../../docs/operations.md#credential-migration).

The chart contains advanced fleet, ingress, Redis, Satellite Hub, Kubernetes
self-management, and observer-eval values for operator-owned deployments. They
are disabled by default and are not additional public installation modes.

### Satellite Hub Eidoverse visitor path

`satelliteHub.eidoverse` renders the `EIDOVERSE_MCP_*` environment that the Hub
reads (`apps/satellite-hub/src/ts/hub/eidoverse-mcp.ts`). It is disabled by
default, and the disabled render contains no Eidoverse key at all.

Enabling it requires `satelliteHub.enabled=true`, a `worldName`, an `agentName`,
and the keys its `transport` needs; partial configuration fails rendering rather
than shipping a pod that cannot start. The identity token is never a chart value
on the container: `tokenRef` names the environment entry the Hub dereferences,
and that entry is populated from the application Secret key
`secrets.keys.eidoverseJoinToken` (the two must match), mirroring the Home
Assistant control-token pattern.

`transport` selects how the Hub reaches the world, and each transport renders
only its own keys:

- `poll` (default, Phase 1) needs a `command` that resolves inside the Hub image
  and a credential-free `ws://`/`wss://` `worldUrl`. The Hub spawns that stdio
  MCP server and polls `pending_pings` on `pendingPingsPollIntervalMs`.
- `mcpl` (Phase 2) needs `mcpl.doorUrl`, a credential-free `ws://`/`wss://` URL
  including the door's path and carrying no query string of its own — the
  identity token is attached at dial time. Knocks then arrive as pushed
  `channels/incoming` traffic and no poll timer exists. `mcpl.featureSets` is
  the grant the Hub issues; advertisement is not authorization, so nothing the
  door declares about itself widens it. `mcpl.catchupWake` decides whether
  mentions the door replays after a reconnect may start turns, and defaults to
  `false`. `mcpl.wakeQueueLimit` bounds the wake-dispatch queue the pushed
  traffic feeds: turns are serialized and the push transport has none of the
  poll timer's natural backpressure, so past that many waiting batches an
  arriving batch is dropped and counted, with a log line carrying counts only.

Two operational consequences:

- **The stdio MCP server binary is not bundled.** Under `transport: poll`,
  `command` must already exist in the Hub image or the pod cannot connect.
- **Connectivity becomes a startup requirement.** The Hub rethrows
  `EidoverseMcpUnavailableError`, so the pod crash-loops until the configured
  door (or command and world) is reachable. With `networkPolicy.enabled=true`, a
  LAN or non-443 world also needs
  `satelliteHub.eidoverse.egressCIDRs`/`egressPort`;
  `networkPolicy.satelliteHub.allowExternalEgress` only opens public 443.

`satelliteHub.eidoverse.body` bounds the Hub-owned locomotion runner
(`EIDOVERSE_BODY_*`). It always renders with the visitor path because the
allowlist itself is the gate: `walk_to`/`face`/`stop` only, refused entirely
unless the Hub's claim profile grants `avatar_action`. Keep `walkTimeoutMs`
above the door's own ~90s walk budget.

`satelliteHub.eidoverse.snapshot` renders the optional first-person vision
environment (`EIDOVERSE_SNAPSHOT_*`) and is disabled by default; the disabled
render contains no snapshot key. It needs a live spectator renderer attached to
the world, which is a separate moving part from the world sequencer, so an
enabled snapshot path still degrades to text `look()` notes rather than failing a
turn. Leave `baseUrl` empty to let the Hub derive the origin from `worldUrl`;
set it only for a separate credential-free `http://`/`https://` origin.

`satelliteHub.eidoverse.placeMap` renders the optional Hub-owned world/region to
`places.json` mapping into a ConfigMap mounted read-only at `mountPath`
(`EIDOVERSE_PLACE_MAP_PATH`). The mapping is read-only and never creates or
changes entries in `places.json`.

### Hub device authority without fleet auth

Fleet auth (SSO) is optional. Everything an enrolled Hub device unlocks
(device-bound turns, `world.body`, `world.travel`, presence follow) needs only a
key and two owner-file blocks, and the chart carries both seams
(psfn-framework-n66dn.2, psfn-framework-x4499):

- `satelliteHub.deviceRegistry` mounts the hub-side device registry
  (`HUB_DEVICE_REGISTRY_PATH`) on its own; `satelliteHub.homeAssistant` still
  implies it for compatibility. Each device names the `satelliteId`/`endpointId`
  whose `hubDeviceEnrollment` in `satellites.json` it matches.
- `satelliteHub.deviceAssertion` renders the complete signing authority
  (`HUB_DEVICE_ASSERTION_ISSUER/KID/AUDIENCE/TTL_SECONDS/PRIVATE_KEY_PATH`). The
  Ed25519 private key comes from a Secret you create
  (`kubectl create secret generic psfn-hub-device-key --from-file=hub-device-private.pem=...`)
  and is staged by an init container into a memory-backed `emptyDir` at mode
  0400 under `mountPath`: the hub refuses group/world-readable keys and a Secret
  volume under `podSecurityContext.fsGroup` always carries group bits.
- `hubDeviceAssertions` (top level) renders the gateway's verifier ring — the
  same `hubDeviceAssertions` block that may live in `satellites.json` — into a
  ConfigMap mounted at `PSFN_HUB_DEVICE_ASSERTIONS_PATH`, public keys only.
- `satelliteHub.control` renders the hub's private control channel: the
  listener on the hub (`HUB_CONTROL_BIND_HOST/PORT/TOKEN`), the gateway's
  Satellite Hub transport (`SATELLITE_HUB_CONTROL_BASE_URL/TOKEN`, pointing at
  the hub Service's `hub-control` port), and the gateway->hub NetworkPolicy
  pair. The companion's own `world` tool moves, travels, perceives and acts in
  an Eidoverse world over this channel, so `satelliteHub.eidoverse.enabled`
  (and `homeAssistant.enabled`) imply it; the bearer is
  `secrets.values.satelliteHubControlToken` and a missing bearer fails the
  render (psfn-framework-r70pb).

## Extra environment and imperative drift

`workloads.gateway.extraEnv`, `workloads.agent.extraEnv`,
`workloads.garden.extraEnv` and `satelliteHub.extraEnv` append plain
Kubernetes `EnvVar` entries (`name` plus exactly one of `value` / `valueFrom`)
after the chart-managed environment of that container. Chart-managed names
are rejected at render time, so the seam can add deployment flags such as
`PSFN_TESTING_HARNESS_GARDEN_VERIFIER=true` without ever shadowing wiring the
chart owns, and the value survives every `helm upgrade` instead of living in a
`kubectl set env` that the next upgrade drops (psfn-framework-v4mxw).

The chart is applied server-side, so any field an imperative `kubectl set
image`, `kubectl set env`, `kubectl patch` or `kubectl edit` touched becomes
owned by that kubectl field manager and the next `helm upgrade` fails with an
apply conflict. Before upgrading a release that was rolled by hand, release
that ownership (values are untouched, only the ownership record is dropped):

```bash
scripts/ops/release-kubectl-field-ownership.sh --context <ctx> --namespace <ns> [--release psfn] [--dry-run]
```

It covers the Deployments, StatefulSets, Services, NetworkPolicies,
ConfigMaps and Secrets carrying the release label (psfn-framework-c73nz).
  When `fleet-auth.json` also carries a ring the gateway keeps that one and
  logs that the mounted file is shadowed.

The registry and the signing authority are all-or-nothing on the hub, so a
registry without `deviceAssertion` (or the reverse) fails the render instead of
shipping the boot crash it used to. Generate the keypair with
`tsx scripts/ops/generate-hub-device-key.ts --out hub-device-private.pem`; the
printed entry goes into `hubDeviceAssertions.keys` and its `kid` into
`satelliteHub.deviceAssertion.kid`. The full recipe lives in
`docs/operator/fleet-auth.md` ("Hub device authority without fleet auth").

`npm run verify:chart-render` renders both states with `helm template` and asserts
the exact environment, the secret-backed token, the place-map ConfigMap and
mount, the Hub device seams on and off, and every fail-closed rejection. It
requires the `helm` binary.

Live values files, kubeconfigs, cluster names, infrastructure addresses, and
credentials do not belong in this repository.
