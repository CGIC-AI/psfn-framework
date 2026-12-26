---
type: concept
title: Runtime Architecture
description: The split runtime shape — privileged gateway, isolated agent (Companion Core), operator Garden plane, and optional cert-manager sidecar — plus startup composition, the gateway↔agent RPC contract, persistence and multi-companion topology, and subsystem ownership.
tags: [runtime, split-runtime, gateway, agent, operator, cert-manager, composition, rpc, companion-core, garden, multi-companion, persistence, cogsec, voice]
verified:
  - by: openwiki/0.4.3
    at: 2026-08-28T13:30:04.287Z
sources:
  - id: openwiki-source-9ae94fa82b40a718e3d046c1
    resource: repo://src/app/agent/admin-surface.ts
  - id: openwiki-source-b567b65b1d23df99ef1b850a
    resource: repo://src/app/agent/main.ts
  - id: openwiki-source-fb0757525b769c25cf3bbdcb
    resource: repo://src/app/agent/startup-guards.ts
  - id: openwiki-source-21ff185c06d95d03a0471b17
    resource: repo://src/app/cert-manager/config.ts
  - id: openwiki-source-6ad60579277f6f47366c3836
    resource: repo://src/app/cert-manager/main.ts
  - id: openwiki-source-23491c22ea41bce2dba9bfb2
    resource: repo://src/app/cert-manager/server.ts
  - id: openwiki-source-be77f550901e31642bfce318
    resource: repo://src/app/cert-manager/service.ts
  - id: openwiki-source-8f888319d1e5e3310de9c4e0
    resource: repo://src/app/gateway/main.ts
  - id: openwiki-source-9d14543ef75a97f03641ca5c
    resource: repo://src/app/operator/main.ts
  - id: openwiki-source-d345d4ad780aa8ec14d9e008
    resource: repo://src/app/startup/composition/composition.ts
  - id: openwiki-source-5a0749353bca8b5ba1b5c22f
    resource: repo://src/app/startup/composition/parity.ts
  - id: openwiki-source-379b9c740d1a6ae74d46f8dc
    resource: repo://src/app/startup/index.ts
  - id: openwiki-source-ad01a431b8fa0756c17e9d1b
    resource: repo://src/app/startup/support/startup-preflight.ts
  - id: openwiki-source-cef1a344a092eed01fc42339
    resource: repo://src/boundary/gateway/client.ts
  - id: openwiki-source-04a67cd4036455ad946518e1
    resource: repo://src/boundary/gateway/companion-auth.ts
  - id: openwiki-source-6592989a95b67daf4d630d55
    resource: repo://src/boundary/gateway/methods/index.ts
  - id: openwiki-source-7d788c405155584a1ac4541a
    resource: repo://src/boundary/gateway/methods/mcp.ts
  - id: openwiki-source-206fc7b67f36db1a9f91b298
    resource: repo://src/boundary/gateway/methods/session-hmac.ts
  - id: openwiki-source-3894e7d5c13b93a726eca7a1
    resource: repo://src/boundary/gateway/multi-companion.ts
  - id: openwiki-source-28a8cc16fdf3e76bf3506d8a
    resource: repo://src/boundary/gateway/policy.ts
  - id: openwiki-source-ef3ff93ef5161f950bf87d9a
    resource: repo://src/boundary/gateway/privileged-core.ts
  - id: openwiki-source-ab0e7d83819ca63e342987f5
    resource: repo://src/boundary/gateway/protocol.ts
  - id: openwiki-source-03bf9a64f12b857c69ec260f
    resource: repo://src/boundary/gateway/runtime-health.ts
  - id: openwiki-source-e1d26b64488f4fe84499b95c
    resource: repo://src/boundary/gateway/server.ts
  - id: openwiki-source-29302d84158f39512ad6789e
    resource: repo://src/boundary/gateway/transport.ts
  - id: openwiki-source-aff33f34c4064340f688f5fd
    resource: repo://src/boundary/gateway/voice-surfaces.ts
  - id: openwiki-source-1a476d65acd63773dd369788
    resource: repo://src/operator/garden/fleet-garden-control-plane.ts
  - id: openwiki-source-f956d26854857abfd34b256d
    resource: repo://src/operator/garden/operator-surface.ts
  - id: openwiki-source-6e521c040b10bd5c283bb0ca
    resource: repo://src/operator/garden/transport-paths.ts
  - id: openwiki-source-c358820e25e9d9fbc9b31c6a
    resource: repo://src/persistence/layout.ts
  - id: openwiki-source-4ef3fef6dd44ba46844c2587
    resource: repo://src/persistence/runtime-factory.ts
  - id: openwiki-source-a3e87fa27b5cd8b6ac49ed24
    resource: repo://src/system/lifecycle/runtime-mode.ts
