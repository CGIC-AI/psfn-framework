import type { ControllerRequest, Framed, RuntimeMessage } from '../../../companion-ui/src/lib/embodiment/actions/messages.js';
import type { Clip } from '../../../companion-ui/src/lib/embodiment/documents/clip.js';
import type { Snapshot } from '../../../companion-ui/src/lib/embodiment/documents/snapshot.js';
import type { TransferIndex } from '../../../companion-ui/src/lib/embodiment/documents/transfer.js';
import type { EmbodimentExpression } from '../../../companion-ui/src/lib/embodiment/protocol.js';
import type { SavedPose } from '../../../companion-ui/src/lib/embodiment/reach/saved-pose.js';
import type { ExpressionsSidecar, SavedLook, Sidecars, Vowel } from '../../../companion-ui/src/lib/embodiment/sidecars/formats.js';
import type { AvatarPackageManifest } from '../../../companion-ui/src/lib/embodiment/sidecars/package.js';
import type { Scene } from '../../../companion-ui/src/lib/embodiment/world/scene.js';
import type * as Files from './types.js';

/*
 * The types that the engine is written with and those that follow from the schemas have to be the same, in both
 * directions. Nothing here runs: when one side has a field, a word or a question mark that the other has not, the
 * compiler stops at the line of that format.
 */

/** Written out, without `readonly` and without the names of types. */
type Plain<T> = T extends string | number | boolean | undefined ? T
  : T extends readonly unknown[] ? { -readonly [Key in keyof T]: Plain<T[Key]> }
    : { -readonly [Key in keyof T]: Plain<T[Key]> };
/** To be assignable both ways is not enough: an optional field that one side lacks would pass. */
type Same<One, Other> = (<T>() => T extends Plain<One> ? 1 : 2) extends (<T>() => T extends Plain<Other> ? 1 : 2) ? true : false;
type Holds<Fact extends true> = Fact;

/** The eyes and the jaw belong to her face, and no pose turns them. */
type Pose = Omit<SavedPose, 'bones'> & { bones: Omit<SavedPose['bones'], 'leftEye' | 'rightEye' | 'jaw'> };
/** The engine looks up any word in these, and its reader lets in only words that it knows. */
type Expressions = Omit<ExpressionsSidecar, 'aliases' | 'vowels'> & {
  aliases: Partial<Record<EmbodimentExpression, string>>;
  vowels: Partial<Record<Vowel, Record<string, number>>>;
};

export type Proofs = [
  Holds<Same<Files.ControllerFrameFile, Framed<ControllerRequest>>>,
  Holds<Same<Files.RuntimeFrameFile, Framed<RuntimeMessage>>>,
  Holds<Same<Files.AvatarFile, AvatarPackageManifest>>,
  Holds<Same<Files.BodyFile, Sidecars['body']>>,
  Holds<Same<Files.PhysicsFile, Sidecars['physics']>>,
  Holds<Same<Files.ExpressionsFile, Expressions>>,
  Holds<Same<Files.OutfitsFile, Sidecars['outfits']>>,
  Holds<Same<Files.AnimationsFile, Sidecars['animations']>>,
  Holds<Same<Files.BehaviorFile, Sidecars['behavior']>>,
  Holds<Same<Files.SensesFile, Sidecars['senses']>>,
  Holds<Same<Files.LookFile, SavedLook>>,
  Holds<Same<Files.SceneFile, Scene>>,
  Holds<Same<Files.PoseFile, Pose>>,
  Holds<Same<Files.ClipFile, Clip>>,
  Holds<Same<Files.SnapshotFile, Snapshot>>,
  Holds<Same<Files.TransferIndexFile, TransferIndex>>,
];
