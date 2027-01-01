// Written by generate.mjs from the schemas. Change those, and run it again.
export type AvatarFile = { readonly id: CommonId; readonly version: 1; readonly model: string; readonly rigId: CommonId; readonly license: string; readonly files: readonly { readonly path: CommonPath; readonly sha256: CommonDigest }[]; readonly extensions?: { readonly body?: string; readonly physics?: string; readonly expressions?: string; readonly outfits?: string; readonly animations?: string; readonly behavior?: string; readonly senses?: string } };
type ClipKey = { readonly tick: number; readonly pose: CommonId; readonly focus?: string; readonly expressions: readonly { readonly id: CommonId; readonly weight: CommonShare }[] };
export type ClipFile = { readonly schema: 'psfn.clip/1'; readonly id: CommonId; readonly duration: number; readonly keys: readonly ClipKey[] };
type CommonId = string;
type CommonName = string;
type CommonLabel = string;
type CommonWord = string;
type CommonDigest = string;
type CommonPath = string;
type CommonPlace = readonly [number, number, number];
type CommonTurn = readonly [number, number, number, number];
type CommonTransform = { readonly p: CommonPlace; readonly q: CommonTurn };
type CommonSpan = { readonly min: number; readonly max: number };
type CommonShare = number;
type CommonTime = number;
type CommonExpression = 'neutral' | 'admiration' | 'amusement' | 'anger' | 'annoyance' | 'approval' | 'caring' | 'confusion' | 'curiosity' | 'desire' | 'disappointment' | 'disapproval' | 'disgust' | 'embarrassment' | 'excitement' | 'fear' | 'gratitude' | 'grief' | 'joy' | 'love' | 'nervousness' | 'optimism' | 'pride' | 'realization' | 'relief' | 'remorse' | 'sadness' | 'surprise';
type CommonGesture = 'wave' | 'nod' | 'head_shake' | 'shrug' | 'celebrate' | 'reach' | 'offer' | 'thanks' | 'laugh' | 'startle';
type CommonVowel = 'aa' | 'ih' | 'ou' | 'ee' | 'oh';
type CommonRole = 'skin' | 'hair' | 'cloth' | 'metal' | 'eye' | 'teeth' | 'fur';
type CommonShape = { readonly [key: string]: number };
type CommonSprings = { readonly [key: string]: { readonly stiffness?: number; readonly drag?: number; readonly gravity?: number } };
type FromRuntimeTick = number;
type FromRuntimeHands = readonly ('left' | 'right')[];
type FromRuntimeAbilities = { readonly lookAt: readonly ('viewer' | 'anchor' | 'point')[]; readonly expressions: readonly CommonWord[]; readonly gestures: readonly { readonly name: CommonWord; readonly hands: readonly ('left' | 'right' | 'both')[] }[]; readonly say: readonly ('caption' | 'sound')[]; readonly reach: FromRuntimeHands; readonly moveTo: boolean; readonly sit: boolean; readonly stand: boolean; readonly pickUp: FromRuntimeHands; readonly place: FromRuntimeHands };
type FromRuntimeState = { readonly tick: FromRuntimeTick; readonly posture: 'standing' | 'walking' | 'changing' | 'seated'; readonly held: { readonly left?: CommonWord; readonly right?: CommonWord }; readonly active: readonly CommonWord[]; readonly claimed: readonly ('base' | 'gaze' | 'face' | 'voice' | 'leftArm' | 'rightArm')[]; readonly stopped: boolean; readonly anchors: readonly { readonly id: CommonWord; readonly kind: string }[] };
type FromRuntimeResult = { readonly id: CommonWord; readonly tick: FromRuntimeTick; readonly status: 'accepted' | 'running' | 'succeeded' }
  | { readonly id: CommonWord; readonly tick: FromRuntimeTick; readonly status: 'rejected'; readonly reason: 'unsupported' | 'busy' | 'missingTarget' | 'audioUnavailable' | 'localStop' }
  | { readonly id: CommonWord; readonly tick: FromRuntimeTick; readonly status: 'rejected'; readonly reason: 'denied' }
  | { readonly id: CommonWord; readonly tick: FromRuntimeTick; readonly status: 'failed'; readonly reason: 'unsupported' | 'missingTarget' | 'blocked' | 'unreachable' | 'timeout' | 'audioUnavailable' | 'streamError' }
  | { readonly id: CommonWord; readonly tick: FromRuntimeTick; readonly status: 'cancelled'; readonly reason: 'interrupted' | 'localStop' | 'disconnected' };
