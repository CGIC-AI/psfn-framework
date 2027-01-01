import type { SatelliteHubWebSocketLike } from '$companion/api/client.js';
import { CompanionGatewayClient } from '$companion/api/gateway-client.js';
import {
  BrowserMicrophoneCapture,
  browserMicrophoneSupported,
  describeMicrophoneFailure,
  ScreenWakeLockController,
} from '$companion/audio/browser-microphone.js';
import { SpeechPlayer } from '$companion/audio/speech-player.js';
import type { PcmAudioStreamPort } from '$companion/api/pcm-audio.js';
import { parseFleetRoster } from '$companion/fleet-roster.js';
import { markConversation } from '$companion/fleet-session-renewal.js';
import {
  createInitialHubStreamState,
  HubStreamStore,
  type HubStreamState,
} from '$companion/stream/hub-stream.js';
import { withFleetSessionRequestLock } from '$lib/api/fleet-session';
import { COMPANION_UI_SPEECH_CAPABILITY } from '../../../../src/shared/contracts/companion-relay.js';
import type { CompanionScreen } from '../../../../src/shared/contracts/companion-screen.js';
import type { ScenePicks } from '$companion/embodiment/scene.js';
import { heardOf, phaseOf, subtitleOf, type PresenceLink, type PresencePhase } from './view';

const RETRY_FIRST_MS = 500;
const RETRY_LAST_MS = 30_000;
/** A line that held this long starts again with the short pause. */
const HELD_MS = 30_000;
/** The answer to "may I hear you?" comes with one of the next `session.ready` frames. */
const SPEECH_ANSWER_MS = 2_000;

/**
 * The gateway's close for a frame it did not carry out: the role does not allow it, or the session
 * it came in on was renewed or ended a moment ago.
 */
const DENIED = { code: 4403, reason: 'action denied' };

export interface PresenceView {
  readonly phase: PresencePhase;
  readonly movements: HubStreamState['movements'];
  /** The room and the light she has picked herself, which count until somebody picks others. */
  readonly picks: ScenePicks;
  readonly heard: string | null;
  readonly subtitle: string | null;
  /** How many messages there are. Hers counts from its first word on. */
  readonly said: number;
  readonly microphone: 'off' | 'asking' | 'on' | 'unavailable';
  /** Whether she is read aloud here. `unavailable`: she has no voice on this gateway, or this browser cannot play it. */
  readonly speech: 'off' | 'asking' | 'on' | 'unavailable';
  readonly voice: AnalyserNode | (() => number) | null;
  readonly canStop: boolean;
  /** Something the person has to know or do. */
  readonly notice: string | null;
  /** Words the gateway did not accept, told once: they go back to the person. */
  readonly returned: string | null;
}

interface Capture {
  startFromUserGesture(): Promise<void>;
  stop(): Promise<void>;
}

type PresenceAccess = 'allowed' | 'signed_out' | 'no_permission';

export interface PresenceEnvironment {
  /** Whether whoever is signed in may be with this companion. Throws when the gateway cannot say. */
  access(): Promise<PresenceAccess>;
  openSocket(url: string): SatelliteHubWebSocketLike;
  readonly microphoneSupported: boolean;
  createCapture(audio: PcmAudioStreamPort, onFailure: (error: Error) => void): Capture;
  createPlayer(onSpeaking: (speaking: boolean) => void): Pick<SpeechPlayer, 'open' | 'play' | 'stop' | 'close' | 'analyser'>;
}

/**
 * Reads it from the list of companions this session may open. The gateway decides both with the same
 * rule, and has the list with or without the PWA. A refused socket tells a browser no reason.
 */
export async function readAccess(
  companionId: string,
  request: typeof fetch = (...args) => fetch(...args),
): Promise<PresenceAccess> {
  return await withFleetSessionRequestLock(async (signal) => {
    const response = await request('/v1/fleet-auth/companions', {
      cache: 'no-store', credentials: 'include', headers: { Accept: 'application/json' }, signal,
    });
    if (response.status === 401) return 'signed_out';
    if (!response.ok) throw new Error(`The gateway answered ${response.status}`);
    const { companions } = parseFleetRoster(await response.json());
    return companions.some(companion => companion.companionId === companionId) ? 'allowed' : 'no_permission';
  });
}

