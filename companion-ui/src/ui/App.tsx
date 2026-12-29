import {
  Menu,
  Heart,
  Settings,
  Users,
  Wifi,
  WifiOff,
} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { CompanionGatewayClient } from '../lib/api/gateway-client.js';
import {
  hasPendingApprovalExpiry,
  mergeFleetApprovals,
  routeFleetApprovalDecision,
} from '../lib/fleet-approval-routing.js';
import { splitApprovals } from '../lib/approvals.js';
import { deriveArtifactShelfState } from '../lib/artifacts.js';
import type { PcmAudioStream } from '../lib/api/pcm-audio.js';
import { FleetSessionClient } from '../lib/fleet-session.js';
import { markConversation } from '../lib/fleet-session-renewal.js';
import { fullScreen } from '../lib/full-screen.js';
import { readStartView, rememberView } from '../lib/start-view.js';
import {
  getServiceWorkerUpdateReady,
  subscribeToServiceWorkerUpdates,
} from '../lib/service-worker-updates.js';
import {
  createInitialHubStreamState,
  HubStreamStore,
  type HubStreamState,
} from '../lib/stream/hub-stream.js';
import { deriveOperationalTraces } from '../lib/traces.js';
import { useSpriteManifest } from '../lib/sprites/use-sprite-manifest.js';
import type { DeviceLocationSample } from '../lib/geolocation.js';
import { SightTiles } from './sight-view.js';
import { useSight, type SightKind } from './use-sight.js';
import { useDeviceLocation } from './use-device-location.js';
import { ActivityDrawer, traceMatchesFilter } from './activity-drawer.js';
import { AvatarView } from './avatar-view.js';
import { CompanionSelectorPage } from './companion-selector.js';
import { CompanionSprite, deriveSpriteState } from './companion-sprite.js';
import {
  CompanionViewLayout,
  type CompanionView,
} from './companion-view-layout.js';
import { DisplayHud } from './display-hud.js';
import { Composer } from './composer.js';
import type { CompanionUpload } from '../../../src/shared/contracts/companion-attachments.js';
import { useComposerController } from './composer-controller.js';
import {
  HUD_PATH,
  readCompanionUiRuntimeConfig,
  resolveCompanionUiWebSocketUrl,
  type CompanionUiRuntimeConfig,
} from './config.js';
import { ToastLayer } from './context-layers.js';
import { FullScreenButton } from './full-screen.js';
import { OverlayFrame } from './overlay-drawer.js';
import {
  describeLocationNotice,
  SettingsDrawer,
} from './settings-drawer.js';
import { ThreadView } from './thread-view.js';
import { describeScreen, FIRST_SCENE, isBright, type StageFraming } from '../lib/embodiment/scene.js';
import type { ActivityFilter, OverlayDrawer } from './types.js';
import { NoCompanionError, useFleetRouting } from './use-fleet-routing.js';
import { useBrowserMicrophone } from './use-browser-microphone.js';
import { useVoicePlayback } from './use-voice-playback.js';
import { useZ02Link } from './use-z02-link.js';
import { WishlistDrawer } from './wishlist-drawer.js';
import { useCompanionTouch } from './use-companion-touch.js';
import { useCompanionDisplay } from './use-companion-display.js';
import { CompanionThreadMemory } from '../lib/stream/companion-thread-memory.js';
import { useCompanionAvatar } from './use-companion-avatar.js';
import { PresencePanel, presenceOf, turnOf } from './presence-panel.js';
import { getConnectionTone, presentAccess, websocketPath, type AccessState } from './companion-access.js';

