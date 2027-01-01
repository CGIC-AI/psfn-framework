import { useEffect, useReducer, useState } from 'react';
import type { Editing, EmbodimentStage, Unsubscribe } from '@cgic/psfn-embodiment';
import type { World } from '@cgic/psfn-embodiment/worlds';
import type { Project } from '../project.js';
import { said } from '../words.js';

/** Draws the panel again whenever something says that it is different. */
export function useHeard(hear: ((listener: () => void) => Unsubscribe) | undefined): void {
  const [, again] = useReducer((count: number) => count + 1, 0);
  useEffect(() => hear?.(again), [hear]);
}

export function useWorld(project: Project): World {
  const [, again] = useReducer((count: number) => count + 1, 0);
  useEffect(() => project.subscribe(again), [project]);
  return project.world;
}

/** What the handles need is loaded with the first panel. Null until then. */
export function useEditing(stage: EmbodimentStage): { readonly editing: Editing | null; readonly failed: string | null } {
  const [editing, setEditing] = useState<Editing | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    let here = true;
    stage.editing().then(
      (ready) => { if (here) setEditing(ready); },
      (error: unknown) => { if (here) setFailed(said(error)); },
    );
    return () => { here = false; };
  }, [stage]);
  return { editing, failed };
}