export function browserEnvironment(companionId: string): PresenceEnvironment {
  return {
    access: () => readAccess(companionId),
    openSocket: url => new WebSocket(url) as SatelliteHubWebSocketLike,
    microphoneSupported: browserMicrophoneSupported(),
    createCapture: (audio, onFailure) => new BrowserMicrophoneCapture(audio, { onFailure }),
    createPlayer: onSpeaking => new SpeechPlayer(onSpeaking),
  };
}

export function browserSocketUrl(companionId: string, { protocol, host }: Pick<Location, 'protocol' | 'host'>): string {
  return `${protocol === 'https:' ? 'wss:' : 'ws:'}//${host}/companion-ui/companions/${companionId}/ws`;
}

/**
 * One person being with one companion: the browser socket of the PWA, so the
 * same person in the same thread, with a microphone and her voice. Every
 * connection has a new client and store, and starts from the gateway's record of
 * the thread: another person may have signed in since the last one.
 */
export class PresenceSession {
  private link: PresenceLink = 'connecting';
  private stream = createInitialHubStreamState();
  private client: CompanionGatewayClient | null = null;
  private store: HubStreamStore | null = null;
  /** Whatever belongs to an earlier connection compares its own number and keeps quiet. */
  private epoch = 0;
  private failures = 0;
  private openedAtMs = 0;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  /** The gateway refused what was asked last, and has answered nothing since. */
  private refused = false;

  private bodyShown = false;
  private screen: CompanionScreen | null = null;
  private capture: Capture | null = null;
  private microphone: 'off' | 'asking' | 'on' = 'off';
  private readonly wakeLock = new ScreenWakeLockController();
  private interruptedFor: string | null = null;

  private speech: PresenceView['speech'] = 'off';
  private speechTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly player: ReturnType<PresenceEnvironment['createPlayer']>;
  private playbackGeneration = 0;
  private speaking = false;
  private lastSpokeAtMs = 0;
  private subtitleTimer: ReturnType<typeof setTimeout> | undefined;
  private notice: string | null = null;

  constructor(
    private readonly url: string,
    private readonly onChange: (view: PresenceView) => void,
    private readonly environment: PresenceEnvironment,
  ) {
    this.player = environment.createPlayer((speaking) => {
      this.speaking = speaking;
      if (!speaking) this.lastSpokeAtMs = Date.now();
      this.publish();
    });
    void this.connect();
  }

  retry(): void {
    if (this.link !== 'lost' && this.link !== 'no_permission') return;
    this.link = 'connecting';
    void this.connect();
  }

  setBodyShown(shown: boolean): void {
    this.bodyShown = shown;
    this.store?.setBodyShown(shown);
  }

  /** How she is shown here. She is told while she is in sight. */
  setScreen(screen: CompanionScreen): void {
    this.screen = screen;
    this.store?.setScreen(screen);
  }

  /** False when it could not be sent; the words stay with the person then. */
  send(text: string): boolean {
    if (this.link !== 'open' || !this.store) return false;
    this.player.stop();
    this.notice = null;
    try {
      this.store.sendUserText(text, { interrupt: true });
      return true;
    } catch {
      return false;
    }
  }

  stop(): void {
    this.player.stop();
    this.interrupt();
  }

