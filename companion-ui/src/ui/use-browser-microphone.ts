import { useCallback, useEffect, useRef, useState } from 'react';
import { PcmAudioNotUnderstoodError, type PcmAudioStreamPort } from '../lib/api/pcm-audio.js';
import {
  BrowserMicrophoneCapture,
  browserMicrophoneSupported,
  describeMicrophoneFailure,
  ScreenWakeLockController,
} from '../lib/audio/browser-microphone.js';

export type BrowserMicrophoneState = Readonly<{
  phase: 'unsupported' | 'idle' | 'requesting' | 'active' | 'error';
  detail: string;
  handsFree: boolean;
  wakeLockHeld: boolean;
}>;

export function shouldInterruptForMicrophoneSpeech(input: {
  readonly captureActive: boolean;
  readonly companionTalking: boolean;
  readonly liveUserId: string | null;
  readonly lastInterruptedLiveUserId: string | null;
}): boolean {
  return input.captureActive
    && input.companionTalking
    && input.liveUserId !== null
    && input.liveUserId !== input.lastInterruptedLiveUserId;
}

interface CaptureLike {
  startFromUserGesture(): Promise<void>;
  hold(): boolean;
  pause(): Promise<boolean>;
  resume(): Promise<boolean>;
  stop(): Promise<void>;
}

interface WakeLockLike {
  supported(): boolean;
  acquire(): Promise<void>;
  release(): Promise<void>;
}

const IDLE_MICROPHONE_STATE: BrowserMicrophoneState = {
  phase: 'idle',
  detail: 'Microphone is off.',
  handsFree: false,
  wakeLockHeld: false,
};

const failedState = (detail: string): BrowserMicrophoneState => ({ ...IDLE_MICROPHONE_STATE, phase: 'error', detail });

/** How long a microphone or a camera waits for its connection. After that nobody expects it to be on. */
export const HOLD_MS = 60_000;

