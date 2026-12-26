---
type: concept
title: Voice
description: The live PSFN voice surfaces — Discord voice via the gateway voice module host, the API voice websocket /v1/voice/ws (voice-wire-v2 frames, barge-in and streaming replies), and Satellite Hub's ESPHome Native API and realtime websocket paths — plus the retired gateway-hosted Wyoming endpoint and the voice-provider runtime that gates the STT/TTS connectors (Deepgram, ElevenLabs, a self-hosted speech server, Echo).
tags: [voice, discord-voice, api-voice-websocket, voice-wire-protocol, stt, tts, deepgram, elevenlabs, speech-server, voice-provider-runtime, gateway-voice-stream, satellite-hub, wyoming-retired, voice-control-intent, barge-in]
verified:
  - by: openwiki/0.4.3
    at: 2026-08-28T13:30:04.287Z
sources:
  - id: openwiki-source-d49a9cd1998895207df46c9d
    resource: repo://apps/satellite-hub/README.md
  - id: openwiki-source-b11281fb0587e62146a21d17
    resource: repo://apps/satellite-hub/src/ts/hub/server.ts
  - id: openwiki-source-c398723b93bb8e9778668a6e
    resource: repo://apps/satellite-hub/src/ts/shared/protocol.ts
  - id: openwiki-source-248e77552ae9a931fd65f9a4
    resource: repo://src/app/e2e/e2e-voice-roundtrip.ts
  - id: openwiki-source-324779d8e5f48d3a47d3eeee
    resource: repo://src/app/gateway/api-surface.ts
  - id: openwiki-source-b03687e5dbd732e479da9997
    resource: repo://src/boundary/gateway/client/reverse-rpc-runtime.ts
  - id: openwiki-source-cb8dc3ed9e8e75c12d640c6a
    resource: repo://src/boundary/gateway/reverse-methods.ts
  - id: openwiki-source-898e043d0c18a1a9ebe10a46
    resource: repo://src/boundary/gateway/voice-stream-request.ts
  - id: openwiki-source-aff33f34c4064340f688f5fd
    resource: repo://src/boundary/gateway/voice-surfaces.ts
  - id: openwiki-source-5731c50f5e8bc48434009857
    resource: repo://src/boundary/gateway/wyoming-routing.ts
  - id: openwiki-source-7f8db6b531308a2b82d1360d
    resource: repo://src/channels/api/voice-websocket-runtime.ts
  - id: openwiki-source-93a2471ead75f318391db498
    resource: repo://src/channels/api/voice-websocket.ts
  - id: openwiki-source-663b163123b774c60d5c8370
    resource: repo://src/channels/backplane/voice-provider-runtime.ts
  - id: openwiki-source-2743c9ed3b610d28e59d6ff3
    resource: repo://src/channels/discord/adapter.ts
  - id: openwiki-source-0cc8448e2c4b7aaeef3375b2
    resource: repo://src/channels/discord/voice.ts
  - id: openwiki-source-7bd07b49dc38d2779137f116
    resource: repo://src/primitives/voice/connectors/stt/index.ts
  - id: openwiki-source-bd2b36e443eb81451d302e89
    resource: repo://src/primitives/voice/connectors/tts/index.ts
  - id: openwiki-source-2f03116d11e09ca30a6649ca
    resource: repo://src/primitives/voice/policy/reliability.ts
  - id: openwiki-source-b735fae0b9a54836e5082862
    resource: repo://src/primitives/voice/policy/security.ts
  - id: openwiki-source-ae4091ccb2efd65ee2299254
    resource: repo://src/primitives/voice/transports/websocket/runtime.ts
  - id: openwiki-source-a64910ea6682bfc544e2072f
    resource: repo://src/primitives/voice/transports/websocket/types.ts
  - id: openwiki-source-721576516afadb07bd2cf104
    resource: repo://src/system/config/load-config.ts
generated: { by: "openwiki/0.4.3", at: "2026-08-28T13:30:04.287Z" }
---

# Voice

Voice is the spoken-turn surface of PSFN. There are exactly four live voice
paths, all of which funnel into the same companion turn pipeline; everything
else named "Wyoming" in the codebase is retired or leftover, not a setup path.

- **Discord voice**, owned by the gateway voice module host: the Discord
  adapter's `DiscordVoiceRuntime` joins the target Partner's channel, transcribes
  captured audio, and the gateway's voice handler forwards each utterance to
  the agent over the reverse voice-stream RPC; the reply is synthesized and
  played back in the channel.
- **API voice websocket `/v1/voice/ws`**: the wire-format voice surface
  (`voice-wire-v2` frames over a websocket) hosted on the API server, with the
  configured STT and TTS providers, transport control intents (stop / interrupt
  / repeat handled locally with zero model calls), and both a final-only and a
  live streaming reply path.
