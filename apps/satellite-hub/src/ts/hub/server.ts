import { Utf8ByteBudget, UpstreamResponseError } from "../shared/upstream-response.js";
import { hubConsole as console } from "../shared/private-log.js";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";

import WebSocket, { WebSocketServer, type RawData } from "ws";

import {
  abortReason,
  throwIfAborted,
} from "../shared/abort.js";
import { AsyncQueue } from "../shared/async-queue.js";
import { startPrivateArtifactRetention } from "../shared/private-artifacts.js";
import type { HubConfig } from "../shared/env.js";
import {
  decodeAudioChunk,
  encodeAudioChunk,
  type ClientToHubMessage,
  type DeviceLocationMessage,
  type HubToClientMessage,
  type RuntimeIdentity,
  type SatelliteCapabilities,
  type TouchInteractionMessage,
} from "../shared/protocol.js";
import {
  appendEvent,
  appendPcm,
  createArtifactTurn,
  finalizeWav,
  writeJson,
  type ArtifactTurn,
} from "./artifacts.js";
import type { TranscriptResult } from "./deepgram-live.js";
import { transcribePcmClip } from "./deepgram-prerecorded.js";
import type { FrameworkAgentAdapter, FrameworkReplyInputMode } from "./framework-agent.js";
import {
  CompanionBridge,
  CompanionRequestError,
  type CompanionAudioOutputFrame,
  type CompanionEvent,
} from "./companion-bridge.js";
import { ElevenLabsStream, type StreamingTtsAdapter } from "./elevenlabs-stream.js";
import { PsfnModelAdapter } from "./psfn-model.js";
import {
  EidoverseEmbodiedSessionAdapter,
  type EidoverseAddressedUtterance,
  type EidoverseAvatarActOutcome,
  type EidoverseAvatarMoveOutcome,
  type EidoverseAvatarMoveRequest,
  type EidoverseAvatarPerception,
  type EidoverseWorldMap,
  type EidoverseAvatarSnapshot,
  type EidoverseEmbodiedSessionConfig,
  type EidoverseEmbodiedSessionDependencies,
  type EidoverseTravelOutcome,
} from "./eidoverse-adapter.js";
import { VoxtaFacade, type VoxtaSttAdapter, type VoxtaTtsAdapter } from "./voxta-facade.js";
import {
  canReceiveArtifacts,
  canReceiveEmotion,
  canReceiveStreamingAudio,
  canReceiveToolActivity,
  canSendTouchInteractions,
  canUseApprovals,
  DEFAULT_REALTIME_CAPABILITIES,
  ceilUnregisteredCapabilities,
  EmbodiedSessionRegistry,
  normalizeCapabilities,
  type SatelliteAttachmentOwnership,
} from "./embodied-session.js";
import { SessionStore } from "./session-store.js";
import {
  sanitizeSpokenText,
  SPOKEN_SEGMENT_FLUSH_OPTIONS,
  takeFlushChunk,
} from "../shared/text.js";
import {
  intersectCapabilities,
  requireCurrentHubDeviceEnrollment,
  type HubDeviceIdentity,
  type HubDeviceRegistryAuthority,
} from "./device-registry.js";
import { HubAccess, rejectHubUpgrade } from "./hub-auth.js";
import { HubAudioBuffer, HubResources, HubSocketFlow, rejectHttp, type HubSocketAdmission } from "./transport-resources.js";
import type { PsfnChannelContext } from "./embodied-session.js";
import { CompanionBrowserBridge } from "./companion-browser-bridge.js";
import {
  HubLocationGeofence,
  validateLocationSample,
} from "./location-geofence.js";

const COMPANION_AUDIO_OUTPUT_PUBLISH_WARNING = "Companion audio output publish failed";

export class RealtimeHubServer {
  private readonly httpServer: http.Server;
  private readonly wsServer: WebSocketServer;
  private readonly resources: HubResources;
  private readonly admissions = new WeakMap<WebSocket, HubSocketAdmission>();
  private readonly sessions: SessionStore;
  private readonly embodiedSessions: EmbodiedSessionRegistry;
  private readonly agent: FrameworkAgentAdapter;
  private readonly tts: StreamingTtsAdapter;
  private readonly voxta: VoxtaFacade;
  private readonly companion: CompanionBridge | null;
  private readonly eidoverse: EidoverseEmbodiedSessionAdapter | null;
  /** True only when a body runner was actually supplied for this emanation. */
  private readonly eidoverseSupportsBodyActions: boolean;
  /**
   * True only when a travel port was actually supplied. A deployment whose
   * feature-set selection withholds `eidoverse.travel` gets no port, and the
   * companion command is then refused as `not_configured` — the same shape a
   * profile without a body runner already gets for `world.body`.
   */
  private readonly eidoverseSupportsTravel: boolean;
  private readonly locationGeofence: HubLocationGeofence | null;
  private readonly companionBrowser: CompanionBrowserBridge | null;
  private readonly access: HubAccess;
  private readonly stopArtifactRetention: () => void;

