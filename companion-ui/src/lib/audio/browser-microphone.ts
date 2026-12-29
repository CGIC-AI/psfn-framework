import { openPhoneMicrophone, phoneVoice } from './phone-voice.js';
import { keepAudioRunning, registerWebAudio } from './web-audio-session.js';
import workletModuleUrl from './pcm16-capture-worklet.ts?worker&url';
import { MAX_UNANSWERED_PCM_CHUNKS, PcmAudioNotUnderstoodError, type PcmAudioStream, type PcmAudioStreamPort } from '../api/pcm-audio.js';
import {
  COMPANION_PCM_CHUNK_BYTES,
  COMPANION_PCM_SAMPLE_RATE_HZ,
  COMPANION_PCM_WORKLET_NAME,
} from './pcm16-downsampler.js';

/** Fifteen seconds of speech may wait while the page or the line is busy: a slow line needs that for two pictures. */
const MAX_QUEUED_PCM_CHUNKS = 750;
/**
 * Twelve seconds of sound outlive their connection and are sent on the next one, but for what the gateway has
 * already understood: what was sent last, and what was heard meanwhile. That leaves room above for whoever goes on
 * talking while the line catches up.
 */
const KEPT_PCM_CHUNKS = 600;

interface MicrophoneTrackLike {
  addEventListener(type: 'ended', listener: () => void): void;
  removeEventListener(type: 'ended', listener: () => void): void;
  stop(): void;
}

interface MicrophoneStreamLike {
  getTracks(): MicrophoneTrackLike[];
}

interface CaptureAudioNodeLike {
  connect(node: CaptureAudioNodeLike): unknown;
  disconnect(): void;
}

interface CaptureWorkletNodeLike extends CaptureAudioNodeLike {
  readonly port: Pick<MessagePort, 'onmessage' | 'onmessageerror'>;
  onprocessorerror: ((event: ErrorEvent) => void) | null;
}

interface CaptureAudioContextLike {
  readonly audioWorklet: { addModule(url: string): Promise<void> };
  readonly sampleRate: number;
  readonly destination: CaptureAudioNodeLike;
  readonly state?: string;
  createMediaStreamSource(stream: MicrophoneStreamLike): CaptureAudioNodeLike;
  resume(): Promise<void>;
  close(): Promise<void>;
}

interface MicrophonePermissionStatusLike {
  readonly state: PermissionState;
  addEventListener(type: 'change', listener: () => void): void;
  removeEventListener(type: 'change', listener: () => void): void;
}

export interface BrowserMicrophoneEnvironment {
  createAudioContext(): CaptureAudioContextLike;
  createWorkletNode(context: CaptureAudioContextLike): CaptureWorkletNodeLike;
  getUserMedia(constraints: MediaStreamConstraints): Promise<MicrophoneStreamLike>;
  readPermission(): Promise<MicrophonePermissionStatusLike | null>;
}

interface OpenMicrophoneOptions {
  readonly signal?: AbortSignal;
  readonly pcm: (chunk: Uint8Array) => void;
  readonly failed: (error: Error) => void;
}

export interface OpenBrowserMicrophone {
  activate(): void;
  close(): Promise<void>;
}

export type BrowserMicrophoneOpener = (
  options: OpenMicrophoneOptions,
) => Promise<OpenBrowserMicrophone>;

export class BrowserMicrophoneCapture {
  private phase: 'idle' | 'starting' | 'active' | 'held' | 'stopping' = 'idle';
  private opened: OpenBrowserMicrophone | null = null;
  private opening: AbortController | null = null;
  private relayStarted = false;
  private readonly queued: Uint8Array[] = [];
  /** The last of what this stream was sent. What was not understood of it is gone with the connection, unless it is sent again. */
  private readonly sent: Uint8Array[] = [];
  /** So many of the first in the queue are sent for the second time, and never again. */
  private repeated = 0;
  /** The last stream that was ready, and how many chunks it was sent. */
  private stream: string | undefined;
  private written = 0;
  /** While its connection is lost: which of its chunks the queue begins with. */
  private position = 0;
  private unanswered = 0;
  /** Counts the connections it has lost. */
  private holds = 0;
  private failureReported = false;