- **The browser app**: a page sends its microphone over its own gateway socket
  (`src/channels/api/companion-ui-audio-socket.ts`) and hears replies there,
  sentence by sentence (`src/boundary/gateway/companion-ui-speech.ts`), with the
  configured STT and TTS providers. See
  [companion-ui.md](./companion-ui.md#speaking-with-her). When its connection is
  renewed or lost, what was being said is sent again on the next one, and complete
  words that waited behind another answer are answered there. An utterance is answered
  once: the gateway tells the page which sound is in messages already, and the page
  leaves that out. A duplicated action is worse than words that must be said again, so
  these limits all lose words and repeat none. Of a sentence or an interruption longer
  than twelve seconds only the end is sent again, so that the page keeps no longer
  recording of a person. The beginning of a sentence is lost where the provider had
  completed the words before it only after it had begun, and the connection ended in
  the middle of it. Nothing that was sent is sent again where the gateway does not know
  the stream: it is older than this rule, it has started since, or the page came back
  more than two minutes after the gateway had seen the connection end; complete words
  that waited there are lost too, unless that gateway still has the old connection
  open and answers them itself. Words that screening refused are not tried again. Words
  whose connection lost its access wait for the next one of the same person, as after a
  renewed session.
- **Satellite Hub**: the endpoint and embodiment runtime under
  `apps/satellite-hub` with two voice transports — an ESPHome Native API
  fallback (Python hub) and a custom realtime websocket hub (TypeScript) — both
  using Deepgram STT and ElevenLabs TTS and both treating PSFN Framework as the
  sole agent backend. See [satellite-hub.md](../apps/satellite-hub.md).

Gateway-hosted Wyoming is **retired**: `createGatewayVoiceSurfaces`
(`src/boundary/gateway/voice-surfaces.ts`) throws when `WYOMING_ENABLED` is
set and tells operators to run Wyoming/OpenHome endpoints through Satellite
Hub. Leftover names — `wyomingShardRouting` (default off), the `wyoming.*`
event family, `api:wyoming:*` channel ids, the Garden `wyoming` telemetry
category — must not be treated as a live path.

## Surface topology

```mermaid
flowchart TD
    subgraph SURFACES["Live voice surfaces"]
        DISCORD["Discord voice - DiscordVoiceRuntime"]
        APIWS["API voice websocket - /v1/voice/ws"]
        BROWSER["Browser app - its gateway socket"]
        HUB["Satellite Hub - ESPHome Native API and realtime websocket"]
    end

    subgraph GATEWAY["Gateway process"]
        VSHOST["GatewayVoiceModuleHost - discord-reverse-rpc-voice module"]
        GWSTREAM["GatewayServer.requestAgentVoiceStream"]
        VPR["voice-provider-runtime - gated STT and TTS connectors"]
        APISRV["ApiServer - ApiVoiceWebSocketAdapter"]
        PAGE["CompanionUiAudioSocketSession and CompanionUiSpeechSession"]
    end

    subgraph AGENT["Agent process"]
        RRPC["reverse-rpc-runtime - voice.transcript handlers"]
        LOOP["SubstrateAgent turn"]
    end

    PROVIDERS["Configured STT and TTS providers"]

    DISCORD --> VSHOST
    VSHOST --> GWSTREAM
    APIWS --> APISRV
    APISRV --> GWSTREAM
    GWSTREAM --> RRPC
    RRPC --> LOOP
    APIWS --> VPR
    BROWSER --> PAGE
    PAGE --> LOOP
    PAGE --> VPR
    VPR --> PROVIDERS
    HUB --> API["PSFN OpenAI-compatible API edge"]
    API --> AGENT
```

*Voice surface topology: Discord voice and the API voice websocket run on the
gateway process and reach the agent through the gateway's reverse voice-stream
RPC; what is said in the browser app is an ordinary message of the page;
Satellite Hub reaches the agent through the PSFN API edge; the voice-provider
runtime owns connector selection and eligibility gating on the gateway side.*

## Voice-provider runtime

`src/channels/backplane/voice-provider-runtime.ts` is the shared backbone that
resolves and constructs the streaming STT/TTS connectors used by Discord voice,
the API voice websocket and the browser app.

- `resolveRuntimeVoiceProviderGate` reads `sttProvider` and `ttsProvider` from
  config (`settings.json`); each may be a registered provider id or `"disabled"`.
  `sttEnabled`/`ttsEnabled` additionally require the provider to be configured
  (`isConfigured`), so the gate reports missing credentials instead of
  constructing broken connectors.
- `createRuntimeVoiceSttConnector` / `createRuntimeVoiceTtsConnector` build the
  provider connector and wrap it with eligibility gating
  (`wrapStreamingSttConnectorWithEligibility` /
  `wrapStreamingTtsConnectorWithEligibility`), so activation and per-stream /
  per-synthesis eligibility resolve against a capability tier. The optional
  `companionId` option (an52.5) resolves per-account voice surfaces — the
  Discord account binding — against that account's own tier instead of the
  gateway root. Creation is **fail-closed**: when a provider was explicitly
  selected but is unconfigured, connector creation throws rather than silently
  returning null.
- Provider registration is extensible via `registerStreamingSttProvider` /
  `registerStreamingTtsProvider`. Every registered provider needs the
  eligibility token `external.web`:

| Provider id | STT | TTS | Settings | Credential |
| --- | --- | --- | --- | --- |
| `deepgram` | yes | no | `deepgramModel`, `deepgramSttEndpoint` | `DEEPGRAM_API_KEY` |
| `elevenlabs` | yes, Scribe realtime | yes | `elevenLabsEndpointBase`, `elevenLabsSttModelId` (STT), `elevenLabsModelId` and `voiceId` or `ELEVENLABS_VOICE_ID` (TTS) | `ELEVENLABS_API_KEY` |
| `speech_server` | yes | yes | `speechServerUrl`, `speechServerSttModel` (STT), `speechServerTtsModel` and `speechServerVoice` (TTS) | `SPEECH_SERVER_API_KEY`, optional |
| `pipecat` | yes | no | `speechServerUrl`, `speechServerSttModel` | `SPEECH_SERVER_API_KEY`, optional |
| `echo` | no | yes | `echoTtsUrl`, `echoTtsVoice`, `echoTtsPreset`, `echoTtsModel` | none |

### What each companion of a gateway chooses

Where one gateway serves several companions, each is spoken with by her own
settings: what her `settings.overlay.json` says, and `settings.json` for the
rest. She may choose the provider, her voice, the models and addresses of
Deepgram and ElevenLabs and the address of Echo, and switch hearing or speech on
or off for herself with `sttProvider` and `ttsProvider`. That counts for her
Discord account, for the browser app and for `/v1/voice/ws`. The keys are shared,
and so are the address and the models of the speech server. An address of
Deepgram or ElevenLabs in her overlay gets the shared key, so nobody should be
able to write to that file who may not have the key.

In a fleet, the voice a companion's own Garden shows under Settings, Channels & Voice
is hers: `voiceId` (ElevenLabs), `echoTtsVoice` or `speechServerVoice`. It goes to
her overlay. An empty field gives it up again, and she has the shared voice of
`settings.json`, or of `ELEVENLABS_VOICE_ID`. Change the shared one in that file;
the Garden of a fleet does not write it. There does not have to be one: a companion
with neither her own voice nor a shared one is then not read aloud.

The gateway reads the overlays when it starts, so restart it after a change. With
a broken overlay a companion cannot be heard, cannot speak and is not on
Discord. She never gets the voice of another companion, nor the shared one. The
gateway logs it as an error, `npm run preflight:startup-owner-files` says what is
wrong with the file, and the others go on. The preflight does not know the
providers: an overlay whose `sttProvider` or `ttsProvider` is none of those above
nor `disabled` passes it, and counts as broken here.

On `/v1/voice/ws` a connection is with the companion of the API channel and uses
her settings. On a satellite nobody knows who will answer before the words are
there. It is heard with `settings.json`, and whoever answers speaks with her own
voice, in the format of the `ttsProvider` of `settings.json`. The turn is an error
where she has speech switched off, and she is not asked. It is an error as well
where her provider cannot make that format: the speech server makes no MP3. A
connection whose settings do not have both hearing and speech is closed with code
1011.

### Your own speech server

`speech_server` is a server you run yourself, with NVIDIA Parakeet for STT and
OmniVoice for TTS behind one address
(`src/primitives/voice/connectors/speech-server.ts`). The gateway uses two
OpenAI-shaped calls:

- `POST {speechServerUrl}/v1/audio/transcriptions`, multipart with `file` (WAV,
  PCM16 mono 16 kHz), `model`, `response_format=json` and an optional
  `language`. The answer is JSON with a `text`, which is empty when nobody
  spoke.
- `POST {speechServerUrl}/v1/audio/speech`, JSON with `model`, `input`, `voice`
  and `response_format: "pcm"`. The answer is `audio/pcm`: headerless PCM16
  mono at 24 kHz. The server makes no MP3, so a caller that asks for one gets
  an error.

To use it, set `speechServerUrl` to the address without `/v1`, give the gateway
`SPEECH_SERVER_API_KEY` if the server asks for a key, choose `speech_server` as
`sttProvider`, `ttsProvider` or both, and restart the gateway. The address may
be http or https and may be private. The Garden refuses one that cannot work, such
as one with `/v1`, a password or a query. With a `/v1` that was saved before, the
gateway starts, but no spoken turn works until it is corrected. Whether the server
answers shows at the first spoken turn. Nothing is sent to it until it is chosen.

The key goes to that address only: a redirect is an error and is never
followed. Answers are limited in size and time. Errors and logs carry the HTTP
status, never audio, words or the key.

On Kubernetes, the chart's network policy lets the gateway reach an outside
address only when it is public and on port 80 or 443. A speech server anywhere
else needs one more NetworkPolicy that allows egress from the gateway pods to
it.

### Pipecat as her ears

`pipecat` is for a speech server that runs [Pipecat](https://github.com/pipecat-ai/pipecat)
in front of its transcription (`stt/pipecat-stream.ts`). It hears better where a
turn ends: Pipecat finds the voice with Silero and then judges by its sound, with
Smart Turn, whether the person has finished or only hesitates. On 80 public recordings
the words were ready 0.32 seconds after a finished sentence, against 0.72 with the
gateway's own rule, and 5 of 40 hesitations were taken for the end, against 39. A
finished sentence was heard as several turns more often, 14 of 40 against 6. The browser
app joins such turns again when they follow each other within 2.5 seconds.

The gateway opens `ws {speechServerUrl}/v1/listen`, with an optional `language` and
the same key as for the other calls, and sends the microphone as binary messages of
PCM16 mono 16 kHz. The server answers with JSON:

- `{"type":"partial","text":"..."}`: what the turn has said so far. An empty text
  takes an earlier one back, because it was noise.
- `{"type":"final","text":"...","startMs":0,"endMs":0}`: the turn is over.
- `{"type":"error"}`: the speech could not be written down, and the stream ends.

The gateway sends `{"type":"end"}` when the microphone goes off. The server then
writes down what it still has and closes with code 1000. Any other close is an
error, and so are 20 seconds without that close.

### Where a turn ends

Every STT connector marks the end of what a person said with `utteranceFinal`.
Deepgram and Pipecat decide that themselves. Where Deepgram ends an utterance with an empty
result, the words before it are answered then. For `elevenlabs` and `speech_server` the gateway
finds the turns (`stt/speech-turn-detector.ts`):

- Speech is sound that stands out from the quietest level of the last seconds,
  so the threshold follows the room. A television close to the microphone
  counts as speech.
- A turn ends after 0.7 seconds of pause. Sounds shorter than 0.16 seconds are
  not speech.
- `speech_server` takes whole recordings, so its words come after the pause. The
  Companion UI, where talking over her stops her, also has the first half second
  of each turn transcribed on its own. Discord does not.
- Sound 20 dB softer than the voice counts as pause, so a television does not
  hold back the answer. If it still goes on when the pause is over, it becomes a
  turn of its own; otherwise it was the voice fading and stays in its turn.

`speech_server` only takes whole recordings (`stt/batch-stt.ts`):

- It gets the turns, each with 0.3 seconds of audio before and after it.
- Speech longer than 30 seconds is sent in pieces, split at a quiet point. The
  pieces come back as one transcript, for up to two minutes without a pause.
- Transcripts arrive in the order the turns were spoken. A request is repeated
  once when the server resets the connection, takes longer than 20 seconds, or
  answers 408, 429 or 5xx. Any other failure, or a second one, ends the stream.

Scribe hears everything while it is spoken (`stt/elevenlabs-stream.ts`):

- The gateway commits in the pause after each turn. Scribe answers every commit
  with one transcript, and that is the end of an utterance.
- Scribe would commit by itself after about 36 seconds, so the gateway also
  commits after 30 seconds of speech without a pause, and after 10 seconds in
  which nobody speaks.
- When the microphone goes off, the gateway waits until every commit has its
  answer. A lost connection, or 8 seconds without an answer, is an error and
  ends the stream.

### Audio formats for replies

Discord and the voice websocket ask ElevenLabs and Echo for MP3. A connector
with `pcmSampleRateHz`, today only `speech_server`, makes nothing but headerless
mono PCM16 at that rate and is asked for `pcm_s16le`. `createWavFromPcm16le`
(`src/primitives/voice/audio.ts`) turns that into a complete WAV file. Discord
plays the PCM directly, but playing MP3 there needs `ffmpeg` on the gateway
host.

Audio is passed on as it arrives, which for `speech_server` is one sentence at a
time. Discord waits up to 30 seconds for the next piece; a longer gap ends the
reply there. When the provider fails after she has begun, she says what had
arrived and stops, and the turn is an error. She does not begin again, but
"repeat" says the whole reply once more.

## What is read aloud

A reply with a tool between its parts is read with all its parts, each of them once.
Discord voice begins when the reply is complete; the live paths have read the first part
by then and go on with the next.

Discord voice, `/v1/voice/ws` and the browser app read a reply through one filter,
`src/primitives/voice/spoken-text.ts`. It leaves out markup, web addresses, code blocks,
emoji, and what she does between single asterisks: `*smiles softly*`, `*tilts her head*`,
a whole line of it, or several words set off by pauses, as in `I am... *barely above a
whisper* ...glad`. Other words between asterisks are stressed ones and are read with
their sentence, as in `do *not* touch it` or `*hugging you* never gets old`. So are the
entries of a list, with a bullet, a number or a check mark, or with a dash on two lines or
more: `- *Take it at night.*` And so is what tells what a thing does: `What does the strip do?
*Turns red.*` Where it is not clear which they are, they are read: an action that is heard
is a blemish, a missing "not" says the opposite. The filter knows the usual English actions, and notes of them such as
`*soft laugh*`. Actions in other languages, and those written in another way, such as
`(smiles)` or `_smiles_`, may be read.

Satellite Hub does not use this filter. Its ESPHome path hands her text to the speech
service as it is. Its realtime websocket leaves out everything between asterisks or
underscores, stressed words as well (`apps/satellite-hub/src/ts/shared/text.ts`).

## Discord voice (gateway module host)

The Discord adapter (`src/channels/discord/adapter.ts`) owns a
`DiscordVoiceRuntime` (`src/channels/discord/voice.ts`) that:

- is enabled only when `voiceEnabled` is true **and** `voiceTargetGuildId`,
  `voiceTargetUserId`, an STT connector, and at least one TTS connector all
  resolve; otherwise it logs why and disables itself;
- joins the target Partner's voice channel via `@discordjs/voice` (following
  `VoiceStateUpdate`, reconciling on client-ready, leaving when the channel
  empties or the target leaves), with DAVE end-to-end encryption
  (`voiceDaveEncryption`) and a decryption-failure tolerance
  (`voiceDecryptionFailureTolerance`);
- captures Opus audio, decodes to PCM, transcribes through the STT connector,
  runs the utterance through the configured message handler, and speaks the
  reply through a TTS connector; per-user stream error counters isolate a
  degraded stream and drive graceful teardown. Transcribing has 20 seconds from
  the last sound, however long somebody speaks; a turn of more than four minutes
  is an error.

In **gateway mode** the handler is installed by the voice module host:
`createGatewayVoiceSurfaces` constructs a `GatewayVoiceModuleHost`, registers
the single `discord-reverse-rpc-voice` module, and that module calls
`discord.setVoiceHandler(...)` so every voice utterance becomes a
`gateway.requestAgentVoiceStream(message)` reverse-RPC turn whose result is
shaped into the Discord reply (content, channelId, optional attachments,
model/durationMs metadata). The module host runs the `register`/`start`/`stop`
lifecycle in order, stopping modules in reverse. In **in-process mode**,
`adapter.setAgent(...)` instead wires utterances to the local agent loop; the
voice handler (`setVoiceHandler`) always takes precedence over the text
handler when both are set.

## Gateway voice stream RPC

`GatewayServer.requestAgentVoiceStream` (`src/boundary/gateway/server.ts`) and
`requestAgentVoiceStream` (`src/boundary/gateway/voice-stream-request.ts`)
carry a voice turn from the gateway to the agent process over the JSON-RPC
socket:

- The gateway mints a `correlationId` and `streamId`, and — unless the message
  already carries one — a transport-agnostic `cancellationId` stamped into
  `message.routing.cancellationId` so every voice turn is addressable by
  `cancelTurn` regardless of transport. A gateway routing envelope
  (`createGatewayRoutingEnvelope`) pins the selected companion.
- The reply text is chunked (default `chunkSize` 120 chars) into a
  `BoundedQueue` (default size 32, overflow policy `error`), then streamed as
  reverse-RPC frames `voice.transcript.begin` → `voice.transcript.chunk` ×N →
  `voice.transcript.end`, each chunk acknowledged; the final result carries
  content, channelId, model, durationMs, optional attachments, and a structured
  `disposition` (`decline`/`no_op`) for intentional silence. A default agent
  timeout of 60s races every reverse RPC.
- **Version skew**: the agent registers the inbound family under both the
  legacy `voice.stream.*` and the new `voice.transcript.*` names on the same
  handlers, and a `Method not found` on the begin frame falls back to the
  single-shot `voice.handleMessage` path, so an older peer keeps working during
  rollout.
- **Barge-in**: a whole-turn `AbortSignal` listener rejects the in-flight
  reverse RPC the instant the turn is aborted and sends
  `voice.stream.cancel`/`voice.transcript.cancel` at most once per turn; the
  agent-side handler aborts its per-stream controller, which reaches
  `SubstrateAgent.cancelTurn(cancellationId)` and the provider-port cancel, so
  upstream model and TTS generation stop rather than only local transport
  state. Transport failure on the cancel itself is swallowed — the local turn
  is torn down regardless and a lost cancel frame must not mask the original
  error.
- Multi-companion routing resolves the companion from satellite routing
  metadata, the channel-type surface, or the ready-agent connection, and shared
  satellites go through the shared-satellite response arbiter lease path. A
  reply-egress canary guard (`inspectReply`) scans the raw reverse-RPC result
  before the gateway picks its fields.

On the agent side (`src/boundary/gateway/client/reverse-rpc-runtime.ts`), each
stream is tracked per `correlationId::streamId` with strict sequence checks, a
bounded chunk queue, and its own `AbortController`; `voice.transcript.end`
drains the queue, joins the content onto the base message, and dispatches it
through the same handler as `voice.handleMessage` (mapping `noReply` metadata
to `disposition: 'decline'`). `voice.transcript.cancel` aborts the controller,
clears the queue, and deletes the stream state.

## API voice websocket `/v1/voice/ws`

### Transport adapter

`ApiVoiceWebSocketAdapter` (`src/channels/api/voice-websocket.ts`) upgrades
websocket connections on the configured path (default `/v1/voice/ws`) from the
API server's HTTP upgrade handler. Authentication accepts, in order: a bearer
token, an `auth.b64.<base64url>` websocket subprotocol, the `psfn_api_token` or
`api_key` cookie, or the `psfn_token` administrator cookie. Missing or invalid
credentials reject the upgrade with 401, recognized but unauthorized credentials
or browser metadata reject it with 403, and an unknown upgrade path gets 404.
API and administrator credentials are unscoped
voice authorities; satellite and testing-harness credentials are recognized
but rejected on this surface with 403. Cookie credentials are browser-only:
they require one exact configured CORS origin and a single Host authority that
matches it. Missing, duplicate, malformed, `null`, wildcard/sibling, cross-site,
or Host-confused browser metadata is rejected before connection admission.
For cookie upgrades, Host is a canonical ASCII authority: lowercase DNS names,
four-component decimal IPv4, or lowercase compressed bracketed IPv6, followed
only by an optional decimal port from 1 through 65535. Default ports must be
omitted; a nondefault port must exactly match the Origin. Encoded characters,
userinfo, whitespace, trailing or empty DNS labels, noncanonical IP aliases,
and path/query/fragment syntax are rejected rather than normalized.
Malformed request targets or Host syntax are rejected earlier with a
content-free 400 at the shared API listener; syntactically valid but untrusted
browser authority remains a 403 credential-policy rejection.
Bearer and subprotocol clients may omit Origin, while a present Origin is held
to the same exact policy. The insecure-local principal is available only under
the explicit local-development setting with a literal loopback listener and
actual loopback peer. The adapter owns connection bookkeeping and close codes
(1012 on server shutdown) and delegates session semantics to a pluggable
`VoiceWebSocketRuntime`.

### Wire protocol

The transport is `voice-wire-v2` (`src/primitives/voice/transports/websocket/types.ts`):

- **Inbound**: `session.start`, `audio.chunk` (PCM s16le 48 kHz mono, with a
  monotonic `seq`), `session.end`, `interrupt` (optional reason), `ping`.
- **Outbound**: `ack` (echoing the inbound frame type), `transcript.partial` /
  `transcript.final` (as STT interim/final results arrive), `playback.chunk`
  (TTS audio, monotonic `seq`), `pong`, and `error` with a code and message.

The `ack` of a `session.start` carries `playback`, the format of the
`playback.chunk` audio that follows: `{ "encoding": "mp3" }`, or `pcm_s16le`
with a `sampleRateHz` for headerless mono PCM16. PCM is several times larger
than MP3 and counts against the same output budget, so a client has to read it
as it arrives.

`WebSocketVoiceServer` enforces transport limits — idle session timeout
(default 30s), max frame bytes (default 256 KiB), max pending frames (default
32) — with owner-file settings `voiceSessionTimeoutMs`,
`voiceMaxFrameBytes`, `voiceMaxPendingFrames` taking precedence.

API voice also has compiled fail-safe ceilings below the configurable protocol
limits: at most 32 concurrent connections globally and four per authenticated
principal; one active voice session per connection and 32 globally; eight
concurrent control frames per connection; and one socket-owned output budget of
1 MiB / 32 pending writes with a five-second native-write deadline. Automatic
WebSocket pong is disabled so RFC ping/pong, application frames, and close
frames compete for that same budget. Gateway-buffered STT accepts at most 8 MiB
of PCM and 4,096 chunks per active session, using constant-time running byte
accounting. Admission is released only by terminal session/socket cleanup.
Authenticated handshakes hold their global and per-principal admission slots
until the upgrade either succeeds, terminates, or reaches the same five-second
deadline; ownership transfers to the connection only inside the successful
upgrade callback. Peer- and protocol-initiated close replies are interposed by
the socket output owner, so they cannot bypass byte projection or the terminal
deadline.

### Runtime session lifecycle

`WebSocketVoiceRuntime` (`src/primitives/voice/transports/websocket/runtime.ts`)
owns one state object per `connectionId:frameSessionId` key:

1. `session.start` opens the STT stream (idempotent re-ack for existing or
   in-flight starts).
2. `audio.chunk` validates the PCM chunk (security + frame-size bounds) and
   writes it to STT, acking each chunk.
3. `session.end` ends STT input, drains the transcript pump (finals capped at
   128 with a drop-oldest overflow policy), and classifies the session's
   control intent. **Transport control intents** — `stop`/`interrupt`/`repeat`
   — are handled locally with zero model invocations: `repeat` replays the last
   spoken assistant utterance for the connection, `stop`/`interrupt` produce
   deterministic silence. The joined transcript is classified first; a
   per-final scan is authoritative only when every non-empty final classifies
   as a control (last final wins on divergence), so mixed content is never
   swallowed. Anything else runs the assistant turn, then streams TTS playback.
4. `interrupt` marks the session interrupted, cancels in-flight work, releases
   state, and acks.

The assistant turn has two shapes. **Final-only** (`onAssistantTurn`):
transcript → agent reply text → TTS playback. **Live streaming**
(`onAssistantStream`, default when the runtime is composed with an agent loop):
`runAgentAssistantStream` runs the *same* normal agent turn — tools execute,
home automation fires, nothing is stripped — while `agent.stream.delta` text is
bridged through `createAgentReplyStreamBridge` into committed reply segments
that are spoken as they finalize, so first audio lands before the turn
completes. The `agent.toolcall.*` channel is never consumed, so tool-call JSON
never reaches TTS, and a call the model writes into its *text* is taken out
before the text becomes a delta (`createPseudoToolCallStreamGuard`, in the event
bridge every live reader shares). A genuine system withhold (no-reply /
broadcast hold / notification-ack / empty) resolves to `bridge.withhold` — stop,
don't speak the tail — and only a `send` disposition flushes the segmenter tail.
A sentence ends at a mark with a space after it, or at `。！？` with the next letter,
because Chinese and Japanese write no space.

### Gateway-mode composition

On the gateway, `createApiVoiceWebSocketRuntime`
(`src/channels/api/voice-websocket-runtime.ts`) wires
`handleAssistantTurn` → `buildVoiceMessage` (channel id
`api:<principal.id>:<sessionId>` when `x-session-id` is present, else
`api-voice:<principal.id>:<connectionId>`) → intake screening →
`options.gateway.requestAgentVoiceStream(message, { signal })`. Satellite claim
headers override the channel identity to the registry-bound satellite channel.
When a gateway fetch adapter is present, Deepgram STT is forced through the
gateway's `webRequestBinary` (no direct network egress from the API voice
runtime): `GatewayBufferedDeepgramSttConnector` buffers PCM, converts to WAV,
and calls `transcribeWav` through the gateway-proxied fetch. The runtime
disables itself (returns `undefined`) when STT/TTS are not both enabled or the
eligibility gate denies the providers. A gateway with several companions has two
of them, one with the settings of the companion of the API channel and one with
the shared settings for satellites (`src/app/gateway/fleet-voice-websocket.ts`).