export type RuntimeFrameFile = { readonly v: 1; readonly session: CommonWord; readonly seq: number; readonly kind: 'hello'; readonly body: { readonly token: string } }
  | { readonly v: 1; readonly session: CommonWord; readonly seq: number; readonly kind: 'ready'; readonly body: { readonly capabilities: FromRuntimeAbilities; readonly state: FromRuntimeState; readonly shares: readonly ('text' | 'contact')[] } }
  | { readonly v: 1; readonly session: CommonWord; readonly seq: number; readonly kind: 'result'; readonly body: FromRuntimeResult }
  | { readonly v: 1; readonly session: CommonWord; readonly seq: number; readonly kind: 'state'; readonly body: FromRuntimeState }
  | { readonly v: 1; readonly session: CommonWord; readonly seq: number; readonly kind: 'input'; readonly body: { readonly text: string } }
  | { readonly v: 1; readonly session: CommonWord; readonly seq: number; readonly kind: 'contact'; readonly body: { readonly phase: 'begin'; readonly source: CommonWord; readonly region: CommonWord; readonly tick: FromRuntimeTick; readonly intensity: CommonShare }
  | { readonly phase: 'end'; readonly source: CommonWord; readonly region: CommonWord; readonly tick: FromRuntimeTick; readonly intensity: CommonShare; readonly durationMs: number } }
  | { readonly v: 1; readonly session: CommonWord; readonly seq: number; readonly kind: 'problem'; readonly body: { readonly refSeq: number; readonly reason: 'invalid' | 'denied' } };