  async toggleMicrophone(): Promise<void> {
    if (this.capture) {
      await this.stopMicrophone();
      return;
    }
    const audio = this.client?.pcmAudio;
    if (this.link !== 'open' || !audio || !this.mayListen()) return;
    this.notice = null;
    const audible = this.player.open();
    this.microphone = 'asking';
    this.publish();
    const failed = (error: Error): void => {
      if (this.capture !== capture) return;
      void this.stopMicrophone(describeMicrophoneFailure(error));
    };
    const capture: Capture = this.environment.createCapture(audio, failed);
    this.capture = capture;
    try {
      await capture.startFromUserGesture();
    } catch (error) {
      failed(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    if (this.capture !== capture) {
      await capture.stop();
      return;
    }
    this.microphone = 'on';
    // Whoever talks to her is answered aloud, until she is muted.
    if (this.speech === 'off') this.hear(audible);
    // A phone that goes dark stops listening.
    if (this.wakeLock.supported()) {
      void this.wakeLock.acquire()
        .then(() => this.capture === capture ? undefined : this.wakeLock.release())
        .catch(() => undefined);
    }
    this.publish();
  }

  /** Call this from a click, or the browser keeps her silent. */
  toggleSpeech(): void {
    if (this.speech === 'off' || this.speech === 'unavailable') {
      this.hear(this.player.open());
    } else {
      this.player.stop();
      this.setSpeech('off');
      this.store?.setSpeechWanted('never');
    }
    this.publish();
  }

  private hear(audible: boolean): void {
    this.setSpeech(audible ? 'asking' : 'unavailable');
    this.store?.setSpeechWanted(audible ? 'always' : 'never');
    this.checkSpeech();
  }

  dispose(): void {
    this.release();
    this.player.close();
    clearTimeout(this.subtitleTimer);
    markConversation(false);
  }

  private async connect(): Promise<void> {
    this.release();
    const epoch = this.epoch;
    const current = (): boolean => epoch === this.epoch;
    this.publish();
    let denied = false;
    const lose = (): void => { if (current()) this.lose(denied); };
    try {
      const access = await this.environment.access();
      if (!current()) return;
      if (access !== 'allowed') {
        this.end(access);
        return;
      }

      const client = new CompanionGatewayClient({
        url: this.url,
        webSocketFactory: (url) => {
          const socket = this.environment.openSocket(url);
          // Added first, so it is known before the client reports the loss.
          socket.addEventListener?.('close', (event) => {
            const { code, reason } = event as Partial<CloseEvent>;
            denied = code === DENIED.code && reason === DENIED.reason;
          });
          return socket;
        },
        onAuthorityLost: lose,
      });
      const store = new HubStreamStore(client);
      this.client = client;
      this.store = store;
      store.setScreen(this.screen);
      store.setBodyShown(this.bodyShown);
      store.setSpeechWanted(this.speech === 'on' || this.speech === 'asking' ? 'always' : 'never');
      await store.connect();
      if (!current()) return;
      this.link = 'open';
      this.openedAtMs = Date.now();
      this.playbackGeneration = store.snapshot().voicePlayback.resetGeneration;
      store.subscribe((stream) => { if (current()) this.follow(stream, store); });
      if (current()) store.readThreadHistory();
    } catch {
      lose();
    }
  }

  /** One step of the conversation. Taking a clip leads to the next step, so that comes last. */
  private follow(stream: HubStreamState, store: HubStreamStore): void {
    // A line that closes empties its stream, and lose() still has to know what was going on.
    if (stream.connection !== 'ready') return;
    const asked = this.stream.phase === 'responding';
    // A notice about one answer goes with the failure it tells of.
    if (this.stream.failure?.scope) this.notice = null;
    this.stream = stream;
    const answered = stream.messages.at(-1)?.role === 'assistant' || (stream.phase === 'listening' && !stream.liveUser);
    if (stream.liveAssistant || (asked && answered)) this.refused = false;
    if (stream.failure?.scope) this.notice = stream.failure.message;
    if (stream.voicePlayback.resetGeneration !== this.playbackGeneration) {
      this.playbackGeneration = stream.voicePlayback.resetGeneration;
      this.player.stop();
    }
    this.checkSpeech();
    this.publish();

    const { liveUser } = stream;
    if (liveUser && this.microphone === 'on' && this.phase() === 'speaking' && liveUser.id !== this.interruptedFor) {
      this.interruptedFor = liveUser.id;
      this.interrupt();
    }
    const clip = this.stream.voicePlayback.queue[0];
    if (!clip) return;
    if (this.speech !== 'off') this.player.play(clip);
    store.consumeVoiceUtterance(clip.id);
  }

  private interrupt(): void {
    // The line may close at this moment, and then nothing is left to stop.
    try { this.store?.interrupt(); } catch { /* reported by the store */ }
  }

  private checkSpeech(): void {
    if (this.link !== 'open' || this.speech === 'off' || this.speech === 'unavailable') return;
    if (this.stream.session?.eventCapabilities?.includes(COMPANION_UI_SPEECH_CAPABILITY)) {
      this.setSpeech('on');
      return;
    }
    this.speech = 'asking';
    this.speechTimer ??= setTimeout(() => {
      this.setSpeech('unavailable');
      this.store?.setSpeechWanted('never');
      this.publish();
    }, SPEECH_ANSWER_MS);
  }

  private setSpeech(speech: PresenceView['speech']): void {
    clearTimeout(this.speechTimer);
    this.speechTimer = undefined;
    this.speech = speech;
  }

  private mayListen(): boolean {
    return this.environment.microphoneSupported
      && Boolean(this.stream.session?.capabilities?.input?.includes('microphone_pcm'));
  }

  private async stopMicrophone(notice: string | null = null): Promise<void> {
    const released = this.releaseMicrophone();
    this.notice = notice;
    this.publish();
    await released;
  }

  private async releaseMicrophone(): Promise<void> {
    const { capture } = this;
    this.capture = null;
    this.microphone = 'off';
    this.interruptedFor = null;
    await Promise.allSettled([capture?.stop(), this.wakeLock.release()]);
  }

  /**
   * The line is gone, and the pause before another try grows. A denial is final only when the next
   * line is denied as well: the first one may have met a session that had just been renewed.
   */
  private lose(denied: boolean): void {
    const last = this.stream.messages.at(-1);
    const returned = denied && this.phase() === 'thinking' && last?.role === 'user' ? last.content : null;
    const wasListening = this.capture !== null;
    const held = this.link === 'open' && Date.now() - this.openedAtMs >= HELD_MS;
    this.release();
    if (denied && this.refused) {
      this.end('no_permission', returned);
      return;
    }
    this.refused ||= denied;
    if (held) this.failures = 0;
    const pause = Math.min(RETRY_LAST_MS, RETRY_FIRST_MS * 2 ** this.failures);
    this.failures += 1;
    this.link = 'lost';
    if (wasListening) this.notice = 'The connection was renewed or lost, and the microphone is off. Turn it on to go on talking.';
    if (returned !== null) this.notice = 'Your message did not go through. You can send it again.';
    this.retryTimer = setTimeout(() => { void this.connect(); }, pause);
    this.publish(returned);
  }

  private end(link: 'signed_out' | 'no_permission', returned: string | null = null): void {
    this.link = link;
    this.notice = null;
    this.publish(returned);
  }

  /** Lets go of the connection and of everything that hears or plays through it. */
  private release(): void {
    this.epoch += 1;
    clearTimeout(this.retryTimer);
    clearTimeout(this.speechTimer);
    this.speechTimer = undefined;
    void this.releaseMicrophone();
    this.player.stop();
    const { store } = this;
    this.store = null;
    this.client = null;
    this.stream = createInitialHubStreamState();
    store?.destroy();
    store?.disconnect();
  }

  private phase(): PresencePhase {
    return phaseOf({
      link: this.link, stream: this.stream, speaking: this.speaking, hearing: this.microphone === 'on',
    });
  }

  private publish(returned: string | null = null): void {
    const phase = this.phase();
    // Somebody is talking or waiting for an answer: not the moment for any page to replace the session.
    markConversation(this.microphone !== 'off' || phase === 'thinking' || phase === 'speaking');
    const subtitle = subtitleOf(this.stream, this.speaking, this.lastSpokeAtMs);
    clearTimeout(this.subtitleTimer);
    if (subtitle?.untilMs) this.subtitleTimer = setTimeout(() => { this.publish(); }, subtitle.untilMs - Date.now());
    this.onChange({
      phase,
      movements: this.link === 'open' ? this.stream.movements : [],
      picks: { backdrop: this.stream.chosenBackdrop, light: this.stream.chosenLight },
      heard: heardOf(this.stream, phase),
      subtitle: subtitle?.text ?? null,
      said: this.stream.messages.length + (this.stream.liveAssistant ? 1 : 0),
      microphone: this.link === 'open' && !this.mayListen() ? 'unavailable' : this.microphone,
      speech: this.speech,
      voice: this.player.analyser,
      canStop: phase === 'speaking' || phase === 'thinking',
      notice: this.notice,
      returned,
    });
  }
}