  constructor(
    private readonly relay: PcmAudioStreamPort,
    private readonly options: {
      readonly openMicrophone?: BrowserMicrophoneOpener;
      readonly onFailure: (error: Error) => void;
    },
  ) {}

  isActive(): boolean {
    return this.phase === 'active';
  }

  async startFromUserGesture(): Promise<void> {
    if (this.phase !== 'idle') throw new Error('Browser microphone capture is already active');
    this.phase = 'starting';
    this.failureReported = false;
    const openMicrophone = this.options.openMicrophone ?? openBrowserMicrophone;
    try {
      this.opening = new AbortController();
      const opened = await openMicrophone({
        signal: this.opening.signal,
        pcm: chunk => this.receivePcm(chunk),
        failed: error => this.fail(error),
      });
      // The app may have closed while the browser was still asking for permission.
      if (this.phase !== 'starting') {
        await opened.close();
        return;
      }
      this.opening = null;
      this.opened = opened;
      this.goesOnWith(await this.relay.start());
      this.relayStarted = true;
      if (this.phase !== 'starting') {
        await this.teardown();
        return;
      }
      opened.activate();
      this.phase = 'active';
    } catch (error) {
      const resolved = microphoneError(error);
      await this.teardown();
      this.phase = 'idle';
      throw resolved;
    }
  }

  async stop(): Promise<void> {
    if (this.phase === 'idle' || this.phase === 'stopping') return;
    this.phase = 'stopping';
    try {
      await this.teardown();
    } finally {
      this.phase = 'idle';
    }
  }

  private goesOnWith(stream: PcmAudioStream): void {
    this.stream = stream.id;
    this.written = 0;
  }

  /** The connection is gone, or about to go. True when a microphone is on that now waits for the next one. */
  hold(): boolean {
    this.holds += 1;
    if (this.phase === 'active') {
      this.phase = 'held';
      this.relayStarted = false;
      this.position = this.written - this.sent.length;
      this.repeated += this.sent.length;
      this.queued.unshift(...this.sent.splice(0));
      this.keepTheLast();
    }
    return this.phase === 'held';
  }

  private keepTheLast(): void {
    this.forget(this.queued.length - KEPT_PCM_CHUNKS);
  }

  /** Drops so many of the first in the queue. */
  private forget(chunks: number): void {
    const forgotten = this.queued.splice(0, Math.max(0, chunks)).length;
    this.position += forgotten;
    this.repeated = Math.max(0, this.repeated - forgotten);
  }

  /** Goes on with a new stream. False when nothing was held, or its connection is gone too. */
  async resume(): Promise<boolean> {
    if (this.phase !== 'held') return false;
    const { holds } = this;
    let stream: PcmAudioStream;
    try {
      stream = await this.relay.start(this.stream);
    } catch (error) {
      if (this.holds !== holds) return false;
      throw error;
    }
    // Switched off, or lost again, while it was starting.
    if (this.phase !== 'held' || this.holds !== holds) {
      await this.relay.stop();
      return false;
    }
    // An action that is done twice is worse than words that have to be said again: what may be answered already is not
    // sent, and an older gateway, or one that has started since, cannot tell.
    this.forget((stream.taken ?? this.written) - this.position);
    this.goesOnWith(stream);
    this.relayStarted = true;
    this.phase = 'active';
    this.unanswered = 0;
    this.pump();
    return true;
  }

  private receivePcm(chunk: Uint8Array): void {
    if (this.phase !== 'active' && this.phase !== 'held') return;
    if (!(chunk instanceof Uint8Array) || chunk.byteLength !== COMPANION_PCM_CHUNK_BYTES) {
      this.fail(new Error('Browser microphone produced a malformed PCM chunk'));
      return;
    }
    if (this.queued.length >= MAX_QUEUED_PCM_CHUNKS) {
      this.fail(new Error('Browser microphone relay backlog was exceeded'));
      return;
    }
    this.queued.push(chunk.slice());
    if (this.phase === 'held') this.keepTheLast();
    this.pump();
  }

