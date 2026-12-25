import { useEffect, useRef, useState } from 'react';
import { asObject } from '../lib/embodiment/json.js';
import { FIRST_SCENE, parseScene, type StageScene } from '../lib/embodiment/scene.js';
import type { LocalSpritePack } from '../lib/sprites/import-sprite-pack.js';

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
const NOBODYS_SCENE: OwnedScene = { owner: null, scene: FIRST_SCENE };

function keptScene(): OwnedScene {
  const kept = onDevice(() => asObject(JSON.parse(localStorage.getItem(SCENE_KEY) ?? 'null')));
  return typeof kept?.owner === 'string' ? { owner: kept.owner, scene: parseScene(kept) } : NOBODYS_SCENE;
}

function sceneOf({ owner, scene }: OwnedScene, person: string | null | undefined): StageScene {
  return owner === (person ?? null) ? scene : FIRST_SCENE;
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
  const scene = sceneOf(ownedScene, person);
  useEffect(() => {
    const { owner } = ownedScene;
    if (owner) onDevice(() => { localStorage.setItem(SCENE_KEY, JSON.stringify({ owner, ...ownedScene.scene })); });
  }, [ownedScene]);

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
    setScene: (change: Partial<StageScene>) => {
      setOwnedScene(before => ({ owner: person ?? null, scene: { ...sceneOf(before, person), ...change } }));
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