export type LookFile = { readonly schema: 'psfn.look/1'; readonly rigId: CommonId; readonly garments: readonly CommonId[]; readonly shape: CommonShape; readonly springs: CommonSprings };
type PoseBone = 'hips' | 'spine' | 'chest' | 'upperChest' | 'neck' | 'head' | 'leftUpperLeg' | 'rightUpperLeg' | 'leftLowerLeg' | 'rightLowerLeg' | 'leftFoot' | 'rightFoot' | 'leftToes' | 'rightToes' | 'leftShoulder' | 'rightShoulder' | 'leftUpperArm' | 'rightUpperArm' | 'leftLowerArm' | 'rightLowerArm' | 'leftHand' | 'rightHand' | 'leftThumbMetacarpal' | 'rightThumbMetacarpal' | 'leftThumbProximal' | 'rightThumbProximal' | 'leftThumbDistal' | 'rightThumbDistal' | 'leftIndexProximal' | 'rightIndexProximal' | 'leftIndexIntermediate' | 'rightIndexIntermediate' | 'leftIndexDistal' | 'rightIndexDistal' | 'leftMiddleProximal' | 'rightMiddleProximal' | 'leftMiddleIntermediate' | 'rightMiddleIntermediate' | 'leftMiddleDistal' | 'rightMiddleDistal' | 'leftRingProximal' | 'rightRingProximal' | 'leftRingIntermediate' | 'rightRingIntermediate' | 'leftRingDistal' | 'rightRingDistal' | 'leftLittleProximal' | 'rightLittleProximal' | 'leftLittleIntermediate' | 'rightLittleIntermediate' | 'leftLittleDistal' | 'rightLittleDistal';
type PosePin = { readonly effector: 'leftHand' | 'rightHand' | 'leftFoot' | 'rightFoot' | 'hips' | 'head'; readonly at: readonly [number, number, number]; readonly turn?: CommonTurn; readonly frame?: 'world' };
export type PoseFile = { readonly schema: 'psfn.pose/1'; readonly height: number; readonly rig?: string; readonly hips: readonly [number, number, number]; readonly bones: { readonly [Key in PoseBone]?: CommonTurn }; readonly pins: readonly PosePin[] };
type SceneObject = { readonly id: CommonId; readonly name?: CommonName; readonly shape: 'box' | 'cylinder'; readonly size: readonly [number, number, number]; readonly world: CommonTransform; readonly mass: number; readonly asset?: string; readonly anchors: readonly SceneAnchor[] };
type SceneAnchor = { readonly id: CommonId; readonly kind: 'approach' | 'seat' | 'surface' | 'grip' | 'focus'; readonly local: CommonTransform };
export type SceneFile = { readonly schema: 'psfn.scene/2'; readonly id: CommonId; readonly size: readonly [number, number]; readonly spawn: CommonTransform; readonly objects: readonly SceneObject[] };
export type AnimationsFile = { readonly schema: 'psfn.sidecar.animations/1'; readonly clips: readonly { readonly id: CommonId; readonly path: string; readonly kind: 'idle' | 'listening' | 'thinking' | 'talking' | 'mood' | 'gesture'; readonly loop: boolean; readonly expression?: CommonExpression; readonly gesture?: CommonGesture; readonly mask: 'body'; readonly root: 'inPlace' }[] };
export type BehaviorFile = { readonly schema: 'psfn.sidecar.behavior/1'; readonly idle: { readonly [key: string]: CommonShare }; readonly eyeContact: CommonShare; readonly gestures: readonly CommonGesture[] };
export type BodyFile = { readonly schema: 'psfn.sidecar.body/1'; readonly materials: { readonly [key: string]: CommonRole }; readonly attachments: readonly { readonly id: CommonId; readonly bone: CommonId; readonly local: CommonTransform }[]; readonly joints: readonly { readonly id: CommonId; readonly node: CommonLabel }[]; readonly regions: readonly { readonly id: CommonId; readonly material: CommonLabel; readonly within?: readonly { readonly from: readonly [number, number, number]; readonly to: readonly [number, number, number] }[] }[]; readonly shapes: readonly { readonly id: CommonId; readonly morph: CommonLabel; readonly min: number; readonly max: number }[] };
export type ExpressionsFile = { readonly schema: 'psfn.sidecar.expressions/1'; readonly aliases: { readonly [Key in CommonExpression]?: CommonLabel }; readonly vowels: { readonly [Key in CommonVowel]?: { readonly [key: string]: CommonShare } }; readonly lipsWhileTalking: CommonShare };
export type OutfitsFile = { readonly schema: 'psfn.sidecar.outfits/1'; readonly garments: readonly { readonly id: CommonId; readonly slot: 'outer' | 'top' | 'legs' | 'feet' | 'head' | 'hands'; readonly path: string; readonly rigs: readonly CommonId[]; readonly covers: readonly CommonId[]; readonly shapes: { readonly [key: string]: { readonly min: number; readonly max: number; readonly morph?: CommonLabel } }; readonly materials: { readonly [key: string]: CommonRole } }[]; readonly presets: readonly { readonly id: CommonId; readonly garments: readonly CommonId[]; readonly shape: CommonShape }[] };
export type PhysicsFile = { readonly schema: 'psfn.sidecar.physics/1'; readonly chains: readonly { readonly id: CommonId; readonly roots: readonly CommonLabel[]; readonly owner: 'spring' | 'cloth'; readonly stiffness: CommonSpan; readonly drag: CommonSpan; readonly gravity: CommonSpan }[] };
export type SensesFile = { readonly schema: 'psfn.sidecar.senses/1'; readonly anchors: readonly { readonly id: CommonId; readonly bone: CommonId; readonly local: CommonTransform; readonly sense: 'sight' | 'hearing' }[]; readonly regions: readonly { readonly id: CommonId; readonly bone: CommonId; readonly local: CommonTransform; readonly touch: 'head' | 'forehead' | 'nose' | 'cheek' | 'lips' | 'chin' | 'ear' | 'shoulder' | 'arm' | 'hand' | 'back' | 'belly' | 'foot' | 'tail' | 'body'; readonly radius: number }[] };
export type SnapshotFile = { readonly schema: 'psfn.snapshot/2'; readonly avatar: CommonId; readonly scene: CommonId; readonly name?: CommonName; readonly root: CommonTransform; readonly posture: 'standing' | 'seated'; readonly seat?: CommonId; readonly pose?: CommonId; readonly garments: readonly CommonId[]; readonly shape: { readonly [key: string]: number }; readonly props: readonly { readonly id: CommonId; readonly world: CommonTransform }[]; readonly activity?: { readonly clip: CommonId; readonly until: CommonTime; readonly of?: 'avatar' }; readonly looks?: { readonly [key: string]: LookFile }; readonly springs?: CommonSprings };
type ToRuntimeHand = 'left' | 'right';
type ToRuntimeGestureHand = 'left' | 'right' | 'both';
type ToRuntimeText = string;
type ToRuntimeTarget = CommonWord
  | { readonly x: number; readonly y: number; readonly z: number };
