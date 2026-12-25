import { assertNoUnknownKeys, isRecord } from '../utils/types.js';
import { EMBODIMENT_BACKDROPS, EMBODIMENT_LIGHTS, type EmbodimentLight } from './embodiment-action.js';

/**
 * What a page says about the screen that shows her body, so that she knows how
 * she is seen and what she can do there. Every value is a word from the lists
 * below. A page sends it only to a gateway that lists `avatar` among the
 * capabilities of the session: an older one refuses the whole frame.
 *
 * None of it says who or where the person is. The browser imports this file
 * too, so it must stay free of server modules.
 */

/** A best guess from the size of the screen and from how it is touched. All three travel with the person. */
export const COMPANION_SCREEN_FORMS = ['phone', 'tablet', 'computer'] as const;

/** How much of her is in the picture, always from the top of her head: down to the shoulders, the chest, the hips, the knees, the feet. */
export const COMPANION_SCREEN_SHOTS = ['face', 'bust', 'half', 'knees', 'full'] as const;

/** `picture` is one the person put behind her. */
export const COMPANION_SCREEN_BACKDROPS = [...EMBODIMENT_BACKDROPS, 'picture'] as const;

/** `own` is the avatar the operator installed for her. `file` is a model the person opened: it has none of her motions. */
export const COMPANION_SCREEN_FIGURES = ['own', 'file'] as const;

/** `still`: the person asked for less motion. Then only her face, ears and tail, the backdrop and the light change. */
export const COMPANION_SCREEN_DRAWN = ['moving', 'still'] as const;

export interface CompanionScreen {
  form: typeof COMPANION_SCREEN_FORMS[number];
  shot: typeof COMPANION_SCREEN_SHOTS[number];
  backdrop: typeof COMPANION_SCREEN_BACKDROPS[number];
  light: EmbodimentLight;
  figure: typeof COMPANION_SCREEN_FIGURES[number];
  drawn: typeof COMPANION_SCREEN_DRAWN[number];
}

const FIELDS: Readonly<{ [Field in keyof CompanionScreen]: readonly CompanionScreen[Field][] }> = {
  form: COMPANION_SCREEN_FORMS,
  shot: COMPANION_SCREEN_SHOTS,
  backdrop: COMPANION_SCREEN_BACKDROPS,
  light: EMBODIMENT_LIGHTS,
  figure: COMPANION_SCREEN_FIGURES,
  drawn: COMPANION_SCREEN_DRAWN,
};

/** Rebuilds the description. Throws unless every field is there, holds a known word and nothing else comes with it. */
export function parseCompanionScreen(value: unknown): CompanionScreen {
  if (!isRecord(value)) throw new Error('companion screen: must be an object');
  assertNoUnknownKeys(value, Object.keys(FIELDS), 'screen', { errorPrefix: 'companion screen' });
  const word = <Field extends keyof CompanionScreen>(field: Field): CompanionScreen[Field] => {
    const words: readonly unknown[] = FIELDS[field];
    if (!words.includes(value[field])) {
      throw new Error(`companion screen: ${field} must be one of ${words.join(', ')}`);
    }
    return value[field] as CompanionScreen[Field];
  };
  return {
    form: word('form'), shot: word('shot'), backdrop: word('backdrop'), light: word('light'), figure: word('figure'), drawn: word('drawn'),
  };
}