### Voice security and reliability policy

Every stage is bounded by `src/primitives/voice/policy/security.ts`:
PCM ≤ 8 MiB, transcript ≤ 4,000 chars, TTS input text ≤ 3,000 chars, TTS audio
≤ 24 MiB — enforced fail-closed as frames arrive, not only on fully buffered
utterances. `src/primitives/voice/policy/reliability.ts` budgets each pipeline
stage: ingest 8s (no retry), stt 20s (1 retry), llm 45s (1 retry),
`tts_first_byte` 8s (1 retry — a stalled first byte fails fast and re-synths),
and `tts`/`output` 125s with **no retry** so playback duration never triggers a
double-speak re-synthesis.

## Satellite Hub voice paths

Satellite Hub (`apps/satellite-hub`) is the endpoint/embodiment middleware; the
voice-relevant paths are:

- **TypeScript realtime websocket hub** (`npm run hub:ts`, `RealtimeHubServer`
  in `src/ts/hub/server.ts`): Pi-class clients stream continuous PCM audio over
  one websocket (JSON frames: `hello`/`hello.ack`/`session.ready`, `audio`,
  `user.text`/`text`, `interrupt` → `assistant.interrupted`, `relay.stt` /
  `relay.tts`, `touch.interaction`, `approval.decision`, `artifact.preview`,
  `ping`/`pong`, `error-event`). Device registry enrollment authenticates the
  hello with a per-device credential and short-lived Ed25519 Hub device
  assertions when configured; capabilities are intersected with the device's
  max profile.