generated: { by: "openwiki/0.4.3", at: "2026-08-28T13:30:04.287Z" }
---

# Runtime Architecture

This page documents the current runtime shape: which OS processes exist, who
owns which responsibility, how they compose at startup, and how they talk to
each other. The component graph lives in the hand-maintained
[`docs/architecture-diagram.mmd`](../docs/architecture-diagram.mmd); the
end-to-end anatomy of one chat turn (inbound queueing, in-turn continuations,
reply disposition, post-turn lanes) lives in
[`runtime/chat-turn-lifecycle.md`](runtime/chat-turn-lifecycle.md). Current feature status and
active work are in [`development-status.md`](development-status.md).

The architectural authority for Companion Core identity-and-continuity is the
project charter ([`docs/PSFN_PROJECT_CHARTER.md`](../docs/PSFN_PROJECT_CHARTER.md));
this page describes how the runtime realizes it. When prose and code disagree,
the code wins — entrypoints and composition files first.

## Canonical runtime model

The split runtime is the only supported shape. Four process roles exist:

| Process | Entrypoint | Role |
| --- | --- | --- |
| Gateway | `src/app/gateway/main.ts` | Host-side privileged edge: secrets, provider credentials, outbound network, policy, approval queues, audit, gateway-backed tool execution, CogSec screening, OpenAI-compatible API edge |
| Agent | `src/app/agent/main.ts` | Isolated Companion Core process: companion loop, prompt stack, memory/retrieval, scheduler, post-turn work, private admin transport |
| Operator | `src/app/operator/main.ts` | Operator plane: Garden HTTP/UI, admin traffic proxied over the private admin transport |
| Cert-manager | `src/app/cert-manager/main.ts` | Optional sidecar hosting the private CA for the satellite backplane |

Gateway, agent and operator are started through the small `entry.ts` beside
their `main.ts`: it listens for a stop signal and only then loads the process,
so a pod that is replaced in its first seconds ends at once. Such a `main.ts` run
by itself exits with an error that names the `entry.ts`.

The legacy monolith entrypoint `src/app/startup/index.ts` is disabled and
exits fail-closed with an error directing operators to the split entrypoints.

```mermaid
flowchart TD
  subgraph External["External surfaces"]
    CHANNELS_IN["Discord / Telegram / API / voice / companion-ui / Satellite Hub"]
    GARDEN_BROWSER["Garden browser"]
  end

  subgraph Gateway["Gateway process — src/app/gateway/main.ts"]
    GW_RPC["GatewayServer — NDJSON JSON-RPC socket"]
    LLM["LLM + embedding clients — provider secrets stay here"]
    POLICY["Gateway policy — URL/SSRF/fs/shell/git/web/media, capability tiers, approvals"]
    HOST_TOOLS["Privileged host tools — fs, repo, shell, web, vault, beads, media, MCP broker"]
    INTAKE["Intake firewall screening — L1 scanners, ONNX classifier, image screening"]
    CHANNELS["Channel adapters — Discord, Telegram, API, voice, companion-ui, backplane"]
  end

  subgraph Agent["Agent process — src/app/agent/main.ts"]
    AGENT_LOOP["SubstrateAgent — prompt/context/tool loop"]
    SESSION["SessionManager — L0 JSONL context"]
    MEMORY["Memory runtime — Postgres + pgvector, L0.1 episodes"]
    SCHED["Scheduler — heartbeat, reflection, post-turn lanes, rest-window work"]
    IDENTITY["Identity + prompt stack — character card, layers, north star"]
    SINK_GATES["Intake firewall agent side — L1 in-process screening + sink gates"]
    ADMIN_PRIVATE["Private admin surface — garden-admin transport"]
  end

  subgraph Operator["Operator process — src/app/operator/main.ts"]
    GARDEN_HTTP["Garden HTTP/UI — /login, /garden, /api/admin/*"]
    ADMIN_PROXY["Private admin transport proxy"]
  end

  subgraph Storage["Persistence"]
    PG[("PostgreSQL + pgvector — runtime state, fleet auth, model usage")]
    JSONL[("Session JSONL — canonical L0 archive")]
    OWNER[("JSON owner files — settings, prompts, capability, trust, charge")]
    WORKSPACE[("WORKSPACE_PATH — personal files, wiki, generated media")]
  end

  CHANNELS_IN --> CHANNELS
  CHANNELS --> GW_RPC
  HOST_TOOLS --> POLICY
  HOST_TOOLS --> INTAKE
  INTAKE --> GW_RPC
  GW_RPC <--> AGENT_LOOP
  AGENT_LOOP --> LLM
  AGENT_LOOP --> POLICY
  GARDEN_BROWSER --> GARDEN_HTTP
  GARDEN_HTTP --> ADMIN_PROXY
  ADMIN_PROXY <--> ADMIN_PRIVATE
  AGENT_LOOP --> SESSION
  AGENT_LOOP --> MEMORY
  AGENT_LOOP --> SCHED
  AGENT_LOOP --> IDENTITY
  AGENT_LOOP --> SINK_GATES
  MEMORY --> PG
  SCHED --> PG
  SESSION --> JSONL
  IDENTITY --> OWNER
  AGENT_LOOP --> WORKSPACE
```

