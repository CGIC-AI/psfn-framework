import { useCallback, useEffect, useRef, useState } from 'react';
import type { CompanionSightSource, CompanionView } from '../../../src/shared/contracts/companion-sight.js';
import { isLoud, stillOf } from '../lib/sight.js';
import { HOLD_MS } from './use-browser-microphone.js';

export type SightKind = 'desktop' | 'camera';

interface Feed {
  readonly source: CompanionSightSource;
  readonly stream: MediaStream;
}

type Feeds = Readonly<Partial<Record<SightKind, Feed>>>;

const end = (feed: Feed | undefined): void => { feed?.stream.getTracks().forEach((track) => { track.stop(); }); };

/**
 * What the person lets her see: their desktop, a camera, or both. It goes on
 * only at a press, and is in sight on the page as long as it is on. Pictures
 * leave it one by one, when `share` is called. Without a connection it
 * goes off after a minute, like the microphone.
 */
export function useSight(connected: boolean, send: (views: readonly CompanionView[]) => boolean, glasses = false) {
  const [delivery, setDelivery] = useState<string | null>(null);
  const lastVoice = useRef(0);
  const nextPicture = useRef(0);
  const lastAttempt = useRef(0);
  const [requesting, setRequesting] = useState(false);
  const [feeds, setFeeds] = useState<Feeds>({});
  const [problem, setProblem] = useState<string | null>(null);
  const feedsRef = useRef(feeds);
  const videosRef = useRef(new Map<SightKind, HTMLVideoElement>());
  /** A choice that is overtaken, by another or by switching everything off, must not come on later. */
  const attemptRef = useRef(0);
  const sendRef = useRef(send);
  sendRef.current = send;
  useEffect(() => {
    if (!delivery) return;
    const timer = window.setTimeout(() => setDelivery(null), 2_500);
    return () => window.clearTimeout(timer);
  }, [delivery]);
  const devices: Partial<MediaDevices> | undefined = navigator.mediaDevices;
  const touch = window.matchMedia?.('(pointer: coarse)').matches ?? false;

  const replace = useCallback((kind: SightKind, feed: Feed | undefined) => {
    const { [kind]: before, ...others } = feedsRef.current;
    end(before);
    feedsRef.current = feed ? { ...others, [kind]: feed } : others;
    setFeeds(feedsRef.current);
    setDelivery(null);
    nextPicture.current = 0;
    lastAttempt.current = 0;
    if (before) sendRef.current([]);
  }, []);

  const stop = useCallback((kind?: SightKind) => {
    attemptRef.current += 1;
    setRequesting(false);
    setProblem(null);
    for (const each of kind ? [kind] : ['desktop', 'camera'] as const) {
      if (feedsRef.current[each]) replace(each, undefined);
    }
  }, [replace]);

  useEffect(() => () => {
    attemptRef.current += 1;
    Object.values(feedsRef.current).forEach(end);
    feedsRef.current = {};
  }, []);

  useEffect(() => {
    if (connected) return undefined;
    const timer = window.setTimeout(() => { stop(); }, HOLD_MS);
    return () => { window.clearTimeout(timer); };
  }, [connected, stop]);

  const open = useCallback(async (kind: SightKind, source: CompanionSightSource, ask: () => Promise<MediaStream>) => {
    const attempt = ++attemptRef.current;
    setProblem(null);
    setRequesting(true);
    try {
      const stream = await ask();
      const feed: Feed = { source, stream };
      if (attemptRef.current !== attempt) { end(feed); return; }
      // The browser has a way of its own to end it.
      stream.getVideoTracks()[0]?.addEventListener('ended', () => {
        if (feedsRef.current[kind] !== feed) return;
        replace(kind, undefined);
        if (glasses) setProblem('Camera stopped. Start it again to share pictures.');
      });
      replace(kind, feed);
    } catch (error) {
      if (attemptRef.current !== attempt) return;
      // The one before it was closed to make room.
      if (kind === 'camera') replace(kind, undefined);
      const refused = error instanceof DOMException && error.name === 'NotAllowedError';
      // Closing the browser's own question about the desktop is an answer, not a problem.
      if (kind === 'desktop' && refused) return;
      if (glasses) {
        const busy = error instanceof DOMException && error.name === 'NotReadableError';
        setProblem(refused ? 'Camera blocked. Check permissions or use Message.'
          : busy ? 'Camera busy. Close other captures or use Message.' : 'Camera unavailable. Check Developer Mode or use Message.');
        return;
      }
      setProblem(kind === 'desktop' ? 'Your screen could not be shared.'
        : refused ? 'The camera is not allowed for this page. You can change that in your browser.'
          : 'The camera could not be opened. Another app may be using it.');
    } finally {
      if (attemptRef.current === attempt) setRequesting(false);
    }
  }, [glasses, replace]);

  const openCamera = useCallback(async (source: 'front_camera' | 'back_camera') => {
    // Many phones can open only one of their cameras at a time.
    end(feedsRef.current.camera);
    await open('camera', source, async () => await navigator.mediaDevices.getUserMedia({
      video: { facingMode: source === 'front_camera' ? 'user' : 'environment', width: { ideal: 1_280 }, height: { ideal: 720 } },
    }));
  }, [open]);

  const toggle = useCallback((kind: SightKind) => {
    if (feedsRef.current[kind]) stop(kind);
    else if (glasses) {
      if (kind === 'camera') void open('camera', 'back_camera', () => navigator.mediaDevices.getUserMedia({ video: true }));
    } else if (kind === 'camera') void openCamera('front_camera');
    else void open('desktop', 'desktop', async () => await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 5 }, audio: false }));
  }, [glasses, open, openCamera, stop]);

  const flip = useCallback(() => {
    void openCamera(feedsRef.current.camera?.source === 'back_camera' ? 'front_camera' : 'back_camera');
  }, [openCamera]);

  const attach = useCallback((kind: SightKind, video: HTMLVideoElement | null) => {
    if (video) videosRef.current.set(kind, video);
    else videosRef.current.delete(kind);
  }, []);

  /** Do not let a previous frame stand in for a picture that could not be sent. */
  const share = useCallback((): boolean => {
    const views: CompanionView[] = [];
    for (const kind of ['desktop', 'camera'] as const) {
      const feed = feedsRef.current[kind];
      if (!feed) continue;
      const video = videosRef.current.get(kind);
      const track = feed.stream.getVideoTracks()[0];
      if (video?.paused && !document.hidden) void video.play()?.catch(() => {});
      const jpegBase64 = video && !video.paused && track && track.readyState !== 'ended' && !track.muted
        ? stillOf(video, feed.source, glasses ? 131_072 : undefined) : null;
      if (!jpegBase64) {
        sendRef.current([]);
        setDelivery('No picture. Check the preview and retry.');
        return false;
      }
      views.push({ source: feed.source, jpegBase64 });
    }
    if (!views.length) return true;
    if (!sendRef.current(views)) {
      sendRef.current([]);
      setDelivery('Picture not sent. Try again.');
      return false;
    }
    setDelivery('Picture queued');
    return true;
  }, [glasses]);

  // Take a fresh frame at the start of speech, even for a quick follow-up.
  // A partial transcript also covers quiet speech below the local volume gate.
  const lookWhileSpeaking = useCallback((pcm?: Uint8Array) => {
    if (!feedsRef.current.camera && !feedsRef.current.desktop) return;
    if (pcm && !isLoud(pcm)) return;
    const now = Date.now();
    if (now - lastVoice.current > 750) nextPicture.current = 0;
    lastVoice.current = now;
    if (now < nextPicture.current || now - lastAttempt.current < 250) return;
    lastAttempt.current = now;
    if (share()) nextPicture.current = now + 5_000;
  }, [share]);

  return {
    feeds,
    requesting,
    problem,
    /** A phone has no desktop to share. */
    choices: [
      ...(devices?.getDisplayMedia && !touch && !glasses ? ['desktop' as const] : []),
      ...(devices?.getUserMedia ? ['camera' as const] : []),
    ] satisfies SightKind[] as readonly SightKind[],
    canFlip: touch && !glasses,
    toggle,
    flip,
    stop,
    attach,
    share,
    delivery,
    lookWhileSpeaking,
  };
}

export type SightController = ReturnType<typeof useSight>;