  /** Sends what waits, in order, for as long as the gateway keeps answering. */
  private pump(): void {
    const { holds } = this;
    while (this.phase === 'active' && this.unanswered < MAX_UNANSWERED_PCM_CHUNKS) {
      const chunk = this.queued.shift();
      if (!chunk) return;
      if (this.repeated > 0) this.repeated -= 1;
      else this.sent.push(chunk);
      if (this.sent.length > KEPT_PCM_CHUNKS) this.sent.shift();
      this.written += 1;
      this.unanswered += 1;
      void (async () => this.relay.write(chunk))().then(() => {
        if (this.holds !== holds) return;
        this.unanswered -= 1;
        this.pump();
      }, (error: unknown) => {
        if (this.holds === holds) this.fail(microphoneError(error));
      });
    }
  }

  private fail(error: Error): void {
    if (this.phase === 'idle' || this.phase === 'stopping') return;
    if (!this.failureReported) {
      this.failureReported = true;
      this.options.onFailure(error);
    }
    this.stop().catch(() => undefined);
  }

  private async teardown(): Promise<void> {
    this.opening?.abort();
    this.opening = null;
    const { opened, relayStarted } = this;
    this.opened = null;
    this.relayStarted = false;
    this.queued.length = 0;
    this.sent.length = 0;
    this.repeated = 0;
    this.unanswered = 0;
    this.stream = undefined;
    await Promise.all([
      relayStarted ? this.relay.stop() : undefined,
      opened?.close().catch(() => undefined),
    ]);
  }
}

export async function openBrowserMicrophone(
  options: OpenMicrophoneOptions,
  environment = readBrowserMicrophoneEnvironment(),
): Promise<OpenBrowserMicrophone> {
  const native = phoneVoice();
  if (native) return openPhoneMicrophone(native, options);
  if (!environment) throw new Error('Microphone unavailable.');
  const context = environment.createAudioContext();
  registerWebAudio(context, 'play-and-record');
  const unwatch = keepAudioRunning(context);
  const release = async () => {
    unwatch();
    registerWebAudio(context, 'auto');
    await context.close();
  };
  try {
    return await openWebMicrophone(options, environment, context, release);
  } catch (error) {
    await release().catch(() => undefined);
    throw error;
  }
}

