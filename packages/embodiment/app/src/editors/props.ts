import type { EmbodimentStage } from '@cgic/psfn-embodiment';
import type { Project } from '../project.js';

/**
 * What every panel of the app is given. It is there only while its mode is chosen, so it turns its handles on when it
 * appears and off when it goes. What it commits it has shown on the stage itself; after `undo` and `redo` the app does
 * that. Taking back one step changes only what that step has changed: she stays where she has walked since.
 * `project.world` has her as she last came to rest, and is the same object until something in it is different.
 */
export interface EditorProps {
  readonly project: Project;
  readonly stage: EmbodimentStage;
  /** The person has stopped everything, so nothing may move her until they resume. */
  readonly stopped?: boolean;
}