- **ESPHome Native API fallback** (`uv run hub run`, Python hub): stock
  ESPHome voice devices and `linux-voice-assistant` connect over the ESPHome
  Native API; the Python hub drives Deepgram live STT and ElevenLabs streaming
  TTS and returns announcement/media playback over the ESPHome route. FLAC-only
  playback endpoints additionally require `ffmpeg` on the bridge host.
- **Voxta-compatible SignalR facade**: VaM / AcidBubbles plugin clients reach
  `/hub/negotiate` + websocket `/hub` with `SendMessage` inbound /
  `ReceiveMessage` outbound framing (a text/embodiment path, not a raw audio
  path).

Both hubs treat PSFN Framework as the **sole agent backend** over its
OpenAI-compatible API edge; the hub keeps only satellite/transport state,
turn artifacts under `.artifacts/runtime/` and `.artifacts/runtime-ts/`, and
relays the current turn. No Home Assistant is in the runtime path. The bounded
check is `npm run verify:satellite-hub` (no live devices or paid providers).

## Configuration and operations

- `sttProvider` (`deepgram`, `elevenlabs`, `pipecat`, `speech_server`) and `ttsProvider`
  (`elevenlabs`, `speech_server`, `echo`), or `"disabled"`; missing provider
  selection throws at runtime-gate resolution. Garden shows them with the
  provider settings under Settings, Channels & Voice.