type ToRuntimeCommand = { readonly id: CommonWord; readonly action: 'lookAt'; readonly target: ToRuntimeTarget; readonly durationMs: number }
  | { readonly id: CommonWord; readonly action: 'express'; readonly name: CommonWord; readonly weight: CommonShare; readonly durationMs: number }
  | { readonly id: CommonWord; readonly action: 'gesture'; readonly name: CommonWord; readonly hand: ToRuntimeGestureHand }
  | { readonly id: CommonWord; readonly action: 'say'; readonly text: ToRuntimeText; readonly mode: 'caption' | 'sound' }
  | { readonly id: CommonWord; readonly action: 'reach'; readonly hand: ToRuntimeHand; readonly target: ToRuntimeTarget; readonly durationMs: number }
  | { readonly id: CommonWord; readonly action: 'moveTo'; readonly target: CommonWord }
  | { readonly id: CommonWord; readonly action: 'sit'; readonly target: CommonWord }
  | { readonly id: CommonWord; readonly action: 'stand' }
  | { readonly id: CommonWord; readonly action: 'pickUp'; readonly hand: ToRuntimeHand; readonly target: CommonWord }
  | { readonly id: CommonWord; readonly action: 'place'; readonly hand: ToRuntimeHand; readonly target: CommonWord };
export type ControllerFrameFile = { readonly v: 1; readonly session: CommonWord; readonly seq: number; readonly kind: 'welcome'; readonly body: Readonly<Record<never, never>> }
  | { readonly v: 1; readonly session: CommonWord; readonly seq: number; readonly kind: 'getState'; readonly body: Readonly<Record<never, never>> }
  | { readonly v: 1; readonly session: CommonWord; readonly seq: number; readonly kind: 'command'; readonly body: ToRuntimeCommand }
  | { readonly v: 1; readonly session: CommonWord; readonly seq: number; readonly kind: 'cancel'; readonly body: { readonly id: CommonWord } }
  | { readonly v: 1; readonly session: CommonWord; readonly seq: number; readonly kind: 'audio'; readonly body: { readonly id: CommonWord; readonly offset: number; readonly pcm: string; readonly final: boolean; readonly cues: readonly { readonly at: number; readonly vowel: CommonVowel; readonly weight: CommonShare }[] } };
export type TransferIndexFile = { readonly schema: 'psfn.transfer/1'; readonly worldId: CommonId; readonly revision: number; readonly snapshotHash: CommonDigest; readonly documents: readonly { readonly kind: 'avatar' | 'scene' | 'pose' | 'clip'; readonly id: CommonId; readonly sha256: CommonDigest }[]; readonly files: readonly { readonly ownerKind: 'avatar' | 'scene'; readonly ownerId: CommonId; readonly path: CommonPath; readonly bytes: number; readonly sha256: CommonDigest; readonly missing?: true }[] };
