# `@cgic/psfn-core`

Standalone companion core runtime, typed host-injection ports, lifecycle contracts, Light Garden operator services, and canonical policy seeds built from `CGIC-AI/psfn-framework`.

## Entrypoints

- **`@cgic/psfn-core`** — `startCompanionRuntime`, `loadInnerLifeConfig`, policy defaults, session integrity helpers, embedding contracts, `HostedAutomataExecutor`, and `COMPANION_SEED_DIR`.
- **`@cgic/psfn-core/ports`** — Typed port interfaces for injecting optional host subsystems (LLM provider, stream transport, embeddings, notifications, outbound messaging, CogSec intake screening & sink gates, wiki & personal projects, channel prompts, skills prompt index, session tail cache, memory deletion approval, and hosted automata execution).
- **`@cgic/psfn-core/lifecycle`** — Stream transport, turn records, explicit tool contracts, request context, memory deletion approval contracts, and hosted automata execution APIs.
- **`@cgic/psfn-core/operator`** — Light Garden route builders, request authorization/context utilities, admin data services, companion stores, and owner-file config loaders/savers.
- **`@cgic/psfn-core/seeds`** — `COMPANION_SEED_DIR` and `COMPANION_SEED_FILES` pointing at the bundled canonical `config/*.seed.json` policy files.

## Typed decisions

A host can validate the owner's `settings.json` decision policy with
`normalizeDecisionBackendSettings` and set it on `config.decisionBackend`.
To enable eligible Jev sites, pass `remoteDecisionBackend` to
`startCompanionRuntime`. The package exports `createCompanionJevDecisionBackend`
for OpenRouter's Decisions endpoint. It takes the substrate config, companion
ID, host-resolved API key and base URL, and the host's model usage recorder.
A daily Jev spend ceiling requires a durable `budgetQuery`. Private decisions
(those marked companion-private, and all in a reflection or a free-time session)
do not go to Jev, except the companion's own memory searches where the owner sets
`privateMemorySearch` to `configured`. Where Jev may not or does not answer, the
background model does, but a memory search goes on without an answer.
The free-time chooser and automata reviewer use the host's ordinary model.

## Model usage

An answer does not wait for its usage row. The runtime gives the row to the
host's recorder when the provider call is over, and goes on. That leaves three
duties to a host with its own ledger:

- The recorder tries a failed write again itself. When it rejects, the row is
  lost, and the runtime only logs that.
- A budget query (`budgetQuery` of `createCompanionJevDecisionBackend`,
  `usageBudgetQuery` in the `llmOptions` of `startCompanionRuntime`) counts a
  row from the moment the recorder was given it, written or not. A query that
  counts written rows only lets calls through a limit that is used up already.
- After `stop()` the host waits for the writes its recorder has begun, and only
  then closes its database or ends the process.

## Dependencies

`@cgic/psfn-core` depends only on the 8 core runtime packages (`@earendil-works/pi-agent-core`, `@earendil-works/pi-ai`, `@huggingface/transformers`, `@sinclair/typebox`, `js-tiktoken`, `pg`, `uuid`, `winston`) and Node.js 24 built-ins. It carries zero Discord, Redis, PDF, character-card parser, or gateway-server dependencies.

## License

AGPL-3.0-only