async function openWebMicrophone(
  options: OpenMicrophoneOptions,
  environment: BrowserMicrophoneEnvironment,
  context: CaptureAudioContextLike,
  release: () => Promise<void>,
): Promise<OpenBrowserMicrophone> {
  const resumeTask = context.resume();
  const mediaTask = environment.getUserMedia({
    audio: {
      channelCount: { ideal: 1 },
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
    video: false,
  });
  const [resumeResult, mediaResult] = await Promise.allSettled([resumeTask, mediaTask]);
  if (resumeResult.status === 'rejected' || mediaResult.status === 'rejected') {
    if (mediaResult.status === 'fulfilled') {
      for (const track of mediaResult.value.getTracks()) track.stop();
    }
    if (resumeResult.status === 'rejected') throw resumeResult.reason;
    if (mediaResult.status === 'rejected') throw mediaResult.reason;
    throw new Error('Microphone startup failed');
  }
  const stream = mediaResult.value;
  if (context.sampleRate < COMPANION_PCM_SAMPLE_RATE_HZ) {
    for (const track of stream.getTracks()) track.stop();
    throw new Error('Microphone sample rate is below the required 16 kHz PCM rate');
  }
  try {
    await context.audioWorklet.addModule(workletModuleUrl);
    const source = context.createMediaStreamSource(stream);
    const worklet = environment.createWorkletNode(context);
    let active = false;
    let closed = false;
    const permission = await environment.readPermission().catch(() => null);
    const permissionChanged = () => {
      if (permission?.state === 'denied') {
        options.failed(new Error('Microphone permission was lost'));
      }
    };
    const trackEnded = () => options.failed(new Error('Microphone permission or device access was lost'));
    for (const track of stream.getTracks()) track.addEventListener('ended', trackEnded);
    permission?.addEventListener('change', permissionChanged);
    worklet.onprocessorerror = () => options.failed(new Error('Microphone AudioWorklet failed'));
    worklet.port.onmessageerror = () => options.failed(new Error('Microphone AudioWorklet returned an unreadable chunk'));
    worklet.port.onmessage = (event: MessageEvent<unknown>) => {
      if (!active || !isPcmWorkletMessage(event.data)) return;
      options.pcm(new Uint8Array(event.data.pcm));
    };

    return {
      activate() {
        if (closed || active) return;
        active = true;
        // WebKit pulls nodes from the output. The processor writes only silence to this branch.
        worklet.connect(context.destination);
        source.connect(worklet);
        if (context.state === 'suspended' || context.state === 'interrupted') {
          void context.resume().catch(() => { if (!closed) options.failed(new Error('Microphone interrupted.')); });
        }
      },
      async close() {
        if (closed) return;
        closed = true;
        active = false;
        permission?.removeEventListener('change', permissionChanged);
        worklet.port.onmessage = null;
        worklet.port.onmessageerror = null;
        worklet.onprocessorerror = null;
        source.disconnect();
        worklet.disconnect();
        for (const track of stream.getTracks()) {
          track.removeEventListener('ended', trackEnded);
          track.stop();
        }
        await release();
      },
    };
  } catch (error) {
    for (const track of stream.getTracks()) track.stop();
    throw error;
  }
}

export function browserMicrophoneSupported(): boolean {
  return Boolean(phoneVoice() || readBrowserMicrophoneEnvironment());
}

export function describeMicrophoneFailure(error: unknown): string {
  if (error instanceof PcmAudioNotUnderstoodError) {
    return 'Speech could not be transcribed. Try again.';
  }
  const resolved = microphoneError(error);
  if (resolved.name === 'NotAllowedError' || /permission|access was lost/iu.test(resolved.message)) {
    return 'Enable microphone permission in Settings.';
  }
  return `Microphone stopped: ${resolved.message}`;
}

export interface ScreenWakeLockSentinelLike {
  release(): Promise<void>;
}

export class ScreenWakeLockController {
  private sentinel: ScreenWakeLockSentinelLike | null = null;

  constructor(
    private readonly request: (() => Promise<ScreenWakeLockSentinelLike>) | null = readWakeLockRequest(),
  ) {}

  supported(): boolean {
    return this.request !== null;
  }

  async acquire(): Promise<void> {
    if (this.sentinel || !this.request) {
      if (!this.request) throw new Error('Screen wake lock is unavailable');
      return;
    }
    this.sentinel = await this.request();
  }

  async release(): Promise<void> {
    const sentinel = this.sentinel;
    this.sentinel = null;
    await sentinel?.release();
  }
}

function readBrowserMicrophoneEnvironment(): BrowserMicrophoneEnvironment | null {
  const globalWithWebkit = globalThis as typeof globalThis & {
    webkitAudioContext?: typeof AudioContext;
  };
  const AudioContextConstructor = globalThis.AudioContext ?? globalWithWebkit.webkitAudioContext;
  if (!AudioContextConstructor || !navigator.mediaDevices?.getUserMedia || !globalThis.AudioWorkletNode) {
    return null;
  }
  return {
    createAudioContext: () => new AudioContextConstructor({ latencyHint: 'interactive' }),
    createWorkletNode: context => new AudioWorkletNode(
      context as AudioContext,
      COMPANION_PCM_WORKLET_NAME,
      { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], channelCount: 1 },
    ),
    getUserMedia: constraints => navigator.mediaDevices.getUserMedia(constraints),
    readPermission: async () => {
      if (!navigator.permissions?.query) return null;
      return navigator.permissions.query({ name: 'microphone' as PermissionName });
    },
  };
}

function readWakeLockRequest(): (() => Promise<ScreenWakeLockSentinelLike>) | null {
  const wakeLock = navigator.wakeLock;
  return wakeLock?.request
    ? () => wakeLock.request('screen')
    : null;
}

function isPcmWorkletMessage(value: unknown): value is { type: 'pcm'; pcm: ArrayBuffer } {
  return typeof value === 'object' && value !== null
    && Object.keys(value).length === 2
    && (value as { type?: unknown }).type === 'pcm'
    && (value as { pcm?: unknown }).pcm instanceof ArrayBuffer;
}

function microphoneError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