  constructor(
    private readonly config: HubConfig,
    options: {
      resources?: HubResources;
      agent?: FrameworkAgentAdapter;
      realtimeTts?: StreamingTtsAdapter;
      voxtaTts?: VoxtaTtsAdapter | null;
      voxtaStt?: VoxtaSttAdapter | null;
      realtimeStt?: (pcm: Buffer, signal: AbortSignal) => Promise<TranscriptResult>;
      companion?: CompanionBridge | null;
      eidoverse?: (
        Pick<EidoverseEmbodiedSessionConfig, "worldName" | "agentName">
        & Pick<
          EidoverseEmbodiedSessionDependencies,
          "look" | "onLookError" | "say" | "body" | "snapshot" | "travel" | "logger"
        >
      ) | null;
      locationNow?: () => number;
    } = {},
  ) {
    this.resources = options.resources ?? new HubResources(config.limits);
    this.wsServer = new WebSocketServer({ noServer: true, autoPong: false, maxPayload: this.resources.limits.maxFrameBytes, perMessageDeflate: false });
    this.access = new HubAccess(config, sessionId => this.sessions.delete(sessionId));
    if (config.deviceRegistry && !config.psfn.deviceAssertionIssuer) {
      throw new Error("Hub device registry requires the device assertion signing authority");
    }
    this.sessions = new SessionStore(
      config.sessionTtlSeconds,
      this.resources.limits.maxSessions,
      this.resources.limits,
      { onEvict: sessionId => this.access.forgetRealtimeSession(sessionId) },
    );
    this.embodiedSessions = new EmbodiedSessionRegistry(resolveChannelType(config));
    this.agent = options.agent ?? createFrameworkAgent(config);
    this.eidoverse = options.eidoverse
      ? new EidoverseEmbodiedSessionAdapter({
          ...options.eidoverse,
          satelliteClaim: config.psfn.satelliteClaim,
          placeMap: config.eidoversePlaceMap,
        }, {
          embodiedSessions: this.embodiedSessions,
          sessions: this.sessions,
          agent: this.agent,
          resources: this.resources,
          look: options.eidoverse.look,
          ...(options.eidoverse.onLookError ? { onLookError: options.eidoverse.onLookError } : {}),
          say: options.eidoverse.say,
          ...(options.eidoverse.body ? { body: options.eidoverse.body } : {}),
          ...(options.eidoverse.snapshot ? { snapshot: options.eidoverse.snapshot } : {}),
          ...(options.eidoverse.travel ? { travel: options.eidoverse.travel } : {}),
          // The world emanation signs its own wake turns only when the Hub
          // both enrolls devices and can sign assertions (psfn-framework-rqm6t).
          ...(config.deviceRegistry && config.psfn.deviceAssertionIssuer
            ? { emanationRegistry: config.deviceRegistry }
            : {}),
          ...(options.eidoverse.logger ? { logger: options.eidoverse.logger } : {}),
        })
      : null;
    this.eidoverseSupportsBodyActions = Boolean(options.eidoverse?.body);
    this.eidoverseSupportsTravel = Boolean(options.eidoverse?.travel);
    this.companion = options.companion !== undefined
      ? options.companion
      : (config.companion ? new CompanionBridge(config.companion, config.limits) : null);
    this.locationGeofence = config.location
      ? new HubLocationGeofence(config.location, options.locationNow)
      : null;
    this.tts = options.realtimeTts ?? new ElevenLabsStream(
      config.elevenlabsApiKey ?? "",
      config.elevenlabsModelId,
      config.elevenlabsVoiceId ?? "",
      config.limits,
    );
    if (config.companionBrowser && !config.deviceRegistry) {
      throw new Error("Companion browser bridge requires the Hub device registry");
    }
    this.companionBrowser = config.companionBrowser && config.deviceRegistry
      ? new CompanionBrowserBridge(config.companionBrowser, config.psfn, config.deviceRegistry,
          config.elevenlabsApiKey && config.elevenlabsVoiceId ? this.tts : null, undefined, this.resources)
      : null;
    const voxtaTts = options.voxtaTts === null
      ? undefined
      : options.voxtaTts
        ?? (config.elevenlabsApiKey && config.elevenlabsVoiceId ? new ElevenLabsVoxtaTts(this.tts, this.resources.limits) : undefined);
    const voxtaStt = options.voxtaStt === null
      ? undefined
      : options.voxtaStt
        ?? (config.deepgramApiKey ? new DeepgramVoxtaStt(config.deepgramApiKey, this.resources.limits) : undefined);
    this.voxta = new VoxtaFacade({
      resources: this.resources,
      access: this.access,
      config: config.voxta,
      sessions: this.sessions,
      embodiedSessions: this.embodiedSessions,
      agent: this.agent,
      artifactsRoot: config.artifactsRoot,
      tts: voxtaTts,
      stt: voxtaStt,
    });
    this.httpServer = http.createServer((request, response) => {
      request.on("error", () => response.destroy());
      if (!this.resources.admitHttp(request, response)) return;
      try {
        if (this.voxta.handleHttp(request, response)) return;
        response.statusCode = 200;
        response.end("psfn-satellite-hub\n");
      } catch (error) {
        rejectHttp(request, response, error);
      }
    });
    this.httpServer.setTimeout(this.resources.limits.idleTimeoutMs, socket => socket.destroy());
    this.httpServer.maxConnections = this.resources.limits.maxHttpConnections
      + this.resources.limits.maxAuthenticatedConnections + this.resources.limits.maxUnauthenticatedConnections;
    this.httpServer.headersTimeout = this.resources.limits.httpBodyTimeoutMs;
    this.httpServer.requestTimeout = this.resources.limits.httpBodyTimeoutMs;
    this.realtimeStt = options.realtimeStt ?? ((pcm, signal) => {
      if (!config.deepgramApiKey) throw new Error("Deepgram STT is not configured for this hub");
      return transcribePcmClip(config.deepgramApiKey, pcm, signal, this.resources.limits);
    });
    this.stopArtifactRetention = startPrivateArtifactRetention([config.artifactsRoot, config.voxta.audioFolder].filter((root): root is string => Boolean(root)));
  }

  private readonly realtimeStt: (pcm: Buffer, signal: AbortSignal) => Promise<TranscriptResult>;

  async start(): Promise<void> {
    if (this.closing) throw new Error("Hub has stopped");
    if (this.config.access?.developerMode) {
      console.warn("Satellite Hub developer mode: local unauthenticated callers can invoke providers; use only on a trusted loopback host");
    }
    this.eidoverse?.connect();
    this.companion?.start();
    this.wsServer.on("connection", (socket) => {
      const connection = new RealtimeConnection(
        socket,
        this.config,
        this.sessions,
        this.embodiedSessions,
        this.agent,
        this.tts,
        this.companion,
        this.config.deviceRegistry,
        this.locationGeofence,
        this.eidoverse && this.eidoverseSupportsTravel
          ? (world) => this.handleEidoverseTravelRequest(world)
          : null,
        this.eidoverseSupportsBodyActions
          ? (name, args) => { this.submitEidoverseBodyAction(name, args); }
          : null,
        this.access,
        this.resources,
        this.admissions.get(socket)!,
        this.realtimeStt,
      );
      connection.run().catch((error) => {
        console.error("Realtime connection failed:", error);
      });
    });
    this.httpServer.on("upgrade", (request, socket, head) => {
      try {
      if (!this.access.originAllowed(request)) {
        rejectHubUpgrade(socket, 403);
        return;
      }
      if (this.companionBrowser?.handleUpgrade(request, socket, head)) return;
      if (this.voxta.shouldHandleUpgrade(request)) {
        this.voxta.handleUpgrade(request, socket, head);
        return;
      }
      if (!this.access.allowRealtimeUpgrade(request)) {
        rejectHubUpgrade(socket, 401);
        return;
      }
      const admission = this.resources.admitSocket(this.access.developerAllowed(request));
      if (!admission) return rejectHubUpgrade(socket, 429);
      const releaseUpgrade = (): void => admission.release();
      socket.once("close", releaseUpgrade);
      this.wsServer.handleUpgrade(request, socket, head, (websocket) => {
        socket.off("close", releaseUpgrade);
        this.admissions.set(websocket, admission);
        this.wsServer.emit("connection", websocket, request);
      });
      } catch {
        rejectHubUpgrade(socket, 400);
      }
    });

    await new Promise<void>((resolve) => {
      this.httpServer.listen(this.config.port, this.config.bindHost, () => resolve());
    });
  }

  address(): AddressInfo | string | null {
    return this.httpServer.address();
  }

  handleEidoverseAddressedUtterance(input: EidoverseAddressedUtterance): Promise<string | null> {
    if (!this.eidoverse) {
      throw new Error("Eidoverse embodied session is not configured");
    }
    return this.eidoverse.handleAddressedUtterance(input);
  }

  /**
   * Hub-owned allowlisted body-action port for the Eidoverse world avatar.
   * Submission returns immediately; the door-side walk runs off the turn's
   * critical path and its content-free outcome reaches the next turn.
   */
  submitEidoverseBodyAction(name: string, args: unknown = {}): void {
    if (!this.eidoverse) {
      throw new Error("Eidoverse embodied session is not configured");
    }
    this.eidoverse.submitBodyAction(name, args);
  }

  /** The world's human/ai classification of one participant (see the adapter roster). */
  observeEidoverseParticipant(id: string, kind: "human" | "ai"): void {
    this.eidoverse?.observeParticipant(id, kind);
  }

  /** True when this Hub carries an Eidoverse emanation at all. */
  hasEidoverse(): boolean {
    return this.eidoverse !== null;
  }

  /**
   * The companion's own perception of its world. No device is involved: the
   * gateway asks on the companion's behalf over the private control port.
   */
  perceiveEidoverse(): Promise<EidoverseAvatarPerception> {
    if (!this.eidoverse) {
      throw new Error("Eidoverse embodied session is not configured");
    }
    return this.eidoverse.perceive();
  }

  /**
   * The companion's own move (travel and/or walk). Feature sets still apply:
   * a Hub without a travel port cannot leave its world, and one without a body
   * runner cannot walk; both answer in the fixed refusal vocabulary.
   */
  moveEidoverseAvatar(input: EidoverseAvatarMoveRequest): Promise<EidoverseAvatarMoveOutcome> {
    if (!this.eidoverse) {
      throw new Error("Eidoverse embodied session is not configured");
    }
    return this.eidoverse.moveTo(input);
  }

  /** The companion's own snapshot through the door's camera (mlhfw). */
  snapshotEidoverse(view: "first" | "third" | "selfie" = "first"): Promise<EidoverseAvatarSnapshot> {
    if (!this.eidoverse) {
      throw new Error("Eidoverse embodied session is not configured");
    }
    return this.eidoverse.snapshot(view);
  }

  /** The world's map for the companion's world-plane turn (gs899, g8xyn). */
  mapEidoverse(): Promise<EidoverseWorldMap> {
    if (!this.eidoverse) {
      throw new Error("Eidoverse embodied session is not configured");
    }
    return this.eidoverse.map();
  }

