import { useCallback, useEffect, useRef, useState } from 'react';
import { asObject } from '../lib/embodiment/json.js';
import {
  FIRST_SCENE, followPicks, parseFollowed, parseScene, type FollowedPicks, type ScenePicks, type StageScene,
} from '../lib/embodiment/scene.js';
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

interface OwnedScene {
  readonly owner: string | null;
  readonly scene: StageScene;
  /** Successful choices by companion. Only a fresh authorized manifest can resolve an id. */
  readonly models: Readonly<Record<string, string>>;
  /** What each companion has picked herself and this page has followed, by the id of the companion. */
  readonly followed: Readonly<Record<string, FollowedPicks>>;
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
const NOBODYS_SCENE: OwnedScene = { owner: null, scene: FIRST_SCENE, followed: {}, models: {} };

function keptScene(): OwnedScene {
  const kept = onDevice(() => asObject(JSON.parse(localStorage.getItem(SCENE_KEY) ?? 'null')));
  if (typeof kept?.owner !== 'string') return NOBODYS_SCENE;
  const followed = Object.entries(asObject(kept.followed) ?? {}).map(([companion, picks]) => [companion, parseFollowed(picks)]);
  const models = Object.entries(asObject(kept.models) ?? {}).filter((pair): pair is [string, string] => typeof pair[1] === 'string');
  return { owner: kept.owner, scene: parseScene(kept), models: Object.fromEntries(models), followed: Object.fromEntries(followed) };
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
  const { scene: wanted, models } = ownedBy(person, ownedScene);
  // The browser may have thrown the picture away when it needed the space.
  const scene = wanted.backdrop === 'picture' && picture === null ? { ...wanted, backdrop: FIRST_SCENE.backdrop } : wanted;
  useEffect(() => {
    const { owner, followed, models } = ownedScene;
    if (owner) onDevice(() => { localStorage.setItem(SCENE_KEY, JSON.stringify({ owner, ...ownedScene.scene, followed, models })); });
  }, [ownedScene]);
  function rememberModel(id: string) {
    if (!companionId || !person) return;
    setOwnedScene(before => {
      const kept = ownedBy(person, before);
      return { ...kept, models: { ...kept.models, [companionId]: id } };
    });
  }
  function setScene(change: Partial<StageScene>) {
    setOwnedScene((before) => {
      const kept = ownedBy(person, before);
      return { ...kept, scene: { ...kept.scene, ...change } };
    });
  }
  /** Follows the room and the light she picks. What was followed is kept too, or a reload would bring back a pick the person has changed since. */
  const follow = useCallback((picks: ScenePicks) => {
    if (companionId === null) return;
    setOwnedScene((before) => {
      const kept = ownedBy(person, before);
      const news = followPicks(picks, kept.followed[companionId] ?? {});
      return news ? { ...kept, scene: { ...kept.scene, ...news.change }, followed: { ...kept.followed, [companionId]: news.followed } } : before;
    });
  }, [companionId, person]);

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
    modelId: companionId ? models[companionId] : undefined,
    rememberModel,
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