- Discord voice: `voiceEnabled`, `voiceTargetGuildId`, `voiceTargetUserId`,
  `voiceDaveEncryption`, `voiceDecryptionFailureTolerance`,
  `voiceReadyCueText`, `voiceTriggerWords`-adjacent settings; TTS connectors
  are built from the preferred `ttsProvider` with fallback connectors per
  provider.
- API voice websocket: `voiceSessionTimeoutMs`, `voiceMaxFrameBytes`,
  `voiceMaxPendingFrames`, `voiceReplySegmenter` (`minSegmentLength`,
  `maxBufferLength` — the committed reply segmentation thresholds for the
  streaming path).
- Provider credentials: `deepgramApiKey`, `deepgramModel`,
  `deepgramSttEndpoint`, `deepgramListenEndpoint`, `elevenLabsApiKey`,
  `elevenLabsVoiceId`, `elevenLabsModelId`, `elevenLabsSttModelId`,
  `elevenLabsEndpointBase`, `speechServerApiKey`, `speechServerUrl`,
  `speechServerSttModel`, `speechServerTtsModel`, `speechServerVoice` (all
  secret-bearing keys are excluded from the sanitized core config). What a
  companion may choose for herself is
  [above](#what-each-companion-of-a-gateway-chooses).
- Operator tasks (firmware compilation, physical-hardware validation,
  live-device deployment, provider-backed calls) are separate from the
  default gate; pinned convenience tasks live behind `mise run hub:*`.

## Verification

The closed-loop voice harness `src/app/e2e/e2e-voice-roundtrip.ts` validates
the whole pipeline without a browser or device: seed text → ElevenLabs TTS →
Deepgram STT baseline → PCM through the composed `createApiVoiceWebSocketRuntime`
(`session.start`/`audio.chunk`/`session.end` frames) → agent turn → TTS
playback → Deepgram STT of the response audio → text match plus a
sign/countersign phrase semantic check. Run with
`npx tsx src/app/e2e/e2e-voice-roundtrip.ts`; it requires
`DEEPGRAM_API_KEY`, `ELEVENLABS_API_KEY`, `ELEVENLABS_VOICE_ID`, and
`OPENROUTER_API_KEY` and exits non-zero on transcript or semantic mismatch.
Unit-level coverage for the wire runtime, control-intent guard, barge-in
cancellation composition, and the voice-surfaces module lives alongside the
implementation (`voice-websocket-runtime.test.ts`,
`runtime-control-guard.test.ts`, `voice-stream-request.canary.test.ts`,
`voice-surfaces.test.ts`).

## Wyoming retirement

`createGatewayVoiceSurfaces` refuses to start when `wyomingEnabled` /
`WYOMING_ENABLED` is set — the gateway-hosted Wyoming endpoint runtime moved to
the Satellite Hub repository. `applyWyomingRoutingPolicy`
(`src/boundary/gateway/wyoming-routing.ts`) and `wyomingShardRouting`
(default `{ enabled: false }`) remain as leftover identifiers: the routing
policy only labels messages when explicitly enabled, and the `wyoming.*`
event family, `api:wyoming:*` channel ids, `wyoming-msg-*` message ids, and
the Garden `wyoming` telemetry category are all legacy names. None of them is
a setup path and the gateway never starts a Wyoming endpoint; run
Wyoming/OpenHome endpoints through Satellite Hub instead.