export function useBrowserMicrophone(
  relay: PcmAudioStreamPort,
  options: {
    readonly supported?: boolean;
    readonly createCapture?: (onFailure: (error: Error) => void) => CaptureLike;
    readonly createWakeLock?: () => WakeLockLike;
  } = {},
) {
  const supported = options.supported ?? browserMicrophoneSupported();
  const [state, setState] = useState<BrowserMicrophoneState>(() => supported
    ? IDLE_MICROPHONE_STATE
    : {
        phase: 'unsupported',
        detail: 'This browser cannot capture 16 kHz microphone audio. Continue in the text composer.',
        handsFree: false,
        wakeLockHeld: false,
      });
  const captureRef = useRef<CaptureLike | null>(null);
  const wakeLockRef = useRef<WakeLockLike | null>(null);
  const attemptRef = useRef(0);
  const holdTimerRef = useRef<number | undefined>(undefined);
  /** What to say again when a held microphone goes on. */
  const listeningRef = useRef('');
  const relayRef = useRef(relay);
  relayRef.current = relay;
  const createCaptureRef = useRef(options.createCapture);
  createCaptureRef.current = options.createCapture;
  const createWakeLockRef = useRef(options.createWakeLock);
  createWakeLockRef.current = options.createWakeLock;

  const endHold = useCallback(() => {
    window.clearTimeout(holdTimerRef.current);
    holdTimerRef.current = undefined;
  }, []);

  const stop = useCallback(async () => {
    const attempt = ++attemptRef.current;
    endHold();
    const capture = captureRef.current;
    const wakeLock = wakeLockRef.current;
    captureRef.current = null;
    wakeLockRef.current = null;
    if (supported) setState(IDLE_MICROPHONE_STATE);
    // It is off at once. What was said last is still being written down.
    const [stopped] = await Promise.allSettled([capture?.stop(), wakeLock?.release()]);
    if (stopped.status === 'rejected' && stopped.reason instanceof PcmAudioNotUnderstoodError
      && attemptRef.current === attempt) setState(failedState(describeMicrophoneFailure(stopped.reason)));
  }, [supported]);

  /** Keeps a microphone that is on through the loss of its connection, for up to a minute. */
  const hold = useCallback(() => {
    if (!captureRef.current?.hold()) return;
    setState(current => ({ ...current, detail: 'The connection was lost. The microphone goes on when it is back.' }));
    // Lost once more while it waits: that starts no new minute.
    holdTimerRef.current ??= window.setTimeout(() => {
      void stop();
      setState(failedState('The connection was gone for a minute, so the microphone is off. Switch it on to go on talking.'));
    }, HOLD_MS);
  }, [stop]);

  /**
   * Has what was said so far written down, before the page gives up its connection. The microphone stays on.
   * True when it now waits for `resume`.
   */
  const pause = useCallback(async () => await captureRef.current?.pause() ?? false, []);

  /** Lets a held microphone listen on the connection that is there now. */
  const resume = useCallback(async () => {
    const capture = captureRef.current;
    try {
      if (!await capture?.resume()) return;
      endHold();
      setState(current => ({ ...current, detail: listeningRef.current }));
    } catch (error) {
      if (captureRef.current !== capture) return;
      void stop();
      setState(failedState(describeMicrophoneFailure(error)));
    }
  }, [stop]);

  const startFromUserGesture = useCallback(async ({ handsFree = false } = {}) => {
    if (!supported || captureRef.current) return;
    const attempt = ++attemptRef.current;
    setState({
      phase: 'requesting',
      detail: 'Requesting microphone permission…',
      handsFree,
      wakeLockHeld: false,
    });
    let capture: CaptureLike | null = null;
    const onFailure = (error: Error) => {
      if (!capture || attemptRef.current !== attempt || captureRef.current !== capture) return;
      captureRef.current = null;
      endHold();
      const wakeLock = wakeLockRef.current;
      wakeLockRef.current = null;
      void wakeLock?.release();
      setState(failedState(describeMicrophoneFailure(error)));
    };
    capture = createCaptureRef.current?.(onFailure)
      ?? new BrowserMicrophoneCapture(relayRef.current, { onFailure });
    captureRef.current = capture;
    try {
      await capture.startFromUserGesture();
      if (attemptRef.current !== attempt || captureRef.current !== capture) {
        await capture.stop();
        return;
      }
      let wakeLockHeld = false;
      let wakeLockWarning = '';
      if (handsFree) {
        const wakeLock = createWakeLockRef.current?.() ?? new ScreenWakeLockController();
        wakeLockRef.current = wakeLock;
        if (wakeLock.supported()) {
          try {
            await wakeLock.acquire();
            wakeLockHeld = true;
          } catch {
            wakeLockWarning = ' Screen wake lock failed; keep this screen awake manually.';
          }
        } else {
          wakeLockWarning = ' Screen wake lock is unavailable; keep this screen awake manually.';
        }
      }
      if (attemptRef.current !== attempt || captureRef.current !== capture) {
        await Promise.allSettled([capture.stop(), wakeLockRef.current?.release()]);
        return;
      }
      listeningRef.current = handsFree
        ? `Hands-free microphone is listening.${wakeLockWarning}`
        : 'Microphone capture is active.';
      setState({ phase: 'active', detail: listeningRef.current, handsFree, wakeLockHeld });
    } catch (error) {
      if (attemptRef.current !== attempt) return;
      captureRef.current = null;
      const wakeLock = wakeLockRef.current;
      wakeLockRef.current = null;
      await wakeLock?.release().catch(() => undefined);
      setState(failedState(describeMicrophoneFailure(error)));
    }
  }, [supported]);

  useEffect(() => () => {
    attemptRef.current += 1;
    window.clearTimeout(holdTimerRef.current);
    captureRef.current?.stop().catch(() => undefined);
    void wakeLockRef.current?.release();
    captureRef.current = null;
    wakeLockRef.current = null;
  }, []);

  return { state, startFromUserGesture, hold, pause, resume, stop, supported } as const;
}
