import { Type } from '@sinclair/typebox';
import type { Static } from '@sinclair/typebox';
import type { SubstrateAgentTool } from '../../boundary/pi-agent/index.js';
import {
  EMBODIMENT_BACKDROPS,
  EMBODIMENT_BLUSHES,
  EMBODIMENT_EARS,
  EMBODIMENT_EXPRESSIONS,
  EMBODIMENT_EYES,
  EMBODIMENT_GAZES,
  EMBODIMENT_GESTURES,
  EMBODIMENT_HOLD_MS,
  EMBODIMENT_KEEP_MS,
  EMBODIMENT_LIGHTS,
  EMBODIMENT_POSES,
  EMBODIMENT_TAILS,
  type EmbodimentActionPayload,
} from '../../shared/contracts/embodiment-action.js';
import { heldFor } from '../../shared/contracts/embodiment-hold.js';
import { createComponentLogger } from '../../shared/logger.js';
import { toErrorMessage } from '../../shared/utils/errors.js';
import { CANONICAL_TOOL_SURFACE_DESCRIPTIONS } from '../agent/tool-surface/descriptions.js';
import { BODY_MOVEMENT_LEAD, EMBODY_TOOL_NAME } from '../session/body-movement.js';
import { deriveToolObservationContextShape } from '../session/tool-observation-context.js';
import { textResult, textResultWithError } from '../tools/results.js';
import { motionsByName, type AvatarMotions } from './avatar-motions.js';
import { CHOSEN_HOLD_MS, CHOSEN_INTENSITY, type CompanionBody } from './body.js';

const log = createComponentLogger('EmbodyTool');

const SHORTEST_HOLD = EMBODIMENT_HOLD_MS.shortest / 1000;
const LONGEST_HOLD = EMBODIMENT_KEEP_MS.longest / 1000;

function oneOf<const Word extends string>(words: readonly Word[], description: string) {
  return Type.Optional(Type.Unsafe<Word>({ type: 'string', enum: [...words], description }));
}

const EMBODY_PARAMETERS = Type.Object({
  expression: oneOf(EMBODIMENT_EXPRESSIONS, 'What your face shows.'),
  intensity: Type.Optional(Type.Number({
    minimum: 0,
    maximum: 1,
    description: `How strongly it shows. A new expression starts at ${CHOSEN_INTENSITY}.`,
  })),
  gesture: oneOf(EMBODIMENT_GESTURES, 'One movement, made once.'),
  gaze: oneOf(EMBODIMENT_GAZES, 'Where you look. partner is the person you are with.'),
  pose: oneOf(EMBODIMENT_POSES, 'How you hold your whole body. mood is the posture of your expression, taken once; your face keeps the expression.'),
  ears: oneOf(EMBODIMENT_EARS, 'What your ears do. twitch happens once.'),
  tail: oneOf(EMBODIMENT_TAILS, 'What your tail does.'),
  eyes: oneOf(EMBODIMENT_EYES, 'How far your eyelids are down. half is sleepy, dreamy or teasing.'),
  blush: oneOf(EMBODIMENT_BLUSHES, 'Colour in your cheeks. Some feelings bring it by themselves.'),
  motion: Type.Optional(Type.String({
    description: 'One of your own motions, by its name. Most play once. One that goes on lasts only as long as you hold it, so give it hold_seconds.',
  })),
  backdrop: oneOf(EMBODIMENT_BACKDROPS, 'The picture behind you. It stays until you or the person at the screen picks another.'),
  light: oneOf(EMBODIMENT_LIGHTS, 'The light of that picture. It stays too.'),
  hold_seconds: Type.Optional(Type.Number({
    minimum: 0,
    maximum: LONGEST_HOLD,
    description: `How long you hold it, up to an hour. Without it ${CHOSEN_HOLD_MS / 1000} seconds, or until the end of what you hold already. 0 on its own lets go of everything at once.`,
  })),
}, { additionalProperties: false });

type EmbodyParams = Static<typeof EMBODY_PARAMETERS>;

/** The words an action holds for these fields, each with the name of the parameter. */
function wordsOf(action: EmbodimentActionPayload, ...fields: (keyof EmbodyParams & keyof EmbodimentActionPayload)[]): string[] {
  return fields.flatMap(field => action[field] === undefined ? [] : [`${field} ${action[field]}`]);
}

function describeMovement(action: EmbodimentActionPayload, brief: boolean): string {
  const takesPosture = action.pose === 'mood';
  return [
    `${action.expression} at ${action.intensity}`,
    ...(takesPosture ? ['its posture once'] : []),
    ...wordsOf(action, 'gesture', 'gaze', ...(takesPosture ? [] : ['pose' as const]), 'ears', 'tail', 'eyes', 'blush'),
    ...(brief && action.motion ? ['a motion'] : wordsOf(action, 'motion')),
    action.provenance === 'automatic'
      ? 'as you feel it, and hold nothing any more'
      : `for ${Math.round(heldFor(action) / 100) / 10} seconds`,
  ].join(', ');
}