*Process topology of the split runtime: gateway holds the privileged edge, the agent runs the Companion Core loop in isolation, and the operator proxies Garden admin traffic to the agent's private admin surface.*

### Runtime terminology

A **PSFN installation** may host one or more peer Companion Cores. A
**Companion Core** owns the authoritative identity-and-continuity state of
exactly one companion (charter law, §6.2); the isolated OS process that runs it
is an **agent process**. A peer companion has its own root identity — it is not
a shard, subagent, or satellite. The **Gateway** is the Core's privileged
policy/credential edge. The **Satellite Hub** is an endpoint transport and
relay service; a **satellite** is a device/app endpoint, an **embodiment** is
the form through which a companion is perceived, and **emanation** is that
companion's active situated presence in an embodiment. CogSec is the
cross-boundary cognitive-security system; its intake firewall is only its
pre-hoc half.

## Gateway responsibilities

`src/app/gateway/main.ts` builds the privileged edge. It loads and hydrates the
canonical config, applies TLS settings, resolves the startup preflight bundle
and the runtime-mode contract, provisions fleet auth and backup schedulers, and
then constructs the privileged core via `buildGatewayPrivilegedCore`
(`src/boundary/gateway/privileged-core.ts`). The gateway process:

- owns LLM and embedding clients so provider secrets stay out of the agent;
- resolves gateway policy: filesystem scope, URL policy, SSRF checks, approval-gated actions, and per-companion capability tiers;
- runs the CogSec intake firewall (L1 deterministic scanner pipeline plus the optional in-process ONNX injection classifier) and the `intake.screen_image` RPC;
- hosts the native external MCP client broker, credential custody, TLS transport, and system-trust policy;
- starts Discord, Telegram, and installable channel plugins when enabled, each isolated by `ChannelSurfaceSupervisor` (`src/channels/backplane/channel-isolation.ts`): a surface whose load, init, start, or stop fails is degraded (bounded background retry for retryable network/5xx errors under the env-owned `CHANNEL_SURFACE_START_RETRY_BASE_DELAY_MS` / `_MAX_DELAY_MS` / `_MAX_ATTEMPTS` policy, `src/boundary/gateway/channel-start-retry.ts`; the retired `DISCORD_START_RETRY_*` names are refused at startup) or disabled on its own, reported as `channel_surface_failed` / `channel_surface_disabled` health events, and never stops the gateway or another channel, plus the voice module host (`GatewayVoiceModuleHost` with the Discord reverse-RPC voice module). Gateway-hosted Wyoming is retired: `createGatewayVoiceSurfaces` throws at startup if `WYOMING_ENABLED` is set, and Wyoming/OpenHome endpoints now run through the Satellite Hub — see [`channels/voice.md`](channels/voice.md) and [`apps/satellite-hub.md`](apps/satellite-hub.md);
- hosts operator-facing support surfaces: ntfy notifications, confirmation queue, beads/vault tools, shell execution, git-backed mutations;
- fans operator alerts out to every configured sink (ntfy, Telegram, Discord); an alert that a sink fails to deliver becomes an `operator_alert_delivery_failed` incident on the Garden's `/subsystem-health` timeline. A companion identity or routing violation is alerted this way too, once per hour while the same one repeats; the log and the audit keep every one;
- serves the public OpenAI-compatible API edge and the fleet portal bundle through `startOptionalGatewayApiServer`.

All agent-facing privileged operations are exposed as audited JSON-RPC methods
registered through `registerGatewayMethods` (`src/boundary/gateway/methods/`):
LLM chat/complete/embed, Discord, web fetch/search, shell, fs, git, vault,
beads, image, intake-image, home-assistant, MCP, confirmation, session HMAC,
notify, runtime health, and the connection lifecycle methods
(`gateway.client.identify`, `gateway.client.ready`, `gateway.client.health`).

## Agent responsibilities

`src/app/agent/main.ts` builds the isolated Companion Core runtime:

