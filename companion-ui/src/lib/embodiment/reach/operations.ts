/**
 * What a person can do with a part of her or with a thing, whatever they do it with: choose it, take it, lead it, let it stay
 * where it was led, have it back where it was, fix it in its place, and let go of it.
 */
const OPERATIONS = ['select', 'begin', 'update', 'commit', 'cancel', 'pin', 'release'] as const;
export type Operation = typeof OPERATIONS[number];

/** What a browser sends when something else took a finger away. What the finger did is taken back. */
export const TAKEN_AWAY = ['pointercancel', 'lostpointercapture'] as const;

/**
 * Which input asks for which operation: on a page where she is only played with and nothing stays but a pin, in the editor of
 * her pose, in the editor of a room, whose things are never pinned, and in a headset.
 */
const INPUTS = {
  page: {
    select: ['Tab'], begin: ['pointerdown'], update: ['pointermove', 'wheel', 'arrow'], commit: [],
    cancel: ['Escape', 'blur', ...TAKEN_AWAY], pin: ['P', 'two taps'], release: ['pointerup'],
  },
  pose: {
    select: ['pointerdown', 'Tab'], begin: ['pointerdown'], update: ['pointermove', 'wheel', 'arrow'], commit: ['pointerup'],
    cancel: ['Escape', 'blur', ...TAKEN_AWAY], pin: ['P', 'two taps'], release: ['pointerup'],
  },
  room: {
    select: ['pointerdown', 'Tab'], begin: ['pointerdown'], update: ['pointermove', 'arrow'], commit: ['pointerup', 'Enter'],
    cancel: ['Escape', 'blur', ...TAKEN_AWAY], pin: [], release: ['pointerup'],
  },
  headset: {
    select: ['selectstart', 'squeezestart'], begin: ['selectstart', 'squeezestart'], update: ['controller', 'stick'], commit: ['select', 'squeeze'],
    cancel: ['selectend', 'squeezeend', 'inputsourceschange', 'Cancel'], pin: ['Pin'], release: ['select', 'squeeze'],
  },
} as const satisfies Readonly<Record<string, Readonly<Record<Operation, readonly string[]>>>>;

export type Way = keyof typeof INPUTS;
type Input<One extends Way> = { [Asked in Operation]: typeof INPUTS[One][Asked][number] }[Operation];

/** Every operation of one of them with each of its inputs. */
export function asked<One extends Way>(way: One): (readonly [Operation, Input<One>])[] {
  const inputs: Readonly<Record<Operation, readonly string[]>> = INPUTS[way];
  return OPERATIONS.flatMap(operation => inputs[operation].map(input => [operation, input as Input<One>] as const));
}
