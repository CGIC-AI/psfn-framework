import { Type } from '@sinclair/typebox';
import type { Static } from '@sinclair/typebox';
import type { SubstrateAgentTool } from '../../boundary/pi-agent/index.js';
import {
  EMBODIMENT_EXPRESSIONS,
  EMBODIMENT_GAZES,
  EMBODIMENT_GESTURES,
  EMBODIMENT_HOLD_MS,
  EMBODIMENT_POSES,
  type EmbodimentActionPayload,
} from '../../shared/contracts/embodiment-action.js';
import { createComponentLogger } from '../../shared/logger.js';
import { toErrorMessage } from '../../shared/utils/errors.js';
import { CANONICAL_TOOL_SURFACE_DESCRIPTIONS } from '../agent/tool-surface/descriptions.js';
import { BODY_MOVEMENT_LEAD, EMBODY_TOOL_NAME } from '../session/body-movement.js';
import { textResult, textResultWithError } from '../tools/results.js';
import { CHOSEN_HOLD_MS, CHOSEN_INTENSITY, type CompanionBody } from './body.js';

const log = createComponentLogger('EmbodyTool');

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
  pose: oneOf(EMBODIMENT_POSES, 'How you hold your whole body. mood is the posture of your expression.'),
  hold_seconds: Type.Optional(Type.Number({
    minimum: EMBODIMENT_HOLD_MS.shortest / 1000,
    maximum: EMBODIMENT_HOLD_MS.longest / 1000,
    description: `How long you hold it, ${CHOSEN_HOLD_MS / 1000} seconds unless you say otherwise.`,
  })),
}, { additionalProperties: false });

type EmbodyParams = Static<typeof EMBODY_PARAMETERS>;

function describeAction(action: EmbodimentActionPayload): string {
  return [
    `${action.expression} at ${action.intensity}`,
    ...(action.gesture ? [`gesture ${action.gesture}`] : []),
    ...(action.gaze ? [`gaze ${action.gaze}`] : []),
    ...(action.pose ? [`pose ${action.pose}`] : []),
    `for ${action.holdMs / 1000} seconds`,
  ].join(', ');
}

/**
 * Claims only what the gateway knows: that a screen was connected, not that anyone looked.
 * She reads the sentence again in the history of later turns, so it speaks of the moment she moved.
 */
async function describeScreen(hasScreen: () => Promise<boolean>): Promise<string> {
  try {
    return await hasScreen()
      ? 'A screen that can show it was connected at that moment.'
      : 'No screen that can show it was connected at that moment, so nobody could see it.';
  } catch (error) {
    log.warn('Could not ask the gateway whether a screen shows her body', { error: toErrorMessage(error) });
    return 'Whether a screen was connected at that moment could not be checked.';
  }
}

/** Her own hand on her body. */
export function createEmbodyTool({ body, hasScreen }: {
  body: CompanionBody;
  hasScreen: () => Promise<boolean>;
}): SubstrateAgentTool {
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
      let moved: ReturnType<CompanionBody['move']>;
      try {
        moved = body.move({
          ...choice,
          ...(holdSeconds !== undefined ? { holdMs: Math.round(holdSeconds * 1000) } : {}),
        });
      } catch (error) {
        return refuse('invalid_input', toErrorMessage(error));
      }
      if ('waitMs' in moved) {
        return refuse('rate_limited', 'You have moved a lot just now. '
          + `You can move again in ${Math.ceil(moved.waitMs / 1000)} seconds.`);
      }
      return textResult(`${BODY_MOVEMENT_LEAD}${describeAction(moved.shown)}. ${await describeScreen(hasScreen)}`);
    },
  };
}

function refuse(errorClass: 'invalid_input' | 'rate_limited', companionMessage: string) {
  return textResultWithError(companionMessage, true, { errorClass, companionMessage });
}