  /** The companion's own body or creation verb. */
  actEidoverse(verb: string, args: unknown = {}): Promise<EidoverseAvatarActOutcome> {
    if (!this.eidoverse) {
      throw new Error("Eidoverse embodied session is not configured");
    }
    return this.eidoverse.act(verb, args);
  }

  /**
   * Adopt the world the door says the transport is attached to. Called once per
   * (re)connection by the MCPL lifecycle, because a fresh connection reseats
   * the body in the credential's home world rather than resuming where it was.
   */
  handleEidoverseWorldResync(world: string): void {
    this.eidoverse?.resyncWorld(world);
  }

  /**
   * Execute one authorized world move. Authorization happened on the
   * connection; this is the Hub's own policy and wire call, so a Hub with no
   * Eidoverse emanation refuses rather than pretending.
   */
  handleEidoverseTravelRequest(world: string): Promise<EidoverseTravelOutcome> {
    if (!this.eidoverse) {
      throw new Error("Eidoverse embodied session is not configured");
    }
    return this.eidoverse.travelTo(world);
  }

  private closing: Promise<void> | undefined;

  close(): Promise<void> {
    return this.closing ??= this.shutdown();
  }

  private async shutdown(): Promise<void> {
    const steps: Array<() => unknown> = [
      this.stopArtifactRetention,
      () => this.eidoverse?.disconnect(),
      () => this.companionBrowser?.close(),
      () => this.companion?.stop(),
      () => this.agent.close(),
      () => this.tts.close(),
      () => {
        for (const socket of this.wsServer.clients) {
          socket.close(1001, "Hub shutting down");
        }
        return new Promise<void>((resolve, reject) => this.wsServer.close(error => error ? reject(error) : resolve()));
      },
      () => this.voxta.close(),
      () => new Promise<void>((resolve, reject) => this.httpServer.close(error => {
        if (error && (error as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING") reject(error); else resolve();
      })),
    ];
    try {
      await this.resources.shutdown(steps);
    } finally {
      this.sessions.clear();
      this.access.clearRealtimeSessions();
    }
  }
}

class DeepgramVoxtaStt implements VoxtaSttAdapter {
  constructor(private readonly apiKey: string, private readonly limits: HubResources["limits"]) {}

  async transcribePcm(input: { pcm: Buffer; signal: AbortSignal }): Promise<{ text: string; provider: string }> {
    const transcript = await transcribePcmClip(this.apiKey, input.pcm, input.signal, this.limits);
    return {
      text: transcript.text,
      provider: transcript.provider,
    };
  }
}

class ElevenLabsVoxtaTts implements VoxtaTtsAdapter {
  constructor(private readonly tts: StreamingTtsAdapter, private readonly limits: HubResources["limits"]) {}

  async synthesizeWav(text: string, signal: AbortSignal): Promise<Buffer> {
    signal = AbortSignal.any([signal, AbortSignal.timeout(this.limits.providerTimeoutMs)]);
    const mp3Chunks: Buffer[] = [];
    let bytes = 0;
    const audio = this.tts.streamText(singleValueStream(text), { signal });
    for await (const chunk of audio) {
      throwIfAborted(signal);
      bytes += chunk.byteLength;
      if (bytes > this.limits.maxAudioBytes) throw new Error("Hub TTS audio exceeds byte limit");
      mp3Chunks.push(chunk);
    }
    throwIfAborted(signal);
    const mp3 = Buffer.concat(mp3Chunks);
    if (mp3.length === 0) {
      return Buffer.alloc(0);
    }
    return convertMp3ToWav(mp3, signal, this.limits.maxAudioBytes);
  }
}

function createFrameworkAgent(config: HubConfig): FrameworkAgentAdapter {
  return new PsfnModelAdapter(config.psfn, undefined, config.deviceRegistry, config.limits);
}

function resolveChannelType(config: HubConfig): string {
  return config.psfn.channelType;
}

/** Executes one authorized world move on behalf of a satellite connection. */
type EidoverseTravelRequestHandler = (world: string) => Promise<EidoverseTravelOutcome>;

/** Submits one authorized allowlisted body action. Throws when it is refused. */
type EidoverseBodyActionHandler = (name: string, args: unknown) => void;

class RealtimeConnection {
  private deviceId = `client-${randomUUID()}`;
  private deviceName = "Opanhome TS Client";
  private sessionId = `realtime:${this.deviceId}`;
  private channelId = "";
  private satelliteId = this.deviceId;
  private satelliteName = this.deviceName;
  private capabilities: Required<SatelliteCapabilities> = DEFAULT_REALTIME_CAPABILITIES;
  private activeTurn: ArtifactTurn | null = null;
  private readonly flow: HubSocketFlow;
  private readonly audioInput: HubAudioBuffer;
  private readonly lifetime = new AbortController();
  private audioTask: Promise<void> | null = null;
  private audioAbort: AbortController | null = null;
  private replyAbort = false;
  private replySequence = 0;
  private replyTask: Promise<void> | null = null;
  private replyAbortController: AbortController | null = null;
  private identityTask: Promise<RuntimeIdentity | undefined> | null = null;
  private claimIdentity: PsfnChannelContext["claimIdentity"];
  private authenticated: boolean;
  private authenticatedDevice: HubDeviceIdentity | null = null;
  private attachmentOwnership: SatelliteAttachmentOwnership | null = null;
  private unsubscribeCompanion: (() => void) | null = null;
  private companionAudioPublishChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly socket: WebSocket,
    private readonly config: HubConfig,
    private readonly sessions: SessionStore,
    private readonly embodiedSessions: EmbodiedSessionRegistry,
    private readonly agent: FrameworkAgentAdapter,
    private readonly tts: StreamingTtsAdapter,
    private readonly companion: CompanionBridge | null = null,
    private readonly deviceRegistry: HubDeviceRegistryAuthority | null = null,
    private readonly locationGeofence: HubLocationGeofence | null = null,
    /**
     * Present only when this Hub carries an Eidoverse emanation. Null makes the
     * `world.travel` command structurally unavailable rather than merely
     * unauthorized.
     */
    private readonly eidoverseTravel: EidoverseTravelRequestHandler | null = null,
    /**
     * Present only when the Hub's claim profile grants body actions. Null makes
     * the `world.body` command structurally unavailable.
     */
    private readonly eidoverseBody: EidoverseBodyActionHandler | null = null,
    private readonly access: HubAccess,
    private readonly resources: HubResources,
    private readonly admission: HubSocketAdmission,
    private readonly transcribe: (pcm: Buffer, signal: AbortSignal) => Promise<TranscriptResult>,
  ) {
    this.authenticated = !this.deviceRegistry && this.config.access?.developerMode === true;
    this.flow = new HubSocketFlow(socket, resources.limits, this.authenticated, () => { void this.cleanup(); }, admission.release);
    this.audioInput = new HubAudioBuffer(resources.limits, () => this.flow.fail(1008, "Audio utterance timeout"));
    if (!this.deviceRegistry) this.attachSatellite();
    if (!this.deviceRegistry) this.subscribeCompanion();
  }

  private subscribeCompanion(): void {
    if (this.unsubscribeCompanion || !this.companion) return;
    this.unsubscribeCompanion = this.companion.addListener((event) => {
      this.flow.enqueue(Buffer.from(JSON.stringify(event)), () => this.relayCompanionEvent(event));
    });
  }

  async run(): Promise<void> {
    this.socket.on("message", (raw, isBinary) => this.flow.enqueue(raw, async () => {
      let payload: ClientToHubMessage;
      try {
        const decoded: unknown = JSON.parse(decodeRawData(raw) ?? "");
        if (isBinary || !decoded || typeof decoded !== "object" || Array.isArray(decoded)
          || typeof (decoded as { type?: unknown }).type !== "string") throw new Error("Invalid realtime frame");
        payload = decoded as ClientToHubMessage;
      } catch {
        this.flow.fail(1008, "Invalid realtime frame");
        return;
      }
      await this.handleMessage(payload);
    }));
    // A revoked device is cut off here even if it never speaks again.
    this.flow.keepAlive(async () => {
      if (this.deviceRegistry && this.authenticated) await this.ensureCurrentDeviceEnrollment();
    });
    console.log("Realtime client connected");
    // Without a device registry the pre-hello session.ready is provisional:
    // it advertises the presentation-only defaults under connection-minted
    // ids. hello.ack carries the authoritative accepted attachment.
    if (!this.deviceRegistry) await this.sendSessionReady();
  }

  private async sendSessionReady(): Promise<void> {
    await this.send({
      type: "session.ready",
      sessionId: this.sessionId,
      channelId: this.channelId,
      deviceId: this.deviceId,
      deviceName: this.deviceName,
      satelliteId: this.satelliteId,
      audioFormat: this.config.deepgramApiKey ? "pcm_s16le_16000_mono_in/mp3_44100_out" : "text_only",
      capabilities: this.capabilities,
      identity: await this.resolveRuntimeIdentity(),
    });
  }

  private async handleMessage(message: ClientToHubMessage): Promise<void> {
    if (!this.authenticated && message.type !== "hello") {
      await this.send({ type: "error-event", data: { message: "Satellite device authentication required" } });
      this.socket.close(1008, "device authentication required");
      return;
    }
    if (this.deviceRegistry && this.authenticated && message.type === "hello") {
      await this.send({ type: "error-event", data: { message: "Satellite hello was already accepted" } });
      this.socket.close(1008, "duplicate hello");
      return;
    }
    if (this.deviceRegistry && this.authenticated && message.type !== "hello") {
      if (!await this.ensureCurrentDeviceEnrollment()) return;
    }
    switch (message.type) {
      case "hello":
        if (this.deviceRegistry) {
          if (hasBrowserAuthoredAuthority(message)) {
            await this.send({
              type: "error-event",
              data: { message: "Browser-authored satellite authority is forbidden" },
            });
            this.socket.close(1008, "browser-authored authority forbidden");
            return;
          }
          let device: HubDeviceIdentity | null;
          try {
            device = this.access.verifyDevice(message.credential);
          } catch (error) {
            console.error("Hub device registry reload failed:", error);
            await this.send({
              type: "error-event",
              data: { message: "Satellite device authority is unavailable" },
            });
            this.socket.close(1011, "device authority unavailable");
            return;
          }
          if (!device || message.deviceId !== device.deviceId) {
            await this.send({
              type: "error-event",
              data: { message: "Satellite device authentication failed" },
            });
            this.socket.close(1008, "device authentication failed");
            return;
          }
          if (!this.admission.authenticate()) {
            this.flow.fail(1013, "Hub authenticated connection quota exceeded");
            return;
          }
          this.flow.authenticate();
          this.deviceId = device.deviceId;
          this.authenticatedDevice = device;
          this.deviceName = device.deviceName;
          this.satelliteId = device.satelliteId;
          this.satelliteName = device.satelliteName;
          this.claimIdentity = {
            satelliteId: device.satelliteId,
            endpointId: device.endpointId,
            claimType: device.claimType,
            displayName: device.satelliteName,
          };
          this.sessionId = this.access.realtimeSession(device, message.sessionId);
          try {
            this.attachSatellite(
              undefined,
              intersectCapabilities(message.capabilities, device.maxCapabilities),
              this.claimIdentity,
              device,
            );
          } catch {
            await this.send({
              type: "error-event",
              data: { message: "Satellite capability authorization failed" },
            });
            this.socket.close(1008, "capability authorization failed");
            return;
          }
          this.authenticated = true;
          this.subscribeCompanion();
          await this.sendSessionReady();
        } else {
          // Browser clients (companion-ui) deliberately carry no device
          // authority in hello; keep the connection-scoped identity the Hub
          // minted instead of adopting an undefined id that would break the
          // session key and embodied-session attach.
          this.deviceName = message.deviceName?.trim() || this.deviceName;
          // Development callers never select another connection's session.
          this.satelliteName = message.satelliteName?.trim() || this.deviceName;
          this.attachSatellite(undefined, ceilUnregisteredCapabilities(message.capabilities));
        }
        this.sessions.touch(this.sessionId);
        console.info("hub.realtime.hello", { deviceId: this.deviceId, sessionId: this.sessionId });
        await this.send({
          type: "hello.ack",
          sessionId: this.sessionId,
          channelId: this.channelId,
          deviceId: this.deviceId,
          deviceName: this.deviceName,
          satelliteId: this.satelliteId,
          satelliteName: this.satelliteName,
          capabilities: this.capabilities,
          identity: await this.resolveRuntimeIdentity(),
        });
        await this.send({
          type: "status",
          data: "call_initialized",
        });
        return;
      case "ping":
        await this.send({ type: "pong", sentAt: message.sentAt });
        return;
      case "interrupt":
        this.audioAbort?.abort(new Error("Audio interrupted"));
        this.audioInput.clear();
        if (!await this.cancelReply("client_interrupt")) {
          await this.send({ type: "assistant.interrupted", sessionId: this.sessionId });
        }
        return;
      case "relay.stt":
        await this.handleRelaySttRequest(message);
        return;
      case "relay.tts":
        await this.handleRelayTtsRequest(message);
        return;
      case "text":
        await this.handleTextSignal(message.data);
        return;
      case "user.text":
        await this.handleUserText(message);
        return;
      case "audio":
        if (typeof message.audio !== "string" || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(message.audio)) {
          throw new Error("Invalid PCM base64");
        }
        if (this.audioTask || this.replyTask) return;
        if (this.audioInput.append(decodeAudioChunk(message.audio))) this.finishAudioInput();
        return;
      case "turn.start":
        if (this.audioTask || this.replyTask) return;
        this.audioInput.start();
        return;
      case "turn.end":
        this.finishAudioInput();
        return;
      case "approval.decision":
        await this.handleApprovalDecision(message);
        return;
      case "touch.interaction":
        await this.handleTouchInteraction(message);
        return;
      case "device.location":
        await this.handleDeviceLocation(message);
        return;
      case "artifact.preview":
        await this.handleArtifactPreviewRequest(message);
        return;
      case "world.travel":
        await this.handleWorldTravel(message);
        return;
      case "world.body":
        await this.handleWorldBodyAction(message);
        return;
      default:
        await this.send({
          type: "error-event",
          data: { message: `Unsupported message type: ${String((message as { type?: string }).type || "")}` },
        });
    }
  }

  private async resolveRuntimeIdentity(): Promise<RuntimeIdentity | undefined> {
    this.identityTask ??= this.loadRuntimeIdentity();
    return this.identityTask;
  }

  private async handleTouchInteraction(message: TouchInteractionMessage): Promise<void> {
    if (!canSendTouchInteractions(this.capabilities)) {
      await this.send({
        type: "error-event",
        data: { message: "Satellite did not advertise the touch capability" },
      });
      return;
    }
    if (!this.companion) {
      await this.send({
        type: "error-event",
        data: { message: "Companion touch bridge is not configured" },
      });
      return;
    }
    if (
      !["headpat", "petting", "hug", "kiss"].includes(message.kind)
      || !["head", "cheek", "body"].includes(message.region)
      || !Number.isInteger(message.count)
      || message.count < 1
      || message.count > 20
      || !Number.isInteger(message.durationMs)
      || message.durationMs < 0
      || message.durationMs > 60_000
    ) {
      await this.send({
        type: "error-event",
        data: { message: "Touch interaction payload is invalid" },
      });
      return;
    }

    try {
      const result = await this.companion.submitTouchStimulus({
        sessionId: this.sessionId,
        deviceId: this.deviceId,
        kind: message.kind,
        region: message.region,
        count: message.count,
        durationMs: message.durationMs,
        responseMode: "respond",
      });
      if (result.response) {
        await this.send({
          type: "message",
          data: {
            role: "assistant",
            content: result.response,
            final: true,
          },
        });
      }
    } catch (error) {
      console.error("Touch interaction delivery failed", {
        sessionId: this.sessionId,
        deviceId: this.deviceId,
        error,
      });
      const messageText = error instanceof CompanionRequestError && error.status === 429
        ? "Touch interaction is cooling down"
        : "Touch interaction delivery failed";
      await this.send({ type: "error-event", data: { message: messageText } });
    }
  }

  private async handleDeviceLocation(message: DeviceLocationMessage): Promise<void> {
    if (!this.deviceRegistry || !this.authenticatedDevice) {
      await this.send({
        type: "device.location.status",
        status: "rejected",
        reason: "unsupported_transport",
      });
      return;
    }
    if (!this.capabilities.input.includes("device_location")) {
      await this.send({
        type: "device.location.status",
        status: "rejected",
        reason: "capability_unavailable",
      });
      return;
    }
    if (!this.locationGeofence) {
      await this.send({
        type: "device.location.status",
        status: "rejected",
        reason: "configuration_unavailable",
      });
      return;
    }
    if (!this.companion) {
      await this.send({
        type: "device.location.status",
        status: "rejected",
        reason: "configuration_unavailable",
      });
      return;
    }

    try {
      validateLocationSample(message);
    } catch {
      await this.send({
        type: "device.location.status",
        status: "rejected",
        reason: "invalid_sample",
      });
      return;
    }

    const observation = this.locationGeofence.observe(this.deviceId, message);
    if (observation.status === "ignored") {
      await this.send({ type: "device.location.status", status: "poor_accuracy" });
      return;
    }
    this.embodiedSessions.setSituatedContext(
      this.sessionId,
      this.satelliteId,
      this.requireAttachmentOwnership(),
      observation.context,
    );
    let deliveryFailed = false;
    for (const transition of observation.transitions) {
      try {
        const result = await this.companion.submitLocationTransition({
          sessionId: this.sessionId,
          deviceId: this.deviceId,
          kind: transition.kind,
          placeId: transition.placeId,
          placeLabel: transition.placeLabel,
          responseMode: transition.responseMode,
        });
        if (transition.responseMode === "respond" && result.response) {
          await this.send({
            type: "message",
            data: { role: "assistant", content: result.response, final: true },
          });
        }
      } catch (error) {
        deliveryFailed = true;
        console.error("Location transition delivery failed", {
          sessionId: this.sessionId,
          deviceId: this.deviceId,
          transition: transition.kind,
          errorType: error instanceof Error ? error.name : "unknown",
        });
      }
    }
    if (deliveryFailed) {
      await this.send({
        type: "device.location.status",
        status: "rejected",
        reason: "transition_delivery_failed",
      });
      return;
    }
    await this.send({
      type: "device.location.status",
      status: observation.context.placeId === null ? "unzoned" : "located",
    });
  }

  private async loadRuntimeIdentity(): Promise<RuntimeIdentity | undefined> {
    if (!this.agent.getIdentity) {
      return undefined;
    }
    try {
      return await this.agent.getIdentity() ?? undefined;
    } catch (error) {
      console.warn("Unable to load PSFN runtime identity:", error);
      return undefined;
    }
  }

  private async handleUserText(
    message: Extract<ClientToHubMessage, { type: "user.text" }>,
  ): Promise<void> {
    const userText = message.text.trim();
    if (!userText) {
      await this.send({
        type: "error-event",
        data: { message: "Typed user text is empty" },
      });
      return;
    }
    const previousReply = this.replyTask;
    if (message.interrupt !== false) {
      await this.cancelReply("typed_user_text");
      // SAFETY: inbound protocol messages stay serialized, but a model reply
      // must not hold that queue. Wait only for the already-aborted reply to
      // settle before appending the replacement turn so history stays ordered.
      await previousReply?.catch(() => undefined);
    } else if (this.replyTask && !this.replyAbort) {
      await this.send({
        type: "error-event",
        data: { message: "Assistant reply already in progress" },
      });
      return;
    }

    if (this.activeTurn) {
      appendEvent(this.activeTurn, "turn.cancel", { reason: "typed_user_text" });
      this.activeTurn = null;
    }

    this.startReply(async () => {
      const turn = createArtifactTurn(this.config.artifactsRoot, this.sessionId);
      appendEvent(turn, "start", {
        inputMode: "text",
        sessionId: this.sessionId,
        channelId: this.channelId,
        satelliteId: this.satelliteId,
        turnId: turn.turnId,
      });
      appendEvent(turn, "transcript", {
        text: userText,
        provider: "typed",
        latencyMs: 0,
      });
      writeJson(turn, turn.transcriptPath, {
        text: userText,
        provider: "typed",
        latencyMs: 0,
      });

      await this.send({
        type: "message",
        data: {
          role: "user",
          content: userText,
          final: true,
        },
      });

      this.sessions.append(this.sessionId, { role: "user", content: userText });
      return turn;
    }, userText, "text");
  }

  private async handleTextSignal(signal: string): Promise<void> {
    if (signal === "interrupt-event") {
      await this.cancelReply("client_interrupt");
      return;
    }
    if (signal === "bot-speak-end") {
      if (this.activeTurn) {
        appendEvent(this.activeTurn, "client.bot_speak_end", {});
      }
      return;
    }
    if (signal === "bot-speaking") {
      if (this.activeTurn) {
        appendEvent(this.activeTurn, "client.bot_speaking", {});
      }
      return;
    }
  }

  private async handleRelaySttRequest(
    message: Extract<ClientToHubMessage, { type: "relay.stt" }>,
  ): Promise<void> {
    if (typeof message.audio !== "string" || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(message.audio)) {
      throw new Error("Invalid PCM base64");
    }
    const bytes = Buffer.byteLength(message.audio, "base64");
    if (bytes % 2 !== 0 || bytes > Math.min(this.resources.limits.maxAudioBytes, this.resources.limits.maxAudioDurationMs * 32)) {
      throw new Error("Relay audio exceeds PCM limit");
    }
    try {
      if (!this.config.deepgramApiKey) {
        throw new Error("Deepgram STT is not configured for this hub");
      }
      const pcm = decodeAudioChunk(message.audio);
      const transcript = await this.resources.runProvider(signal => this.transcribe(pcm, signal), this.lifetime.signal);
      await this.send({
        type: "relay.stt.result",
        requestId: message.requestId,
        text: transcript.text,
        provider: transcript.provider,
        latencyMs: transcript.latencyMs,
      });
    } catch (error) {
      await this.sendRelayError("stt", message.requestId, error);
    }
  }

  private async handleRelayTtsRequest(
    message: Extract<ClientToHubMessage, { type: "relay.tts" }>,
  ): Promise<void> {
    const spokenText = sanitizeSpokenText(message.text);
    if (!spokenText) {
      await this.sendRelayError("tts", message.requestId, new Error("Relay TTS text is empty"));
      return;
    }

    try {
      if (!this.config.elevenlabsApiKey || !this.config.elevenlabsVoiceId) {
        throw new Error("ElevenLabs TTS is not configured for this hub");
      }
      await this.resources.runProviderStream(signal => this.tts.streamText(singleValueStream(spokenText), { signal }), async (audioChunk, signal) => {
        throwIfAborted(signal);
        await this.send({
          type: "relay.tts.chunk",
          requestId: message.requestId,
          audio: encodeAudioChunk(audioChunk),
        });
      }, this.lifetime.signal);
      await this.send({
        type: "relay.tts.done",
        requestId: message.requestId,
        mimeType: "audio/mpeg",
      });
    } catch (error) {
      await this.sendRelayError("tts", message.requestId, error);
    }
  }

  private async relayCompanionEvent(event: CompanionEvent): Promise<void> {
    switch (event.kind) {
      case "approval.requested":
        if (!canUseApprovals(this.capabilities)) {
          return;
        }
        await this.send({ type: "approval.requested", data: event.payload });
        return;
      case "approval.resolved":
        if (!canUseApprovals(this.capabilities)) {
          return;
        }
        await this.send({ type: "approval.resolved", data: event.payload });
        return;
      case "artifact.created":
        if (!canReceiveArtifacts(this.capabilities)) {
          return;
        }
        await this.send({ type: "artifact.created", data: event.payload });
        return;
      case "tool.activity":
        if (!canReceiveToolActivity(this.capabilities)) {
          return;
        }
        await this.send({ type: "tool.activity", data: event.payload });
        return;
      case "emotion.snapshot":
        if (!canReceiveEmotion(this.capabilities)) {
          return;
        }
        await this.send({ type: "emotion.snapshot", data: event.payload });
        return;
    }
  }

  private async handleApprovalDecision(
    message: Extract<ClientToHubMessage, { type: "approval.decision" }>,
  ): Promise<void> {
    if (!canUseApprovals(this.capabilities)) {
      await this.send({
        type: "error-event",
        data: { message: "Satellite did not advertise the approvals capability" },
      });
      return;
    }
    if (!this.companion) {
      await this.send({
        type: "error-event",
        data: { message: "Companion bridge is not configured on this hub" },
      });
      return;
    }
    const approvalId = typeof message.id === "string" ? message.id.trim() : "";
    if (!approvalId) {
      await this.send({
        type: "error-event",
        data: { message: "Approval decision requires a non-empty id" },
      });
      return;
    }
    if (message.decision !== "approve" && message.decision !== "deny") {
      await this.send({
        type: "error-event",
        data: { message: "Approval decision must be 'approve' or 'deny'" },
      });
      return;
    }
    try {
      await this.companion.submitApprovalDecision({
        approvalId,
        decision: message.decision,
        satelliteId: this.satelliteId,
        deviceId: this.deviceId,
      });
    } catch (error) {
      const detail = error instanceof CompanionRequestError
        ? `Companion approval decision failed (${error.status})`
        : "Companion approval decision failed";
      await this.send({
        type: "error-event",
        data: { message: detail },
      });
    }
  }

  /**
   * The companion-facing travel verb.
   *
   * Two independent gates, both fail-closed. The Hub must actually carry an
   * Eidoverse emanation, and this connection must hold the `world_travel`
   * control capability — which comes from the server-owned device registry, so
   * a browser client that writes the capability into its own hello never has
   * it. The Hub answers exactly once, in its own refusal vocabulary; the door's
   * prose never reaches a satellite.
   */
  private async handleWorldTravel(
    message: Extract<ClientToHubMessage, { type: "world.travel" }>,
  ): Promise<void> {
    const world = typeof message.world === "string" ? message.world.trim() : "";
    if (!this.eidoverseTravel) {
      await this.send({
        type: "world.travel.result",
        accepted: false,
        world,
        reason: "not_configured",
      });
      return;
    }
    if (!this.authenticatedDevice || !this.capabilities.control.includes("world_travel")) {
      await this.send({
        type: "world.travel.result",
        accepted: false,
        world,
        reason: "capability_denied",
      });
      return;
    }
    let outcome: EidoverseTravelOutcome;
    try {
      outcome = await this.eidoverseTravel(world);
    } catch {
      console.warn("Eidoverse travel request failed");
      await this.send({
        type: "world.travel.result",
        accepted: false,
        world,
        reason: "unavailable",
      });
      return;
    }
    await this.send(outcome.accepted
      ? {
        type: "world.travel.result",
        accepted: true,
        world: outcome.world,
        ...(outcome.placeId ? { placeId: outcome.placeId } : {}),
      }
      : {
        type: "world.travel.result",
        accepted: false,
        world: outcome.world,
        reason: outcome.reason,
      });
  }

  /**
   * The companion-facing locomotion verb, on the same seam and the same two
   * gates as `world.travel` — with its own capability, because walking across a
   * room and leaving for another world are different powers. Acceptance means
   * the action was submitted, not that the body finished it: a walk runs off
   * the turn and its content-free outcome arrives as a later turn's note.
   */
  private async handleWorldBodyAction(
    message: Extract<ClientToHubMessage, { type: "world.body" }>,
  ): Promise<void> {
    const action = typeof message.action === "string" ? message.action.trim() : "";
    if (!this.eidoverseBody) {
      await this.send({
        type: "world.body.result",
        accepted: false,
        action,
        reason: "not_configured",
      });
      return;
    }
    if (!this.authenticatedDevice || !this.capabilities.control.includes("world_body")) {
      await this.send({
        type: "world.body.result",
        accepted: false,
        action,
        reason: "capability_denied",
      });
      return;
    }
    try {
      this.eidoverseBody(action, message.arguments ?? {});
    } catch {
      console.warn("Eidoverse body action was refused");
      await this.send({
        type: "world.body.result",
        accepted: false,
        action,
        reason: "not_allowlisted",
      });
      return;
    }
    await this.send({ type: "world.body.result", accepted: true, action });
  }

  private async handleArtifactPreviewRequest(
    message: Extract<ClientToHubMessage, { type: "artifact.preview" }>,
  ): Promise<void> {
    const requestId = typeof message.requestId === "string" ? message.requestId : "";
    const artifactId = typeof message.artifactId === "string" ? message.artifactId.trim() : "";
    const sendError = async (detail: string): Promise<void> => {
      await this.send({
        type: "artifact.preview.error",
        requestId,
        artifactId,
        message: detail,
      });
    };
    if (!canReceiveArtifacts(this.capabilities)) {
      await sendError("Satellite did not advertise the artifact capability");
      return;
    }
    if (!this.companion) {
      await sendError("Companion bridge is not configured on this hub");
      return;
    }
    if (!requestId.trim() || !artifactId) {
      await sendError("Artifact preview requires non-empty requestId and artifactId");
      return;
    }
    try {
      const preview = await this.companion.fetchArtifactPreview(artifactId);
      await this.send({
        type: "artifact.preview.result",
        requestId,
        artifactId,
        mediaType: preview.mediaType,
        data: preview.dataBase64,
      });
    } catch (error) {
      await sendError(error instanceof UpstreamResponseError ? error.message
        : error instanceof CompanionRequestError ? `Companion artifact preview failed (${error.status})`
        : "Companion artifact preview failed");
    }
  }

  private finishAudioInput(): void {
    const pcm = this.audioInput.finish();
    if (pcm.length === 0 || this.audioTask) return;
    const controller = new AbortController();
    this.audioAbort = controller;
    const task = this.resources.runProvider(signal => this.transcribe(pcm, signal), AbortSignal.any([this.lifetime.signal, controller.signal]))
      .then(async event => {
        if (this.socket.readyState !== WebSocket.OPEN || this.lifetime.signal.aborted || controller.signal.aborted) return;
        const turn = this.ensureActiveTurn(); appendPcm(turn, pcm);
        await this.handleUtterance(event);
      }).catch(async () => {
        if (!this.lifetime.signal.aborted && !controller.signal.aborted) await this.send({ type: "error-event", data: { message: "Speech recognition unavailable" } });
      }).finally(() => { if (this.audioTask === task) { this.audioTask = null; this.audioAbort = null; } });
    this.audioTask = task;
  }

  private async handleUtterance(event: TranscriptResult): Promise<void> {
    const turn = this.activeTurn ?? this.ensureActiveTurn();
    this.activeTurn = null;

    finalizeWav(turn);
    appendEvent(turn, "stop", {
      bytesReceived: turn.bytesReceived,
      chunks: turn.chunks,
    });
    appendEvent(turn, "transcript", event);
    writeJson(turn, turn.transcriptPath, event);
    console.info("hub.realtime.transcript", { turnId: turn.turnId, latencyMs: event.latencyMs, chars: event.text.length });

    if (!event.text.trim()) {
      writeJson(turn, turn.replyPath, {
        sessionId: this.sessionId,
        turnId: turn.turnId,
        status: "no_input",
      });
      return;
    }

    await this.send({
      type: "message",
      data: {
        role: "user",
        content: event.text,
        final: true,
      },
    });

    if (this.replyTask && !this.replyAbort) {
      appendEvent(turn, "ignored", { reason: "reply_in_progress" });
      writeJson(turn, turn.replyPath, {
        sessionId: this.sessionId,
        turnId: turn.turnId,
        transcript: event.text,
        status: "ignored_reply_in_progress",
      });
      return;
    }

    this.sessions.append(this.sessionId, { role: "user", content: event.text });
    this.startReply(turn, event.text, "voice");
  }

  private startReply(
    prepareTurn: ArtifactTurn | (() => Promise<ArtifactTurn>),
    transcript: string,
    inputMode: FrameworkReplyInputMode,
  ): void {
    const task = this.runReply(prepareTurn, transcript, inputMode);
    this.replyTask = task;
    void this.observeReplyTask(task);
  }

  private async observeReplyTask(task: Promise<void>): Promise<void> {
    try {
      await task;
    } catch (error) {
      console.error("Realtime reply task failed:", error);
    } finally {
      if (this.replyTask === task) {
        this.replyTask = null;
      }
    }
  }

  private async runReply(
    prepareTurn: ArtifactTurn | (() => Promise<ArtifactTurn>),
    transcript: string,
    inputMode: FrameworkReplyInputMode,
  ): Promise<void> {
    let turn: ArtifactTurn | undefined;
    const replyId = ++this.replySequence;
    this.replyAbort = false;
    const replyAbortController = new AbortController();
    this.replyAbortController = replyAbortController;
    let responseText = "";
    const replyBytes = new Utf8ByteBudget(this.resources.limits.maxQueuedBytes);
    const shouldStreamAudio = canReceiveStreamingAudio(this.capabilities);
    const audioSegmentQueue = shouldStreamAudio ? new AsyncQueue<string>(this.resources.limits.maxQueuedMessages) : null;

    let audioFailed = false;
    const audioTask: Promise<void> = shouldStreamAudio && audioSegmentQueue ? (async () => {
      for await (const segmentText of audioSegmentQueue) {
        this.assertReplyActive(replyId, replyAbortController);
        const spokenSegmentText = sanitizeSpokenText(segmentText);
        if (!spokenSegmentText) {
          continue;
        }
        if (!this.config.elevenlabsApiKey || !this.config.elevenlabsVoiceId) {
          throw new Error("ElevenLabs TTS is not configured for this hub");
        }
        let emittedAudio = false;
        try {
          await this.resources.runProviderStream(signal => this.tts.streamText(singleValueStream(spokenSegmentText), { signal }), async (audioChunk, signal) => {
            throwIfAborted(signal);
            this.assertReplyActive(replyId, replyAbortController);
            if (!emittedAudio) {
              await this.deliverSpokenAudioFrame({
                type: "text",
                data: "audio-init",
              });
              throwIfAborted(signal);
              this.assertReplyActive(replyId, replyAbortController);
            }
            emittedAudio = true;
            await this.deliverSpokenAudioFrame({
              type: "audio",
              data: encodeAudioChunk(audioChunk),
            });
            this.assertReplyActive(replyId, replyAbortController);
          }, replyAbortController.signal);
        } finally {
          if (emittedAudio) {
            this.assertReplyActive(replyId, replyAbortController);
            await this.deliverSpokenAudioFrame({
              type: "text",
              data: "audio-end",
            });
          }
          this.assertReplyActive(replyId, replyAbortController);
        }
      }
    })() : Promise.resolve();
    void audioTask.catch(error => {
      audioSegmentQueue?.close();
      if (!replyAbortController.signal.aborted) {
        audioFailed = true;
        replyAbortController.abort(error);
      }
    });

    try {
      let pendingAudioText = "";
      let audioHasStarted = false;
      await this.resources.runProviderStream(async signal => {
        turn = typeof prepareTurn === "function" ? await prepareTurn() : prepareTurn;
        throwIfAborted(signal);
        return this.agent.streamReply({
          inputMode,
          userText: transcript,
          conversationId: this.sessionId,
          history: this.sessions.getHistory(this.sessionId),
          channel: this.embodiedSessions.getContext(
            this.sessionId,
            this.satelliteId,
            this.requireAttachmentOwnership(),
          ),
          signal,
        });
      }, async (delta, signal) => {
        throwIfAborted(signal);
        this.assertReplyActive(replyId, replyAbortController);
        replyBytes.append(delta);
        responseText += delta;
        await this.send({
          type: "message",
          data: {
            role: "assistant",
            content: delta,
            live: true,
          },
        });
        this.assertReplyActive(replyId, replyAbortController);
        if (audioSegmentQueue) {
          pendingAudioText += delta;
          while (true) {
            const { flushText, remainder } = takeFlushChunk(pendingAudioText, {
              hasStarted: audioHasStarted,
              ...SPOKEN_SEGMENT_FLUSH_OPTIONS,
            });
            pendingAudioText = remainder;
            if (!flushText) {
              break;
            }
            audioSegmentQueue.push(flushText);
            audioHasStarted = true;
          }
        }
      }, replyAbortController.signal);
      this.assertReplyActive(replyId, replyAbortController);
      if (audioSegmentQueue && pendingAudioText.trim()) {
        audioSegmentQueue.push(pendingAudioText.trim());
      }
      audioSegmentQueue?.close();
      await audioTask;
      this.assertReplyActive(replyId, replyAbortController);

      if (!turn) throw new Error("Hub reply turn unavailable");
      responseText = responseText.trim();
      this.sessions.append(this.sessionId, { role: "assistant", content: responseText });
      appendEvent(turn, "reply", { text: responseText });
      writeJson(turn, turn.replyPath, {
        sessionId: this.sessionId,
        turnId: turn.turnId,
        transcript,
        response: responseText,
      });
      console.info("hub.realtime.reply", { turnId: turn.turnId, chars: responseText.length, outcome: "success" });
      await this.send({
        type: "message",
        data: {
          role: "assistant",
          content: responseText,
          final: true,
        },
      });
    } catch (error) {
      const wasCancelled = !audioFailed && (this.replyAbort || replyId !== this.replySequence || replyAbortController.signal.aborted);
      audioSegmentQueue?.close();
      replyAbortController.abort(error);
      await audioTask.catch(() => undefined);
      if (wasCancelled) {
        // The in-flight request (including any bounded fallback attempt) was
        // cancelled because the client disconnected or interrupted. This is a
        // normal cancel, not a reply failure, so it must not surface as an
        // error-event.
        if (turn) appendEvent(turn, "reply.cancel", { reason: "client_interrupt" });
      } else {
        if (turn) writeJson(turn, turn.replyPath, {
          sessionId: this.sessionId,
          turnId: turn.turnId,
          transcript,
          error: "Hub reply failed",
        });
        await this.send({
          type: "error-event",
          data: {
            message: "Hub reply failed",
          },
        });
      }
    } finally {
      if (this.replyAbortController === replyAbortController) {
        this.replyAbortController = null;
      }
    }
  }

  private async cancelReply(reason: string): Promise<boolean> {
    const shouldResetAudio = Boolean(
      this.replyTask
      && !this.replyAbort
      && canReceiveStreamingAudio(this.capabilities),
    );
    this.replyAbort = true;
    this.replySequence += 1;
    this.replyAbortController?.abort(new DOMException(`reply cancelled: ${reason}`, "AbortError"));
    if (this.activeTurn) {
      appendEvent(this.activeTurn, "reply.cancel", { reason });
    }
    if (shouldResetAudio) {
      await this.deliverSpokenAudioFrame({
        type: "assistant.interrupted",
        sessionId: this.sessionId,
      });
    }
    return shouldResetAudio;
  }

  private async deliverSpokenAudioFrame(frame: CompanionAudioOutputFrame): Promise<void> {
    await this.send(frame);
    if (!this.companion || !canReceiveStreamingAudio(this.capabilities)) {
      return;
    }
    const publish = this.companionAudioPublishChain.then(async () => {
      await this.companion?.publishAudioOutput({
        sessionId: this.sessionId,
        capabilities: this.capabilities,
        frame,
      });
    });
    this.companionAudioPublishChain = publish.catch(() => undefined);
    try {
      await publish;
    } catch {
      console.warn(COMPANION_AUDIO_OUTPUT_PUBLISH_WARNING);
    }
  }

  private assertReplyActive(replyId: number, controller: AbortController): void {
    if (this.replyAbort || replyId !== this.replySequence) {
      throw controller.signal.reason ?? new DOMException("reply cancelled", "AbortError");
    }
    throwIfAborted(controller.signal);
  }

  private async sendRelayError(
    operation: "stt" | "tts",
    requestId: string,
    _error: unknown,
  ): Promise<void> {
    await this.send({
      type: "relay.error",
      requestId,
      operation,
      message: `${operation.toUpperCase()} provider failed`,
    });
  }

  private ensureActiveTurn(): ArtifactTurn {
    if (this.activeTurn) {
      return this.activeTurn;
    }
    const turn = createArtifactTurn(this.config.artifactsRoot, this.sessionId);
    appendEvent(turn, "start", {
      sessionId: this.sessionId,
      turnId: turn.turnId,
    });
    this.activeTurn = turn;
    return turn;
  }

  private async cleanup(): Promise<void> {
    this.lifetime.abort(new Error("Realtime connection closed"));
    this.audioInput.clear();
    this.unsubscribeCompanion?.();
    this.unsubscribeCompanion = null;
    if (this.attachmentOwnership) {
      this.embodiedSessions.detachSatellite(this.sessionId, this.satelliteId, this.attachmentOwnership);
      this.attachmentOwnership = null;
    }
    await this.cancelReply("connection_closed");
    this.activeTurn = null;
  }

  private async ensureCurrentDeviceEnrollment(): Promise<boolean> {
    if (!this.deviceRegistry || !this.authenticatedDevice) return false;
    try {
      this.authenticatedDevice = requireCurrentHubDeviceEnrollment(
        this.deviceRegistry,
        this.authenticatedDevice,
      );
      this.embodiedSessions.getContext(
        this.sessionId,
        this.satelliteId,
        this.requireAttachmentOwnership(),
      );
      return true;
    } catch (error) {
      console.warn("Active Hub device enrollment fenced:", error);
      if (this.attachmentOwnership) {
        this.embodiedSessions.detachSatellite(this.sessionId, this.satelliteId, this.attachmentOwnership);
        this.attachmentOwnership = null;
      }
      await this.cancelReply("device_enrollment_fenced");
      await this.send({
        type: "error-event",
        data: { message: "Satellite device enrollment changed; reconnect required" },
      });
      this.socket.close(1008, "device enrollment changed");
      return false;
    }
  }

  private async send(message: HubToClientMessage): Promise<void> {
    if (this.socket.readyState !== WebSocket.OPEN) {
      return;
    }
    await this.flow.send(JSON.stringify(message));
  }

  private attachSatellite(
    channelId?: string,
    capabilities?: SatelliteCapabilities,
    claimIdentity?: PsfnChannelContext["claimIdentity"],
    deviceAuthority?: PsfnChannelContext["deviceAuthority"],
  ): void {
    const audioBoundCapabilities = applySpokenReplyAudioCeiling(capabilities, this.config);
    const effectiveCapabilities = audioBoundCapabilities && !this.canTerminateDeviceLocation()
      ? {
        ...audioBoundCapabilities,
        input: audioBoundCapabilities.input?.filter(capability => capability !== "device_location"),
      }
      : audioBoundCapabilities;
    const attachment = this.embodiedSessions.attachSatellite({
      sessionId: this.sessionId,
      channelId,
      satelliteId: this.satelliteId,
      satelliteName: this.satelliteName,
      capabilities: effectiveCapabilities,
      ...(claimIdentity ? { claimIdentity } : {}),
      ...(deviceAuthority ? { deviceAuthority } : {}),
    });
    this.channelId = attachment.session.channelId;
    this.capabilities = attachment.satellite.capabilities;
    this.attachmentOwnership = attachment.ownership;
  }

  private canTerminateDeviceLocation(): boolean {
    return Boolean(
      this.deviceRegistry
      && this.authenticatedDevice
      && this.locationGeofence
      && this.companion,
    );
  }

  private requireAttachmentOwnership(): SatelliteAttachmentOwnership {
    if (!this.attachmentOwnership) {
      throw new Error("Realtime connection has no current embodied-session attachment");
    }
    return this.attachmentOwnership;
  }
}

function applySpokenReplyAudioCeiling(
  capabilities: SatelliteCapabilities | undefined,
  config: HubConfig,
): Required<SatelliteCapabilities> {
  const normalized = normalizeCapabilities(capabilities);
  const spokenReplyAudioAvailable = Boolean(config.elevenlabsApiKey && config.elevenlabsVoiceId);
  return {
    ...normalized,
    output: spokenReplyAudioAvailable
      ? normalized.output
      : normalized.output.filter(capability => capability !== "streamed_audio"),
  };
}

function hasBrowserAuthoredAuthority(message: ClientToHubMessage): boolean {
  if (message.type !== "hello") return false;
  const untrusted = message as unknown as Record<string, unknown>;
  return [
    "placeId",
    "companionId",
    "contactId",
    "humanPrincipalId",
    "humanSessionId",
    "channelId",
  ].some(field => Object.hasOwn(untrusted, field));
}

async function* singleValueStream(text: string): AsyncGenerator<string, void, void> {
  yield text;
}

async function convertMp3ToWav(mp3: Buffer, signal: AbortSignal, maxBytes: number): Promise<Buffer> {
  throwIfAborted(signal);
  const ffmpeg = spawn("ffmpeg", [
    "-hide_banner",
    "-loglevel",
    "error",
    "-f",
    "mp3",
    "-i",
    "pipe:0",
    "-ac",
    "1",
    "-ar",
    "16000",
    "-f",
    "wav",
    "pipe:1",
  ], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  const stdout: Buffer[] = [];
  let stdoutBytes = 0;
  let overflow = false;
  ffmpeg.stdout.on("data", (chunk: Buffer) => {
    stdoutBytes += chunk.length;
    if (stdoutBytes > maxBytes) { overflow = true; ffmpeg.kill("SIGKILL"); }
    else if (!overflow) stdout.push(chunk);
  });
  // Provider-generated audio may put content in decoder diagnostics. Drain it.
  ffmpeg.stderr.resume();
  const exit = new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (error?: unknown): void => {
      if (settled) {
        return;
      }
      settled = true;
      signal.removeEventListener("abort", onAbort);
      if (error === undefined) {
        resolve();
      } else {
        reject(error);
      }
    };
    const onAbort = (): void => {
      ffmpeg.kill("SIGKILL");
      finish(abortReason(signal));
    };
    ffmpeg.once("error", (error) => finish(error));
    ffmpeg.stdin.once("error", (error) => finish(error));
    ffmpeg.once("close", (code) => {
      if (code === 0) {
        finish();
        return;
      }
      finish(new Error(
        "ffmpeg failed converting Voxta TTS audio",
      ));
    });
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
    }
  });
  ffmpeg.stdin.end(mp3);
  await exit;
  if (overflow) throw new Error("Hub TTS audio exceeds byte limit");
  throwIfAborted(signal);
  return Buffer.concat(stdout);
}


function decodeRawData(raw: RawData): string | null {
  if (typeof raw === "string") {
    return raw;
  }
  if (Buffer.isBuffer(raw)) {
    return raw.toString("utf8");
  }
  if (raw instanceof ArrayBuffer) {
    return Buffer.from(raw).toString("utf8");
  }
  if (Array.isArray(raw)) {
    return Buffer.concat(raw.map((item) => Buffer.isBuffer(item) ? item : Buffer.from(item))).toString("utf8");
  }
  if (ArrayBuffer.isView(raw)) {
    const view = raw as Uint8Array;
    return Buffer.from(view.buffer, view.byteOffset, view.byteLength).toString("utf8");
  }
  return null;
}