/**
 * Claims only what the gateway knows: that a screen was connected, not that anyone looked. It may belong to
 * somebody other than the person she is with, so she learns nothing else about it.
 */
function describeScreens(connected: number | null, brief: boolean): string {
  if (brief) return connected === null ? 'Whether a screen was connected is not known.' : `Screens connected at that moment: ${connected}.`;
  if (connected === null) return 'Whether a screen was connected at that moment could not be checked.';
  if (connected === 0) return 'No screen that follows embody was connected at that moment, so nobody could see it.';
  return connected === 1
    ? 'One screen that shows you was connected at that moment.'
    : `${connected} screens that show you were connected at that moment.`;
}

/** Her own hand on her body. */
export function createEmbodyTool({ body, motions, screens }: {
  body: CompanionBody;
  motions: Pick<AvatarMotions, 'list'>;
  /** How many screens can show her right now. */
  screens: () => Promise<number>;
}): SubstrateAgentTool {
  /** She reads the sentence again in the history of later turns, so it speaks of the moment she moved. */
  async function tell(describe: (brief: boolean) => string) {
    let connected: number | null = null;
    try {
      connected = await screens();
    } catch (error) {
      log.warn('Could not ask the gateway how many screens show her body', { error: toErrorMessage(error) });
    }
    const sentence = (brief: boolean): string =>
      `${BODY_MOVEMENT_LEAD}${describe(brief)}. ${describeScreens(connected, brief)}`;
    const whole = sentence(false);
    // Later turns and her memory read only an answer that is kept as it is. One with the long name of a motion, or with all she can do at once, is not.
    const isKept = deriveToolObservationContextShape(whole).displayMode === 'full';
    return textResult(isKept ? whole : sentence(true));
  }

  return {
    name: EMBODY_TOOL_NAME,
    label: EMBODY_TOOL_NAME,
    description: CANONICAL_TOOL_SURFACE_DESCRIPTIONS.embody,
    parameters: EMBODY_PARAMETERS,
    execute: async (_toolCallId: string, params: EmbodyParams) => {
      const { hold_seconds: holdSeconds, ...choice } = params;
      if (Object.keys(params).length === 0) {
        return refuse('invalid_input', 'Nothing to show yet: give at least one of '
          + `${Object.keys(EMBODY_PARAMETERS.properties).join(', ')}.`);
      }
      if (holdSeconds === 0) {
        if (Object.keys(choice).length > 0) {
          return refuse('invalid_input', 'hold_seconds 0 lets go of everything you hold. Give it on its own.');
        }
        const released = body.release();
        return released
          ? await tell(brief => describeMovement(released, brief))
          : textResult('You hold nothing: your body follows what you feel.');
      }
      if (holdSeconds !== undefined && !(holdSeconds >= SHORTEST_HOLD && holdSeconds <= LONGEST_HOLD)) {
        return refuse('invalid_input', `hold_seconds is 0 to let go, or from ${SHORTEST_HOLD} to ${LONGEST_HOLD}.`);
      }
      const known = choice.motion === undefined ? [] : motions.list();
      const motion = known.find(({ id }) => id === choice.motion);
      if (choice.motion !== undefined && !motion) {
        const names = motionsByName(known).map(({ id }) => id);
        return refuse('invalid_input', 'You have no motion with that name. '
          + (names.length ? `Yours are ${names.join(', ')}.` : 'There is none you could call by a name right now.'));
      }
      let moved: ReturnType<CompanionBody['move']>;
      try {
        moved = body.move({
          ...choice,
          ...(motion ? { motionLoops: motion.loop } : {}),
          ...(holdSeconds !== undefined ? { holdMs: Math.round(holdSeconds * 1000) } : {}),
        });
      } catch (error) {
        return refuse('invalid_input', toErrorMessage(error));
      }
      if ('waitMs' in moved) {
        return refuse('rate_limited', 'You have moved a lot just now. '
          + `You can move again in ${Math.ceil(moved.waitMs / 1000)} seconds.`);
      }
      const { shown, holds } = moved;
      const picture = wordsOf(shown, 'backdrop', 'light').join(', ');
      return await tell(brief => [
        ...(holds ? [describeMovement(shown, brief)] : []),
        ...(picture ? [brief ? 'a new picture behind you' : `a new picture behind you: ${picture}`] : []),
      ].join(', and '));
    },
  };
}

function refuse(errorClass: 'invalid_input' | 'rate_limited', companionMessage: string) {
  return textResultWithError(companionMessage, true, { errorClass, companionMessage });
}