1. Resolves the startup context, alerts configuration, and lifecycle runtime contract, then runs `enforceNetworkIsolationOnStartup`, a three-way egress proof (`src/app/agent/network-isolation-probe.ts`). It probes several independent IP-literal HTTP/HTTPS targets in parallel: any answer (including an intercepting proxy's block page or TLS handshake) is **reachable** and fatal; all targets network-blocked plus a launcher-declared mechanism in `PSFN_AGENT_EGRESS_ISOLATION` (`kubernetes-network-policy` from the Helm chart when it renders the agent NetworkPolicy, `container-internal-network` from Compose) is **isolated**; anything else (no declaration, DNS or unclassified failures) is **unknown** and fails startup closed. Failed probes alone never prove isolation. The only bypass is the explicit, logged `ALLOW_AGENT_OUTBOUND_NETWORK=true` override.
2. Connects to the gateway with `GatewayClient.connectEndpoint` (bounded retry budget) and self-identifies with `gateway.identifyAsAgent()` before any other traffic.
3. Creates the PostgreSQL-backed agent persistence runtime through `createAgentPersistenceRuntime` (which fails closed unless `persistenceBackend=postgres` and `POSTGRES_DATABASE_URL` are set).
4. Bootstraps the core runtime: `SessionManager`, `SubstrateAgent`, memory store/retriever/extractor, scheduler, gateway-routed API backend, contacts, values, skills, safeguards, core memory, subagents, shard internals, wiki/journal tools, post-turn actions, and the companion presence/availability runtimes.
5. Starts the optional private admin transport (`startOptionalAdminTransportServer`) that the Garden operator surface proxies into, plus the OpenAI-compatible API backend handlers.
6. Starts the scheduler and declares runtime ready only after every inbound notification handler is installed.

The agent talks to the gateway through `GatewayClient`, a typed RPC wrapper that
implements `LLMProviderPort` and `EmbeddingProviderPort`, so it acts as a
drop-in provider inside the isolated process. A gateway disconnect outside the
startup path triggers the disconnect-recovery exit through the supervised
restart path.

Gateway RPC transport frames (`psfn-rpc-v1`) have a fixed **64 MiB
(67,108,864-byte) UTF-8 JSON payload ceiling**, shared by Unix NDJSON and WSS,
inbound and outbound. CR/LF delimiters and WebSocket framing do not count.
The transport checks the byte budget before JSON parsing or dispatch: WSS sets
`maxPayload` with compression disabled on both peers, and NDJSON counts incoming
bytes incrementally, destroying an over-budget connection even before newline.
WSS oversize rejection uses close code 1009. Malformed and oversized transport
diagnostics contain no payload preview. Other connections remain available.

The ceiling allows the existing 25 MiB per-attachment materialization limit
(34,952,536 base64 bytes) plus substantial JSON envelope space. The inline-image
retention test sends 4,096 base64 characters once before replacing them with a
handle; ordinary filesystem read responses use a 200,000-byte budget. These
paths fit comfortably. The transport limit applies to the **whole aggregate
frame**, so multiple individually valid attachments or very large histories may
require smaller calls. The former WSS library default was 100 MiB and NDJSON
had no repository-owned line limit; payloads above 64 MiB are now refused on
both. Outbound serialization measures UTF-8 bytes before any write and returns
false for oversized or unserializable frames without updating delivery stats.
NDJSON write backpressure still counts as acceptance of a complete frame, and
transport heartbeats remain separate from JSON-RPC and its byte statistics.

Each Gateway connection owns at most **16 active plus queued request frames
and 64 MiB of their original UTF-8 bytes**, with four active request handlers.
A separate control lane of **16 retained frames and 64 MiB of their bytes**
admits a response to a currently pending reverse RPC or a known cancellation
method (`llm.cancel`, `mcp.cancel`, `fs.cancel`), even when request capacity is
full, and dispatches one control frame at a time. Its frame count matches the
request bound so a client can cancel every retained request at once. Unsolicited responses use the
ordinary request budget. Reverse RPCs also have a 128-pending-request ceiling.
Transport ping/pong bypasses the JSON-RPC work queue. Active work has a fixed
five-minute deadline; overflow or expiry destroys the connection and discards
queued work before further handlers start.

A server-wide ceiling of **256 retained frames and 128 MiB of charged frame
bytes** covers every queued and active frame before it enters a connection's
queue, including work left behind by disconnected peers. Queued charges are
released immediately on close; active charges are released only when the actual
operation settles, including LLM/MCP operations whose cancellation response
settled earlier. Disconnect and shutdown cancel
supported operations, clear work/health timers, and stop queued dispatch. A
handler that ignores cancellation may complete already-started side effects;
its charge remains quarantined, so reconnecting cannot grow orphan work without
bound. Shutdown closes sockets without waiting indefinitely for such a handler.

Outbound writes accept at most **128 outstanding complete frames and
67,108,878 wire bytes** per connection (64 MiB plus the maximum 14-byte
WebSocket envelope). The byte check includes `net.Socket.writableLength` or
WebSocket `bufferedAmount`, as well as accepted writes awaiting completion.
NDJSON includes its newline; WebSocket conservatively charges 14 bytes per
frame, including ping/pong. The transport reserves the whole frame before
writing. Aggregate overflow returns false without accepting any part of the
rejected frame, destroys the connection, and releases native output buffers;
true reports complete-frame acceptance rather than remote delivery. Successful
write callbacks release charges, and close makes late callbacks harmless.
All flow-control failure diagnostics are content-free.

Gateway connection admission reserves one agent and one session-integrity slot
per configured companion, with two additional pending sockets. The total is
`2 * companionCount + 2`, with a fixed maximum of 64; startup refuses a topology
that cannot fit. Single-companion mode has the same two role slots and two
pending slots. An agent credential cannot claim the session-integrity slot.
Raw sockets count before TLS or HTTP upgrade and must deliver their first valid
JSON-RPC frame (single-companion) or complete identity verification (fleet mode)
within five seconds. Heartbeats and rejected frames do not extend that deadline.
TLS handshakes, HTTP headers and requests also have five-second bounds. Failed
or duplicate identity claims close the new peer, preserving an existing binding.
Timeout, framing failure, transport error, close and shutdown release charges;
malformed JSON-RPC audits retain fixed reasons and no payload or exception text.

A gateway that is told to stop first closes its listener and every connection
that has not identified yet; agents that are in stay connected until the server
itself stops. An agent whose connection is closed before its identify is
answered treats that as a gateway that is not there and connects again after
the same backoff. A refusal that the gateway answers stays fatal.

If the bounded connect retry budget is exhausted before the gateway becomes
ready, the agent exits through the lifecycle restart contract (supervised
restart code) so a fresh process re-attempts the connection rather than dying
with a generic fatal exit.

A person's Discord message stays in the companion's
`companion_protected_message_queue` from the moment the agent takes it until the
reply is delivered or the person is told that it failed. The phases of a row are
listed at `QUEUED_MESSAGE_PHASES` in `src/core/agent/companion-availability.ts`.
If the process stops or loses the gateway, the next agent process answers the
message once, before anything newer in that channel. If a send was refused before
any part of the reply can have been delivered, and the person could not be told,
the same process tries again after `backgroundWork.supervisor.retryBaseDelayMs`.
Until then only newer messages of the same channel wait. Messages that waited for
protected time are answered in the order of their arrival, whatever the channel,
and before anything newer; one that waits for a retry lets other channels pass.

The agent gives up on a message when the reply may already have been delivered, at
once when the channel refuses it for good (for example for a missing permission),
after `backgroundWork.postTurn.maxAttempts` attempts, or when a new process finds
that the first attempt is older than `icpAutonomy.candidate.defaultTtlMs`. Each of
these is logged and audited as `discord.message.interrupted_abandoned`. A finished
reply that is sent by a later process goes out without its attachments: the person
is told, and `discord.message.recorded_attachments_lost` names them.

Agent versions from before these phases answer every row of the queue. Before a
rollback to one, stop the agent and delete the rows whose phase is `reply_begun` or
`abandoned`; otherwise a reply that may have been delivered is sent again.

## Operator responsibilities

`src/app/operator/main.ts` runs the operator plane. It requires `ADMIN_PORT`,
resolves the operator config and lifecycle Kubernetes settings, and builds a
`GardenOperatorSurface` (`src/operator/garden/operator-surface.ts`). Admission
is either **fleet-principal** (when `fleet-auth.json` is configured: exact
companion-bound request capabilities verified before transport selection) or
**standalone** (`ADMIN_TOKEN`, or the explicit loopback-only
`ADMIN_ALLOW_INSECURE=true` bypass). The surface proxies admin traffic to agent
private admin transports over the authenticated private admin transport —
`garden-admin.sock` by default, or a network endpoint with mTLS where the peer
SPIFFE identity must be pinned to `/psfn/agent/<companionId>`.

## Cert-manager sidecar

`src/app/cert-manager/main.ts` is an optional standalone process: it shares
nothing with the gateway/agent runtimes except `src/shared/` utilities, the
logger, and the persistence path discipline. `npm run cert-manager -- init`
generates the root CA and default config; `npm run cert-manager` serves a
token-authenticated loopback issuance API plus a background renewal loop
(`CERT_MANAGER_TOKEN` is required — at least 32 characters, and there is no
insecure mode). The CA key never leaves the state directory (mode 0600) and is
never served; issued private keys are returned exactly once. The listener binds
loopback by default and requires an explicit `listen.allowNonLoopback` opt-in
otherwise. The full walkthrough is in
[`operator/certificates.md`](operator/certificates.md).

## Gateway↔agent RPC

The contract between the gateway (host) and agent (container) is JSON-RPC 2.0
defined in `src/boundary/gateway/protocol.ts`, framed as NDJSON lines over the
transport in `src/boundary/gateway/transport.ts`.

- **Unix socket (default)** — `NdjsonConnection` wraps a `net.Socket` with
  newline-delimited JSON frames plus transport-level heartbeat ping/pong
  frames. The socket is `chmod`-ed to `0770`, so access is delegated to the OS
  owner/group; processes with socket filesystem access are trusted to reach the
  connection protocol, and deployments must not grant that owner/group to
  unrelated workloads.
- **WSS (remote-host alternative)** — requires mutual TLS plus the configured
  peer SPIFFE identity (`GATEWAY_RPC_TLS_*` env), the `psfn-rpc-v1` subprotocol
  at the `/rpc` path, and rejects peers whose certificate does not match the
  expected SPIFFE URI. Plain `ws://` is not allowed.
- **Endpoints** — resolved from `GATEWAY_RPC_ENDPOINT` (`unix:///path.sock` or
  `wss://host:port/path`) or the legacy `GATEWAY_SOCKET`.

Agent connections must identify once with `gateway.client.identify`: the role
(`agent` or `internal_session_integrity`) plus, in fleet mode, the companion
credential. The gateway binds that connection to exactly one manifest
companion; an unknown companion, a missing or wrong-role credential, a
duplicate live owner, or an attempt to re-identify as a sibling is rejected and
alarmed. All subsequent RPC authorization uses the immutable connection binding
rather than caller-supplied companion parameters.

```mermaid
sequenceDiagram
    participant A as Agent process
    participant RPC as GatewayServer (NDJSON JSON-RPC)
    participant POL as Gateway policy
    participant EXT as External world (LLM, web, fs, MCP)

    A->>RPC: gateway.client.identify (role, companionId, authToken)
    RPC->>RPC: verify companion credential, bind connection, reject duplicates
    RPC-->>A: identified (immutable binding)
    A->>RPC: llm.chat / web.fetch / fs.read / mcp.execute (correlation params)
    RPC->>POL: evaluate policy, capability tier, approvals
    alt allowed directly
        POL-->>EXT: perform privileged operation (secrets stay gateway-side)
        EXT-->>RPC: result
        RPC-->>A: result (CogSec-screened)
    else escalation required
        POL-->>RPC: AUTONOMOUS_TIER_REQUIRED / REQUIRES_HUMAN_APPROVAL
        RPC-->>A: NEEDS_APPROVAL (durable Garden queue entry)
    end
```

*One agent RPC round trip: connection identity is bound once, every subsequent method is policy-checked gateway-side, and privileged work never executes inside the agent.*

### Fail-closed frame authorization

Every inbound method passes `enforceCompanionFrameIdentity`:

- unidentified connections may call only `gateway.client.identify`;
- `internal_session_integrity` connections may call only the HMAC sign/verify methods;
- normal agents may not call those internal signing methods;
- in fleet mode, a frame claiming a `companionId` different from the connection's
  bound id is treated as identity spoofing → audit alarm + disconnect;
- a malformed identity claim on any frame is rejected and disconnects the connection.

### Escalation classes

Gateway policy (`src/boundary/gateway/policy.ts`) distinguishes two escalation
decisions:

- `AUTONOMOUS_TIER_REQUIRED` may execute directly only for the authenticated
  companion's autonomous tier; lower tiers enter the durable Garden approval
  queue.
- `REQUIRES_HUMAN_APPROVAL` enters that queue at every tier (for example Home
  Assistant operations outside the explicit autonomous affordance and all
  generic git mutations).

Unknown policy decisions deny. If a queued confirmation cannot reach Discord
or ntfy, the request remains inspectable in Garden and the
`approval_notifications` runtime-health subsystem reports `unavailable` with
the delivery error.

## Composition layer

Shared runtime construction is concentrated in
`src/app/startup/composition/composition.ts` (session runtime, memory store,
identity, substrate agent, fatigue budget, shard/think tooling),
`src/app/startup/composition/parity.ts` (prompt stack, character card, REPL
config, settings/session/fs tools, reflection runtime), and
`src/app/startup/composition/post-turn-actions.ts`. These helpers keep the
split-runtime entrypoints aligned on core wiring: identity loading, session
runtime, memory runtime, prompt/runtime settings surfaces, shard and analysis
workbench tooling, heartbeat/scheduler wiring, and channel adapter manifests.

Composition is fail-closed about persistence: `composeSessionRuntimeAsync` and
`composeMemoryStoreAsync` throw unless `persistenceBackend=postgres` and a
`postgresDatabaseUrl` are configured — there is no SQLite runtime path.

## Runtime mode and lifecycle contract

`src/system/lifecycle/runtime-mode.ts` canonicalizes runtime modes across
entrypoints (`PSFN_RUNTIME_MODE`: `split` | `gateway-agent`, with `yolo`,
`gateway`, and `agent` accepted aliases) and resolves the restart strategy:

- the **split** entrypoint defaults to `reexec` restart with exit code 75;
- the **gateway-agent** entrypoint defaults to `supervisor` restart.

The gateway entrypoint accepts both `gateway-agent` and `split` modes; the
split entrypoint accepts only `split`. Unsupported modes fail closed before
startup.

## Persistence topology

- System-owned mutable config lives under `system-data/`; companion-owned state
  lives under `companion-data/`.
- `WORKSPACE_PATH` is one companion's Personal Workspace, not runtime state.
- Continuous mode may use the legacy shared `data/` root; production mode
  forbids overlapping mutable roots and fails closed on partial split-root
  configuration (`src/persistence/layout.ts` asserts no duplicate roots).
- L0 session history is the canonical archive, append-only JSONL under
  `sessions/`; fast-search copies live behind projection/search ports.
- Runtime memory/session composition requires PostgreSQL-backed ports
  (`MemoryStorePort`, `ContactStorePort`, `SessionArchivePort`, `EpisodicStore`,
  and the rest) — raw adapter code stays behind those ports and is not a
  composition-root seam. SQLite implementations and migration readers are
  removed.

The path contract is defined in `src/persistence/layout.ts` and summarized in
[`specifications.md`](specifications.md).

## Multi-companion topology

Every deployment is a cluster of one or more companions enumerated by the
mandatory system-owned `companions.json` manifest. The default topology is one
gateway, one agent process, one Companion Core, and one companion — a
one-entry manifest. A multi-companion topology (a manifest with more than one
entry) runs N agent processes behind the one gateway, each running a peer
Companion Core. Topology is derived from the manifest entry count; there is no
`PSFN_MULTI_COMPANION` flag, and a one-entry cluster is byte-identical to the
old single-companion behavior.

Tenancy is schema-per-companion (each agent's Postgres `search_path` is pinned
to its provisioned tenant boundary; startup verifies but never repairs tenant
roles, schemas, or extensions) plus one `shared` schema for cross-companion
world data. Same-cluster companion↔companion conversation runs through the
normal turn pipeline as ordinary channels (`companion-room:<placeId>` and
`companion-dm:<a>:<b>`), routed by the gateway companion lane and governed by
the existing fatigue budgets — active only when the manifest has more than one
entry. Operability uses one authenticated Garden frontend for the cluster
overview and authorized companion administration at
`/companions/<companion-uuid>/garden/...`. See
[`operator/multi-companion.md`](operator/multi-companion.md).

## Core subsystems

- **Sessions and context** — `SessionManager` handles the sliding active
  context window, token budgeting, continuity, internal role envelopes, focus
  knowledge, observation masking, and prompt-aware context assembly.
  Auto-compaction is a durable between-turn background job driven by the
  configured session-history budget; it summarizes older context into
  untrusted carry-forward notes and leaves canonical L0 history intact.
  Session integrity can be HMAC-backed through the gateway-provided integrity
  provider. See [`runtime/chat-turn-lifecycle.md`](runtime/chat-turn-lifecycle.md).
- **Memory** — `EpisodicStore` owns the L0.1 `l01_episodes` and
  `l01_episode_arcs` tables; `EpisodicSynthesizer` runs from the gated
  episode-synthesis lane; nightly rest-window sleeptime consolidates episodes.
  `MemoryRetriever` combines L0.1 landmark-chain retrieval, semantic retrieval,
  lexical fallback, trust filtering, emotional continuity, and optional
  reranking; `MemoryExtractor` runs post-turn, crash-recovery, and compaction
  extraction. See [`memory/overview.md`](memory/overview.md).
- **Identity and prompts** — character card loading and prompt composition
  live under `src/core/identity/`; prompt layers, registry entries, north-star
  state, and core memory are persisted in companion-owned files; admin
  surfaces mutate prompt/runtime state through the JSON owner-file contract.
- **Trust, safeguards, capabilities** — trust policy loads from
  `trust-policy.json`; channel privacy vocabulary is
  `private | invite_only | public` plus a `broadcast` flag; eligibility gates
  and capability tiers are enforced before privileged tools run; safeguards
  audit cooling-off, restart protection, and external communication rate
  limits.
- **Cognitive security (intake firewall)** — untrusted inbound content is
  wrapped in a taint-tracked `IntakeEnvelope` and screened before it can reach
  prompt assembly, memory, wiki, persona, trust state, or tool egress.
  Screening composes on both sides of the socket: the gateway builds the full
  L1 deterministic scanner pipeline plus the optional in-process ONNX
  injection classifier; the agent runs an L1-only screening service for
  in-process surfaces and writes quarantine decisions to the same
  companion-data store Garden reviews. Quarantined items resolve only through
  the Garden Cognitive Security queue with a server-side double-confirm
  release. Rollout mode is owned by `intake-policy.json`
  (`shadow`/`boundary`/`strict`; the seed ships `shadow`, in which checks run
  beside the work and nothing waits for them). See
  [`security/cognitive-security.md`](security/cognitive-security.md).
- **External MCP client** — the gateway owns one protocol client per
  (companion, server) session over the official SDK's Streamable HTTP
  transport; credential custody, DNS/IP policy, TLS verification, capability
  checks, per-tool allowlists, and confirmation all remain gateway-side. The
  model sees one stable first-party tool named `mcp` with staged actions
  (`catalog`, `search`, `inspect`, `call`, `release`); remote schemas are
  absent from the fixed provider payload and unloaded on release or idle TTL.
  Each action is authorized with a connection-scoped, single-use opaque permit
  minted only for the exact tool call returned by the model provider.
- **Channels and voice** — first-class adapters (Discord, Telegram, API) load
  through the gateway channel-surface composition; additional text channels
  register as plugins via `ChannelPluginHost`. Voice is a plugin-style surface
  composed gateway-side (`createGatewayVoiceSurfaces`); the gateway-hosted
  Wyoming runtime has moved to the Satellite Hub, so setting `WYOMING_ENABLED`
  now fails startup instead of enabling an endpoint. See
  [`channels/voice.md`](channels/voice.md) and
  [`apps/satellite-hub.md`](apps/satellite-hub.md).
- **Locations, presence, world** — a soft-registry `places.json` models sites,
  places, and affordances; an absent file degrades to no world surface, a
  malformed file fails closed. The last-known situated location is durable
  companion state in the Postgres `internal_state_snapshots` row; turn
  execution awaits each state write so a completed turn cannot outrun its
  latest snapshot.
- **Scheduler and background work** — `Scheduler` handles heartbeat/reflection
  tasks, maintenance, one-shot tasks, backups, and deferred work. Heavy
  passes (sleep consolidation, arc weaving, dream meaning, orientation
  rewrite) run only from the rest-window scheduler task, never from turn
  cadence. Post-turn actions and intention appraisal live outside the main
  response path but stay in the same audited runtime.

## Extension surfaces

The main existing extension points:

- model/provider registries;
- channel adapter factory manifests and the `ChannelPluginHost` plugin surface;
- module registry and loader;
- skills runtime;
- native gateway MCP client broker and protocol-client port;
- gateway-backed git, filesystem, vault, media, shell, web, journal, and beads
  tool surfaces;
- the agent private admin transport, which the Garden operator surface proxies
  into with per-companion capability admission.

## Related pages

- [`runtime/chat-turn-lifecycle.md`](runtime/chat-turn-lifecycle.md) — one turn end to end
- [`specifications.md`](specifications.md) — config, persistence, fail-closed contracts
- [`setup.md`](setup.md) — supported install paths and lifecycle
- [`operator/multi-companion.md`](operator/multi-companion.md) — fleet topology and isolation
- [`apps/garden.md`](apps/garden.md) — operator plane
- [`security/cognitive-security.md`](security/cognitive-security.md) — intake firewall, sink gates, quarantine
- [`memory/overview.md`](memory/overview.md) — memory contract
- [`channels/voice.md`](channels/voice.md) — voice surfaces, connectors, and the retired gateway-hosted Wyoming path
- [`apps/satellite-hub.md`](apps/satellite-hub.md) — the Hub that owns Wyoming/OpenHome endpoints and satellite traffic
- [`development-status.md`](development-status.md) — current feature status
- [`docs/architecture-diagram.mmd`](../docs/architecture-diagram.mmd) — hand-maintained component graph
- [`docs/PSFN_PROJECT_CHARTER.md`](../docs/PSFN_PROJECT_CHARTER.md) — charter law for Companion Core authority
