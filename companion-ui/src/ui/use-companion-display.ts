import { useCallback, useEffect, useRef, useState } from 'react';
import type { EmbodimentActionPayload } from '../../../src/shared/contracts/embodiment-action.js';
import { asObject } from '../lib/embodiment/json.js';
import { FIRST_SCENE, parseScene, type StageScene } from '../lib/embodiment/scene.js';
import type { LocalSpritePack } from '../lib/sprites/import-sprite-pack.js';
import { useOwnPicture } from './use-own-picture.js';

export type CompanionDisplayMode = 'none' | 'sprite' | 'model';

interface DisplayChoice {
  /** Null until the person chooses: then she appears as herself when she can. */
  readonly mode: CompanionDisplayMode | null;
  readonly file: File | null;
  readonly spritePack: LocalSpritePack | null;
}

/** Both hold whose choice it is. Whoever signs in next on this device does not inherit it. */
const READ_ALOUD_KEY = 'companion-ui.read-aloud';
const SCENE_KEY = 'companion-ui.scene';

/** Enough for the last choices of every companion somebody talks with. */
const REMEMBERED_CHOICES = 12;

interface OwnedScene {
  readonly owner: string | null;
  readonly scene: StageScene;
  /** What companions chose themselves and this page has followed, by its id. */
  readonly followed: readonly string[];
}

/** A browser may forbid a page to keep anything. The choice then lasts as long as the page is open. */
function onDevice<T>(access: () => T): T | null {
  try {
    return access();
  } catch {
    return null;
  }
}

const EMPTY_DISPLAY: DisplayChoice = { mode: null, file: null, spritePack: null };
const NOBODYS_SCENE: OwnedScene = { owner: null, scene: FIRST_SCENE, followed: [] };

function keptScene(): OwnedScene {
  const kept = onDevice(() => asObject(JSON.parse(localStorage.getItem(SCENE_KEY) ?? 'null')));
  if (typeof kept?.owner !== 'string') return NOBODYS_SCENE;
  const followed = Array.isArray(kept.followed) ? kept.followed.filter(id => typeof id === 'string') : [];
  return { owner: kept.owner, scene: parseScene(kept), followed };
}

function ownedBy(person: string | null | undefined, kept: OwnedScene): OwnedScene {
  const owner = person ?? null;
  return kept.owner === owner ? kept : { ...NOBODYS_SCENE, owner };
}

/**
 * Local presentation choices belong to exactly one companion and open login.
 * `person` is who is signed in, null once nobody is, and undefined while that is unknown.
 */
export function useCompanionDisplay(companionId: string | null, hasOwnAvatar = false, person?: string | null) {
  const [choices, setChoices] = useState<ReadonlyMap<string, DisplayChoice>>(() => new Map());
  // The same for all companions: it says how somebody likes to look, and what this device can draw.
  const [ownedScene, setOwnedScene] = useState(keptScene);
  const [readAloudFor, setReadAloudFor] = useState(() => onDevice(() => localStorage.getItem(READ_ALOUD_KEY)));
  const owned = useRef(choices);
  const { picture, choosePicture } = useOwnPicture(person);
  const selected = companionId ? choices.get(companionId) ?? EMPTY_DISPLAY : EMPTY_DISPLAY;

  useEffect(() => () => {
    for (const choice of owned.current.values()) choice.spritePack?.dispose();
    owned.current = new Map();
  }, []);

  useEffect(() => {
    if (person !== null) return;
    keepReadAloudFor(null);
    onDevice(() => { localStorage.removeItem(SCENE_KEY); });
    setOwnedScene(NOBODYS_SCENE);
  }, [person]);
  const { scene: wanted } = ownedBy(person, ownedScene);
  // The browser may have thrown the picture away when it needed the space.
  const scene = wanted.backdrop === 'picture' && picture === null ? { ...wanted, backdrop: FIRST_SCENE.backdrop } : wanted;
  useEffect(() => {
    const { owner, followed } = ownedScene;
    if (owner) onDevice(() => { localStorage.setItem(SCENE_KEY, JSON.stringify({ owner, ...ownedScene.scene, followed })); });
  }, [ownedScene]);
  function setScene(change: Partial<StageScene>) {
    setOwnedScene((before) => {
      const kept = ownedBy(person, before);
      return { ...kept, scene: { ...kept.scene, ...change } };
    });
  }
  /**
   * What she chooses behind her, and her light, count like a choice of the person: the newest one holds.
   * The gateway tells a page that connects again what she chose last, so each choice is followed once.
   */
  const follow = useCallback((movements: readonly EmbodimentActionPayload[]) => {
    setOwnedScene((before) => {
      const kept = ownedBy(person, before);
      const fresh = movements.filter(({ id, backdrop, light }) => (backdrop ?? light) && !kept.followed.includes(id));
      if (fresh.length === 0) return before;
      const next = fresh.reduce<StageScene>((now, { backdrop = now.backdrop, light = now.light }) => ({ ...now, backdrop, light }), kept.scene);
      return { ...kept, scene: next, followed: [...kept.followed, ...fresh.map(({ id }) => id)].slice(-REMEMBERED_CHOICES) };
    });
  }, [person]);

  function keepReadAloudFor(owner: string | null) {
    onDevice(() => { if (owner === null) localStorage.removeItem(READ_ALOUD_KEY); else localStorage.setItem(READ_ALOUD_KEY, owner); });
    setReadAloudFor(owner);
  }

  function update(patch: Partial<DisplayChoice>) {
    if (!companionId) return;
    const previous = owned.current.get(companionId) ?? EMPTY_DISPLAY;
    const next = { ...previous, ...patch };
    owned.current = new Map(owned.current).set(companionId, next);
    setChoices(owned.current);
    if (previous.spritePack !== next.spritePack) previous.spritePack?.dispose();
  }

  function choose(mode: CompanionDisplayMode) {
    update({ mode });
  }

  function selectFile(file: File) {
    update({ mode: 'model', file });
  }

  function removeFile() {
    update({ mode: null, file: null });
  }

  function selectSpritePack(spritePack: LocalSpritePack) {
    if (!companionId) { spritePack.dispose(); return; }
    update({ mode: 'sprite', spritePack });
  }

  function clear() {
    for (const choice of owned.current.values()) choice.spritePack?.dispose();
    owned.current = new Map();
    setChoices(owned.current);
  }

  return {
    ...selected,
    mode: selected.mode ?? (hasOwnAvatar ? 'model' as const : 'none' as const),
    hasOwnAvatar,
    scene,
    setScene,
    follow,
    picture,
    choosePicture: async (file: Blob) => {
      await choosePicture(file);
      setScene({ backdrop: 'picture' });
    },
    readAloud: Boolean(person) && readAloudFor === person,
    setReadAloud: (on: boolean) => { if (person) keepReadAloudFor(on ? person : null); },
    available: companionId !== null,
    choose,
    selectFile,
    removeFile,
    selectSpritePack,
    removeSpritePack: () => update({ spritePack: null }),
    clear,
  };
}

export type CompanionDisplayController = ReturnType<typeof useCompanionDisplay>;