export function App({ onAccessSettled }: {
  /** Called once the page knows whether it has a session, and has renewed the one it has. */
  onAccessSettled?: () => void;
}) {
  const hud = window.location.pathname === HUD_PATH;
  const [runtime, setRuntime] = useState<CompanionUiRuntimeConfig | null>(null);
  const [access, setAccess] = useState<AccessState>({ state: 'loading' });
  const [configError, setConfigError] = useState<string | null>(null);
  const [streamState, setStreamState] = useState<HubStreamState>(() => createInitialHubStreamState());
  const [connecting, setConnecting] = useState(false);
  const [overlay, setOverlay] = useState<OverlayDrawer>(null);
  const [activityFilter, setActivityFilter] = useState<ActivityFilter>('all');
  const [spriteAnimations, setSpriteAnimations] = useState(true);
  const [activeView, setActiveView] = useState<CompanionView>(readStartView);
  const [locationEnabled, setLocationEnabled] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const updateReady = useSyncExternalStore(
    subscribeToServiceWorkerUpdates,
    getServiceWorkerUpdateReady,
    () => false,
  );
  const shellRef = useRef<HTMLElement>(null);
  const fleetSessionRef = useRef<FleetSessionClient | null>(null);
  const storeRef = useRef<HubStreamStore | null>(null);
  const threadMemoryRef = useRef(new CompanionThreadMemory());
  const browserMicStoreRef = useRef<HubStreamStore | null>(null);
  const z02AudioStoreRef = useRef<HubStreamStore | null>(null);
  const reconnectTimerRef = useRef<number | null>(null);
  const reconnectAttemptRef = useRef(0);
  const authorityEpochRef = useRef(0);
  const authorityChecksRef = useRef(0);
  const displayStateBindingRef = useRef<string | null>(null);
  const manualDisconnectRef = useRef(false);
  /** Who switched the microphone on, and to talk to whom. */
  const microphoneForRef = useRef<{ person: string | null; companionId: string | null } | null>(null);
  /** The same for what she is shown. */
  const sightForRef = useRef<{ person: string | null; companionId: string | null } | null>(null);
  const [roomActive, setRoomActive] = useState(false);
  const sight = useSight(streamState.connection === 'ready', views => storeRef.current?.showViews(views) ?? false, hud);
  const { lookWhileSpeaking } = sight;
  const liveWords = streamState.liveUser?.content;
  useEffect(() => {
    if (liveWords) lookWhileSpeaking();
  }, [liveWords, lookWhileSpeaking]);
  const browserAudioRelay = useMemo(() => ({
    async start(former?: string): Promise<PcmAudioStream> {
      const store = storeRef.current;
      if (!store) throw new Error('Companion is not connected');
      const stream = await store.startPcmAudioStream(former);
      browserMicStoreRef.current = store;
      return stream;
    },
    write(pcm: Uint8Array): Promise<void> {
      const store = browserMicStoreRef.current;
      if (!store) throw new Error('Companion microphone stream is not ready');
      lookWhileSpeaking(pcm);
      return store.sendPcmAudio(pcm);
    },
    async stop(): Promise<void> {
      const store = browserMicStoreRef.current;
      browserMicStoreRef.current = null;
      await store?.stopPcmAudioStream();
    },
  }), [lookWhileSpeaking]);
  const browserMic = useBrowserMicrophone(browserAudioRelay);
  const captureAuthorized = browserMic.supported
    && access.state === 'signed_in'
    && streamState.connection === 'ready'
    && Boolean(streamState.session?.capabilities?.input?.includes('microphone_pcm'))
    && Boolean(streamState.session?.capabilities?.input?.includes('final_transcript'));
  const fleet = useFleetRouting({
    accessState: access.state,
    connect,
    reconnect,
    renewSession,
    reportError: setConfigError,
    verifyAccount,
  });
  const composer = useComposerController(`${fleet.activeCompanionId ?? 'none'}:${streamState.session?.activeShardId ?? 'companion'}`);
  const spriteHud = hud && document.querySelector('meta[name="hud-avatar"]')?.getAttribute('content') === 'sprite';
  const deviceOwner = access.state === 'signed_in' ? access.displayStateBinding : access.state === 'signed_out' ? null : undefined;
  const ownAvatar = useCompanionAvatar(
    access.state === 'signed_in' && !spriteHud ? fleet.activeCompanionId : null,
    streamState.connection === 'ready',
    deviceOwner,
  );
  const display = useCompanionDisplay(
    fleet.activeCompanionId,
    ownAvatar.state === 'ready',
    deviceOwner,
  );
  const spriteEnabled = display.mode === 'sprite';
  const spriteManifest = useSpriteManifest(!hud && spriteEnabled && !display.spritePack);
  const selectedSpriteManifest = display.spritePack?.manifest
    ?? (spriteManifest.state === 'ready' ? spriteManifest.manifest : null);
  const canSend = access.state === 'signed_in'
    && streamState.connection === 'ready' && !connecting;
  useEffect(() => {
    threadMemoryRef.current.retain(fleet.roster.map(companion => companion.companionId));
  }, [fleet.roster]);
  useEffect(() => { composer.resetInteraction(); }, [fleet.activeCompanionId]);
  const touch = useCompanionTouch(storeRef.current, canSend);
  const z02AudioRelay = useMemo(() => ({
    async start(): Promise<void> {
      const store = storeRef.current;
      if (!store) throw new Error('Companion is not connected');
      await store.startPcmAudioStream();
      z02AudioStoreRef.current = store;
    },
    write(pcm: Uint8Array): Promise<void> {
      const store = z02AudioStoreRef.current;
      if (!store) throw new Error('Companion audio stream is not ready');
      lookWhileSpeaking(pcm);
      return store.sendPcmAudio(pcm);
    },
    async stop(): Promise<void> {
      const store = z02AudioStoreRef.current;
      z02AudioStoreRef.current = null;
      await store?.stopPcmAudioStream();
    },
  }), [lookWhileSpeaking]);
  const z02Link = useZ02Link(undefined, { audioRelay: z02AudioRelay });
  const voicePlayback = useVoicePlayback(streamState.voicePlayback, storeRef.current, display.readAloud);
  const mouthOpen = voicePlayback.mouthOpen;
  const speaks = access.state === 'signed_in' && streamState.voicePlayback.supported;
  const presence = presenceOf({
    access: access.state,
    connecting,
    hearing: browserMic.state.phase === 'active',
    speaking: voicePlayback.active,
    playing: voicePlayback.playing,
    stream: streamState,
  });
  const [bodyShown, setBodyShown] = useState(false);
  const [framing, setFraming] = useState<StageFraming>({ shot: FIRST_SCENE.shot, drawn: 'moving' });
  const { light } = display.scene;
  const backdrop = hud ? 'studio' : display.scene.backdrop;
  const figure = display.file ? 'file' : 'own';
  // While she can be seen here, her movements come to this page, and she knows how somebody sees them.
  useEffect(() => {
    storeRef.current?.setScreen(describeScreen({ ...framing, backdrop, light, figure }));
  }, [framing, backdrop, light, figure, streamState.connection]);
  useEffect(() => { storeRef.current?.setBodyShown(bodyShown); }, [bodyShown, streamState.connection]);
  const { chosenBackdrop, chosenLight } = streamState;
  useEffect(() => {
    if (!hud) display.follow({ backdrop: chosenBackdrop, light: chosenLight });
  }, [hud, display.follow, chosenBackdrop, chosenLight]);
  const readAloud = display.readAloud && voicePlayback.audible;
  useEffect(() => {
    storeRef.current?.setSpeechWanted(!voicePlayback.audible ? 'never' : readAloud ? 'always' : 'conversation');
  }, [readAloud, voicePlayback.audible, streamState.connection]);
  const body = {
    avatar: spriteHud ? null : display.file ?? ownAvatar.avatar,
    scene: display.scene,
    picture: display.picture,
    turn: turnOf(presence),
    movements: streamState.movements,
    voice: voicePlayback.analyser,
    onScene: display.setScene,
    onPicture: display.choosePicture,
    onShown: setBodyShown,
    onRoomActive: (active: boolean) => {
      if (active) sight.stop();
      setRoomActive(active);
    },
    onFramed: setFraming,
  };

  useEffect(() => {
    if (hud || activeView === 'avatar' || !browserMic.state.handsFree) return;
    void browserMic.stop();
  }, [hud, activeView, browserMic.state.handsFree, browserMic.stop]);

  // A dismissed glasses app must also cancel requests still in a permission prompt.
  useEffect(() => {
    if (!hud) return;
    const stop = () => { void browserMic.stop(); sight.stop(); };
    const check = () => { if (document.hidden) stop(); };
    if (!canSend) stop();
    document.addEventListener('visibilitychange', check);
    window.addEventListener('pagehide', stop);
    return () => {
      document.removeEventListener('visibilitychange', check);
      window.removeEventListener('pagehide', stop);
    };
  }, [hud, canSend, browserMic.stop, sight.stop]);

  const sendDeviceLocation = useCallback((sample: DeviceLocationSample) => {
    // Only ever reached when the transport can terminate coordinates at a hub
    // (canSendLocation). Raw lat/lon must never cross into PSFN.
    storeRef.current?.sendDeviceLocation(sample);
  }, []);
  const canSendLocation =
    streamState.connection === 'ready' && (storeRef.current?.canSendDeviceLocation() ?? false);
  const locationStatus = useDeviceLocation({
    enabled: locationEnabled,
    canSend: canSendLocation,
    send: sendDeviceLocation,
    hubStatus: streamState.deviceLocation?.status,
  });
  const locationNotice = describeLocationNotice(locationStatus);

  useEffect(() => {
    try {
      setRuntime(readCompanionUiRuntimeConfig());
      fleetSessionRef.current = new FleetSessionClient();
      void refreshAuthority(true);
    } catch (error) {
      setConfigError(error instanceof Error ? error.message : 'Companion UI configuration is invalid');
      setAccess({ state: 'offline' });
      onAccessSettled?.();
    }
    const onOffline = () => {
      goOffline('Offline shell: authentication and device authority are unavailable');
    };
    const onOnline = () => { void refreshAuthority(true); };
    window.addEventListener('offline', onOffline);
    window.addEventListener('online', onOnline);
    return () => {
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('online', onOnline);
      if (reconnectTimerRef.current !== null) window.clearTimeout(reconnectTimerRef.current);
      authorityEpochRef.current += 1;
      const store = storeRef.current;
      storeRef.current = null;
      store?.destroy();
      store?.disconnect();
    };
  }, []);

  // A link has done its work now. A reload follows what the person chooses from here on.
  useEffect(() => { if (!hud) rememberView(activeView); }, []);
  // A glasses shortcut may arrive before the roster, or while the app is already open.
  useEffect(() => {
    if (hud || access.state === 'loading') return;
    function openGlasses() {
      if (window.location.hash !== '#glasses') return;
      window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search);
      setOverlay('settings');
      document.querySelector('.glasses-settings')?.scrollIntoView?.({ block: 'start' });
    }
    openGlasses();
    window.addEventListener('hashchange', openGlasses);
    return () => window.removeEventListener('hashchange', openGlasses);
  }, [hud, access.state]);

  function chooseView(view: CompanionView) {
    setActiveView(view);
    rememberView(view);
  }

  useEffect(() => {
    if (overlay === null) return undefined;
    // A drawer belongs to the whole page.
    fullScreen.leave();
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') setOverlay(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [overlay]);

  // An unanswered status request leaves a new `offline` value, and so another try.
  const reconnectFrom = access.state === 'offline' ? access : access.state;
  useEffect(() => {
    const lost = access.state === 'offline'
      ? fleetSessionRef.current !== null
      : access.state === 'signed_in'
        && (streamState.connection === 'disconnected' || streamState.connection === 'failed');
    if (manualDisconnectRef.current || !navigator.onLine || !lost
      || reconnectTimerRef.current !== null) return undefined;
    const delay = Math.min(30_000, 500 * (2 ** reconnectAttemptRef.current));
    reconnectTimerRef.current = window.setTimeout(() => {
      reconnectTimerRef.current = null;
      reconnectAttemptRef.current += 1;
      void refreshAuthority(true);
    }, delay);
    return () => {
      if (reconnectTimerRef.current !== null) {
        window.clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
    };
  }, [reconnectFrom, streamState.connection]);

  const identityLabel = useMemo(
    () => fleet.roster.find(entry => entry.companionId === fleet.activeCompanionId)?.displayName
      ?? streamState.session?.identity?.companion?.name ?? 'PSFN Companion UI',
    [fleet.activeCompanionId, fleet.roster, streamState.session?.identity?.companion?.name],
  );
  const accessPresentation = useMemo(() => presentAccess(access), [access]);
  const hasPendingExpiry = useMemo(
    () => hasPendingApprovalExpiry(
      streamState,
      access.state === 'signed_in' ? fleet.approvals : [],
    ),
    [access.state, fleet.approvals, streamState],
  );

  useEffect(() => {
    if (!hasPendingExpiry) return undefined;
    const interval = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(interval);
  }, [hasPendingExpiry]);

  const traces = useMemo(() => deriveOperationalTraces(streamState), [streamState]);
  const filteredTraces = useMemo(
    () => traces.filter(trace => traceMatchesFilter(trace, activityFilter)),
    [activityFilter, traces],
  );
  const approvals = useMemo(
    () => mergeFleetApprovals(
      streamState,
      access.state === 'signed_in' ? fleet.approvals : [],
      now,
      access.state === 'signed_in' ? fleet.approvalHistory : [],
    ),
    [access.state, fleet.approvalHistory, fleet.approvals, now, streamState],
  );
  const { here: approvalsHere, elsewhere: approvalsElsewhere } = useMemo(
    () => splitApprovals(approvals, fleet.activeCompanionId, fleet.roster),
    [approvals, fleet.activeCompanionId, fleet.roster],
  );
  const artifacts = useMemo(
    () => deriveArtifactShelfState(streamState, fleet.activeCompanionId),
    [fleet.activeCompanionId, streamState],
  );
  const connectionTone = getConnectionTone(streamState.connection, connecting);
  const spriteState = deriveSpriteState(streamState, traces, browserMic.state.phase === 'active', connecting);
  const microphoneNotice = ['requesting', 'active', 'error'].includes(browserMic.state.phase) ? browserMic.state.detail : null;
  const latestToolActivity = streamState.toolActivity.at(-1) ?? null;
  const voiceStopActive = voicePlayback.active;
  const generationStopActive = Boolean(streamState.session?.capabilities?.control?.includes('interrupt'))
    && (Boolean(streamState.liveAssistant)
      || (z02Link.state.phase === 'linked' && streamState.phase === 'responding'));

  async function refreshAuthority(connectWhenAllowed: boolean) {
    let authorityEpoch = authorityEpochRef.current + 1;
    authorityEpochRef.current = authorityEpoch;
    const fleetSession = fleetSessionRef.current;
    if (!fleetSession || !navigator.onLine) {
      goOffline();
      return;
    }
    authorityChecksRef.current += 1;
    try {
      const status = await fleetSession.readStatus();
      if (authorityEpoch !== authorityEpochRef.current) return;
      if (status.state === 'signed_in') {
        if (displayStateBindingRef.current !== null
          && displayStateBindingRef.current !== status.displayStateBinding) {
          clearHumanScopedState();
          authorityEpoch = authorityEpochRef.current;
        }
        displayStateBindingRef.current = status.displayStateBinding;
        if (microphoneForRef.current?.person !== status.displayStateBinding) void browserMic.stop();
        if (sightForRef.current?.person !== status.displayStateBinding) sight.stop();
      }
      setAccess(status);
      setConfigError(null);
      if (status.state === 'signed_out') {
        clearHumanScopedState();
      } else {
        await fleet.load(
          status,
          authorityEpoch,
          () => authorityEpoch === authorityEpochRef.current,
          connectWhenAllowed,
        );
      }
    } catch (error) {
      if (authorityEpoch !== authorityEpochRef.current) return;
      if (error instanceof NoCompanionError) {
        // Nothing waits, and nothing that was heard is kept, for somebody who has lost access.
        void browserMic.stop();
        sight.stop();
      }
      const message = error instanceof Error ? error.message : 'Cluster session status failed';
      // Trying again from offline must not close what the person has opened since.
      if (access.state !== 'offline' || displayStateBindingRef.current !== null) goOffline(message);
      else {
        setAccess({ state: 'offline' });
        setConfigError(message);
      }
    } finally {
      // A check that a newer one has overtaken ends early, and the newer one may still renew.
      authorityChecksRef.current -= 1;
      if (authorityChecksRef.current === 0) onAccessSettled?.();
    }
  }

  /** Nobody can say who may see this page. A microphone, screen or camera that is on waits, unsent, for the person who switched it on. */
  function goOffline(message?: string) {
    clearHumanScopedState(true);
    setAccess({ state: 'offline' });
    if (message) setConfigError(message);
  }

  async function verifyAccount(): Promise<boolean> {
    const epoch = authorityEpochRef.current;
    try {
      const status = await fleetSessionRef.current?.readStatus();
      if (epoch !== authorityEpochRef.current) return false;
      if (status?.state === 'signed_in'
        && status.displayStateBinding === displayStateBindingRef.current) return true;
      clearHumanScopedState();
      setAccess({ state: 'loading' });
      await refreshAuthority(true);
    } catch (error) {
      if (epoch !== authorityEpochRef.current) return false;
      goOffline(error instanceof Error ? error.message : 'Account continuity could not be checked');
    }
    return false;
  }

  async function connect(
    path = websocketPath(access),
    expectedAuthorityEpoch?: number,
  ): Promise<boolean> {
    if (!path) return false;
    const authorityEpoch = expectedAuthorityEpoch ?? authorityEpochRef.current + 1;
    if (expectedAuthorityEpoch === undefined) authorityEpochRef.current = authorityEpoch;
    if (authorityEpoch !== authorityEpochRef.current) return false;
    manualDisconnectRef.current = false;
    const companionId = path.split('/')[3]!;
    const isForHere = (switchedOnFor: { person: string | null; companionId: string | null } | null): boolean =>
      switchedOnFor?.companionId === companionId
      && switchedOnFor.person !== null && switchedOnFor.person === displayStateBindingRef.current;
    releaseInputs(isForHere(microphoneForRef.current));
    if (hud || !isForHere(sightForRef.current)) sight.stop();
    setConnecting(true);
    setStreamState(createInitialHubStreamState());
    const oldStore = storeRef.current;
    storeRef.current = null;
    oldStore?.destroy();
    oldStore?.disconnect();
    const client = new CompanionGatewayClient({
      hud,
      url: resolveCompanionUiWebSocketUrl(path),
      onAuthorityLost: () => {
        if (storeRef.current !== store) return;
        // The reconnect effect asks again who is signed in. Until then the same
        // person keeps thread and draft, and refreshAuthority clears them for
        // anybody else. Without a known person nothing is kept.
        if (displayStateBindingRef.current === null) clearHumanScopedState();
        else releaseInputs(true);
        setStreamState(current => ({ ...current, connection: 'disconnected' }));
      },
    });
    const store = new HubStreamStore(client, threadMemoryRef.current.restore(companionId));
    storeRef.current = store;
    store.subscribe((state) => {
      if (storeRef.current === store) {
        if (state.connection === 'ready') threadMemoryRef.current.save(companionId, state);
        setStreamState(state);
      }
    });
    try {
      await store.connect();
      if (authorityEpoch !== authorityEpochRef.current) {
        store.destroy();
        store.disconnect();
        return false;
      }
      if (displayStateBindingRef.current !== null && !await verifyAccount()) return false;
      reconnectAttemptRef.current = 0;
      void browserMic.resume();
      // The gateway grants the durable thread read only to a human session.
      store.readThreadHistory();
      if (store.snapshot().session?.canListShards) {
        store.refreshShards();
      }
      setConfigError(null);
      return true;
    } catch (error) {
      if (authorityEpoch !== authorityEpochRef.current) {
        store.destroy();
        store.disconnect();
        return false;
      }
      setStreamState(current => ({
        ...current,
        connection: 'failed',
        phase: 'failed',
        failure: {
          message: error instanceof Error ? error.message : 'Failed to connect to the companion',
          recoverable: false,
          at: new Date().toISOString(),
          cause: error,
        },
      }));
      return false;
    } finally {
      if (authorityEpoch === authorityEpochRef.current) setConnecting(false);
    }
  }

  /** The gateway is about to close the socket of the session that was just replaced. */
  async function reconnect(): Promise<void> {
    if (streamState.connection === 'ready') await connect(websocketPathForSelectedCompanion());
  }

  function conversing({ phase, liveUser, voicePlayback: { bracketOpen } }: HubStreamState): boolean {
    return phase === 'responding' || liveUser !== null || bracketOpen
      || browserMic.state.phase === 'requesting' || voicePlayback.active || z02Link.state.phase === 'linked';
  }
  // No other page may replace the session meanwhile.
  const conversationHere = conversing(streamState);
  useEffect(() => { markConversation(conversationHere); }, [conversationHere]);

  async function renewSession(): Promise<boolean> {
    // Somebody may have begun to speak, and no word of it is known yet. The next connection hears it again.
    return await fleetSessionRef.current?.renewIfDue(conversing(storeRef.current?.snapshot() ?? streamState)) ?? false;
  }

  /** Badge and touch belong to one connection. A microphone may wait for the next one of the same person. */
  function releaseInputs(keepMicrophone = false) {
    if (keepMicrophone && !hud) browserMic.hold();
    else void browserMic.stop();
    z02Link.disconnect();
    touch.reset();
  }

  function clearHumanScopedState(unanswered = false) {
    authorityEpochRef.current += 1;
    displayStateBindingRef.current = null;
    threadMemoryRef.current.clear();
    releaseInputs(unanswered);
    if (hud || !unanswered) sight.stop();
    const store = storeRef.current;
    storeRef.current = null;
    store?.destroy();
    store?.disconnect();
    setConnecting(false);
    setStreamState(createInitialHubStreamState());
    fleet.clear();
    composer.clearHumanScopedState();
    display.clear();
    if (!unanswered) setActiveView('thread');
    setOverlay(null);
  }

  function disconnect() {
    manualDisconnectRef.current = true;
    releaseInputs();
    sight.stop();
    storeRef.current?.disconnect();
  }

  function login() {
    if (runtime) window.location.assign(runtime.loginPath);
  }

  async function logout() {
    clearHumanScopedState();
    setAccess({ schemaVersion: 1, state: 'signed_out' });
    try {
      await fleetSessionRef.current?.logout();
      await refreshAuthority(false);
    } catch (error) {
      setConfigError(error instanceof Error ? error.message : 'Logout failed');
    }
  }

  async function switchUser() {
    clearHumanScopedState();
    try {
      await fleetSessionRef.current?.logout();
      login();
    } catch (error) {
      setConfigError(error instanceof Error ? error.message : 'Partner switch failed');
    }
  }

  function sendUserText(text: string, attachments?: readonly CompanionUpload[]): boolean {
    if (!canSend || !storeRef.current || !sight.share()) return false;
    storeRef.current.sendUserText(text, { interrupt: true, ...(attachments ? { attachments } : {}) });
    return true;
  }

  /** Where she cannot look there is nothing to show her, except to switch off what is still on. */
  const shown = !roomActive && streamState.session?.takesViews && sight.choices.length > 0 ? {
    ...sight,
    toggle: (kind: SightKind) => {
      sightForRef.current = { person: displayStateBindingRef.current, companionId: fleet.activeCompanionIdRef.current };
      sight.toggle(kind);
    },
  } : undefined;

  function stopReply() {
    storeRef.current?.interrupt();
  }

  function toggleReadAloud() {
    if (prepareVoice()) display.setReadAloud(!readAloud);
  }

  /** Inside a touch. What nobody can hear is not asked for either, so the person is told. */
  function prepareVoice(): boolean {
    const audible = voicePlayback.prepare();
    composer.setVoiceNotice(audible ? null : 'This browser cannot play her voice. Her replies appear as text.');
    return audible;
  }

  async function toggleBrowserMic(handsFree: boolean) {
    if (browserMic.state.phase === 'active' || browserMic.state.phase === 'requesting') {
      await browserMic.stop();
      return;
    }
    if (!captureAuthorized) {
      composer.setVoiceNotice(browserMic.supported
        ? 'Microphone audio is not authorized for this attached device. Continue in the text composer.'
        : browserMic.state.detail);
      return;
    }
    prepareVoice();
    microphoneForRef.current = { person: displayStateBindingRef.current, companionId: fleet.activeCompanionIdRef.current };
    await browserMic.startFromUserGesture({ handsFree });
  }

  function websocketPathForSelectedCompanion() {
    return fleet.roster.find(entry => entry.companionId === fleet.activeCompanionIdRef.current)?.websocketPath;
  }

  async function decideApproval(id: string, decision: 'approve' | 'deny') {
    if (access.state !== 'signed_in') return;
    const fleetApproval = fleet.approvals.find(entry => entry.id === id);
    try {
      await routeFleetApprovalDecision({
        id,
        decision,
        ...(fleetApproval ? { fleetApproval } : {}),
        activeCompanionId: fleet.activeCompanionIdRef.current,
        switchCompanion: fleet.select,
        currentStore: () => storeRef.current,
      });
    } catch {
      // The transport error event owns Partner-visible denial state.
    }
  }

  if (hud) {
    const signedIn = access.state === 'signed_in';
    return (
      <DisplayHud
        key={signedIn ? `${access.displayStateBinding}:${fleet.activeCompanionId}` : access.state}
        label={signedIn ? identityLabel : 'Companion'}
        roster={signedIn ? fleet.roster : []}
        selected={fleet.activeCompanionId}
        onSelect={id => { void fleet.select(id); }}
        onReconnect={() => { void refreshAuthority(true); }}
        onLogin={login}
        onLogout={signedIn ? () => { void logout(); } : undefined}
        canSend={canSend}
        presence={presence}
        stream={streamState}
        body={body}
        mouthOpen={mouthOpen}
        speaking={voicePlayback.active}
        spokenCaption={voicePlayback.caption}
        touch={touch}
        pending={approvals.requests.some(request => request.status === 'pending')}
        microphone={browserMic.state}
        onVoice={captureAuthorized ? () => { void toggleBrowserMic(true); } : undefined}
        readAloud={readAloud}
        onReadAloud={speaks ? toggleReadAloud : undefined}
        sight={shown}
        onStop={voiceStopActive || generationStopActive ? stopReply : undefined}
        onSend={text => { prepareVoice(); return sendUserText(text); }}
        problem={configError ?? streamState.failure?.message ?? composer.voiceNotice ?? touch.error}
      />
    );
  }

  return (
    <main ref={shellRef} className={`app-shell ${activeView === 'avatar' && display.mode === 'model' && body.avatar ? 'on-stage' : ''}`}
      data-tone={isBright(display.scene) ? 'bright' : 'dark'}>
      <div className="ornament ornament-left" aria-hidden />
      <div className="ornament ornament-right" aria-hidden />
      <button className="floating-button activity-button" type="button" onClick={() => setOverlay('activity')} aria-label="Open activity and events">
        <Menu aria-hidden />
      </button>
      <button
        className="floating-button wishlist-button"
        type="button"
        onClick={() => setOverlay('wishlist')}
        aria-label="Open wishlist"
      >
        <Heart aria-hidden />
      </button>
      <button
        className="floating-button companions-button"
        type="button"
        onClick={() => setOverlay('companions')}
        aria-label="Choose a companion"
        aria-description={approvalsElsewhere > 0 ? `${approvalsElsewhere} waiting for your answer` : undefined}
      >
        <Users aria-hidden />
        {approvalsElsewhere > 0 && <span className="companion-approval-badge" aria-hidden>{approvalsElsewhere}</span>}
      </button>

      <div className="floating-status" aria-label={`Connection ${streamState.connection}`}>
        {connectionTone === 'bad' ? <WifiOff aria-hidden /> : <Wifi aria-hidden />}
        <span>{connecting ? 'Connecting' : streamState.connection}</span>
      </div>
      <button className="floating-button settings-button" type="button" onClick={() => setOverlay('settings')} aria-label="Open settings">
        <Settings aria-hidden />
      </button>

      <section className="authority-summary" aria-label="Current Partner and device authority">
        <span aria-label="Partner authority">Partner: {accessPresentation.humanLabel}</span>
        <span aria-label="Device authority">Device: {streamState.session?.deviceName ?? 'not attached'}</span>
        <span aria-label="Place authority">Place: {streamState.session?.place?.name ?? 'not available'}</span>
      </section>

      <CompanionViewLayout
        activeView={activeView}
        onViewChange={chooseView}
        thread={(
          <>
            <ThreadView
              active={activeView === 'thread'}
              companionLabel={identityLabel}
              signInPath={access.state === 'signed_out' ? runtime?.loginPath : undefined}
              streamState={streamState}
              targetLabel={streamState.session?.activeShardId
                ? streamState.session.shards?.find(
                    shard => shard.shardId === streamState.session?.activeShardId,
                  )?.label
                : undefined}
            />
            {spriteEnabled && activeView === 'thread' && (
              <CompanionSprite
                state={spriteState}
                animated={spriteAnimations}
                label={identityLabel}
                mouthOpen={mouthOpen}
                onHeadpat={touch.headpat}
                petted={touch.petted}
                manifest={selectedSpriteManifest}
                touch={touch.petted ? 'headpat-happy' : null}
                emotion={streamState.emotion}
                toolActivity={latestToolActivity}
              />
            )}
            <Composer
              key={`${deviceOwner}:${fleet.activeCompanionId}:${streamState.session?.activeShardId ?? ''}`}
              takesFiles={Boolean(streamState.session?.takesFiles && !streamState.session.activeShardId && !roomActive)}
              canSend={canSend}
              controller={composer}
              micActive={browserMic.state.phase === 'active'}
              generationStopActive={generationStopActive}
              onSendText={sendUserText}
              onStopGeneration={stopReply}
              onStopVoicePlayback={stopReply}
              onToggleMic={() => { void toggleBrowserMic(false); }}
              readAloud={readAloud}
              onToggleReadAloud={speaks ? toggleReadAloud : undefined}
              sight={shown}
              voiceStopActive={voiceStopActive}
              targetLabel={streamState.session?.activeShardId
                ? streamState.session.shards?.find(
                    shard => shard.shardId === streamState.session?.activeShardId,
                  )?.label
                : undefined}
            />
          </>
        )}
        avatar={(
          <AvatarView
            key={fleet.activeCompanionId ?? 'unattached'}
            state={spriteState}
            animated={spriteAnimations}
            active={activeView === 'avatar'}
            displayMode={display.mode}
            body={body}
            mouthOpen={mouthOpen}
            toolActivity={latestToolActivity}
            looking={access.state === 'signed_in' && ownAvatar.state === 'unknown'}
            onChooseAppearance={() => setOverlay('settings')}
            onRetry={ownAvatar.state === 'failed' ? ownAvatar.retry : undefined}
            label={identityLabel}
            manifest={selectedSpriteManifest}
            emotion={streamState.emotion}
            onInteraction={touch.interact}
            panel={activeView === 'avatar' && (
              <PresencePanel
                label={identityLabel}
                presence={presence}
                stream={streamState}
                speaking={voicePlayback.active}
                microphone={browserMic.state}
                voiceAvailable={captureAuthorized}
                onToggleVoice={() => { void toggleBrowserMic(true); }}
                readAloud={readAloud}
                onToggleReadAloud={speaks ? toggleReadAloud : undefined}
                composer={composer}
                sight={shown}
                onSend={sendUserText}
                onSignIn={login}
                onStop={voiceStopActive || generationStopActive ? stopReply : undefined}
              />
            )}
          />
        )}
      />
      {activeView === 'avatar' && <FullScreenButton view={shellRef} />}
      <SightTiles sight={sight} label={identityLabel} onLook={canSend ? () => sendUserText('What do you see?') : undefined} />
      <ToastLayer
        approvals={approvalsHere}
        artifacts={artifacts}
        error={streamState.failure?.message ?? touch.error ?? configError}
        locationNotice={locationNotice}
        onApprovalDecision={(id, decision) => { void decideApproval(id, decision); }}
        updateReady={updateReady}
        voiceNotice={composer.voiceNotice ?? sight.problem ?? (activeView === 'avatar' ? null : microphoneNotice)}
      />
      {overlay && (
        <OverlayFrame onClose={() => setOverlay(null)} side={overlay === 'activity' ? 'left' : 'right'}>
          {overlay === 'settings' ? (
            <SettingsDrawer
              access={accessPresentation}
              displayOrigin={access.state === 'signed_in' ? access.displayOrigin : undefined}
              activeCompanionId={fleet.activeCompanionId}
              companions={fleet.roster}
              connecting={connecting}
              spriteAnimations={spriteAnimations}
              display={display}
              companionLabel={identityLabel}
              locationEnabled={locationEnabled}
              locationStatus={locationStatus}
              streamState={streamState}
              z02LinkState={z02Link.state}
              onClose={() => setOverlay(null)}
              onLocationEnabledChange={setLocationEnabled}
              onConnect={() => void refreshAuthority(true)}
              onDisconnect={disconnect}
              onLogin={login}
              onLogout={() => {
                setOverlay(null);
                void logout();
              }}
              onCompanionChange={(companionId) => { void fleet.select(companionId); }}
              onSpriteAnimationsChange={setSpriteAnimations}
              onSwitchUser={() => {
                setOverlay(null);
                void switchUser();
              }}
              onZ02Disconnect={z02Link.disconnect}
              onZ02Link={() => { void z02Link.link(); }}
            />
          ) : overlay === 'wishlist' ? (
            <WishlistDrawer
              canSend={canSend}
              onClose={() => setOverlay(null)}
              onRequestReview={(prompt) => {
                sendUserText(prompt);
                setOverlay(null);
              }}
            />
          ) : overlay === 'companions' ? (
            <CompanionSelectorPage
              activeShardId={streamState.session?.activeShardId ?? null}
              activeCompanionId={fleet.activeCompanionId}
              approvals={approvals}
              companions={fleet.roster}
              connecting={connecting}
              shards={streamState.session?.shards ?? []}
              onApprovalDecision={(id, decision) => { void decideApproval(id, decision); }}
              onClose={() => setOverlay(null)}
              onSelect={(companionId) => {
                void fleet.select(companionId).then((selected) => {
                  if (selected) setOverlay(null);
                });
              }}
              onSelectShard={(shardId) => {
                try {
                  storeRef.current?.selectShard(shardId);
                  setOverlay(null);
                } catch (error) {
                  setConfigError(error instanceof Error ? error.message : 'Shard selection failed');
                }
              }}
            />
          ) : (
            <ActivityDrawer filter={activityFilter} onClose={() => setOverlay(null)} onFilterChange={setActivityFilter} traces={filteredTraces} totalCount={traces.length} />
          )}
        </OverlayFrame>
      )}
    </main>
  );
}
