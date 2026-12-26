import { useCallback, useEffect, useRef, useState } from 'react';
import type { CompanionSightSource, CompanionView } from '../../../src/shared/contracts/companion-sight.js';
import { stillOf } from '../lib/sight.js';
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
 * leave it one by one, when `views` is asked for them. Without a connection it
 * goes off after a minute, like the microphone.
 */
export function useSight(connected: boolean, onStopped: () => void, glasses = false) {
  const [requesting, setRequesting] = useState(false);
  const [feeds, setFeeds] = useState<Feeds>({});
  const [problem, setProblem] = useState<string | null>(null);
  const feedsRef = useRef(feeds);
  const videosRef = useRef(new Map<SightKind, HTMLVideoElement>());
  /** A choice that is overtaken, by another or by switching everything off, must not come on later. */
  const attemptRef = useRef(0);
  const onStoppedRef = useRef(onStopped);
  onStoppedRef.current = onStopped;
  const devices: Partial<MediaDevices> | undefined = navigator.mediaDevices;
  const touch = window.matchMedia?.('(pointer: coarse)').matches ?? false;

  const replace = useCallback((kind: SightKind, feed: Feed | undefined) => {
    const { [kind]: before, ...others } = feedsRef.current;
    end(before);
    feedsRef.current = feed ? { ...others, [kind]: feed } : others;
    setFeeds(feedsRef.current);
    if (before && !feed) onStoppedRef.current();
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
        if (feedsRef.current[kind] === feed) replace(kind, undefined);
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
        setProblem(refused ? 'Camera blocked. Check permissions or use Message.' : 'Camera unavailable. Check Developer Mode or use Message.');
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

  /** One still picture of everything that is on. */
  const views = useCallback((): CompanionView[] => (['desktop', 'camera'] as const).flatMap((kind) => {
    const feed = feedsRef.current[kind];
    const video = videosRef.current.get(kind);
    const jpegBase64 = feed && video ? stillOf(video, feed.source) : null;
    return feed && jpegBase64 ? [{ source: feed.source, jpegBase64 }] : [];
  }), []);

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
    views,
  };
}

export type SightController = ReturnType<typeof useSight>;
