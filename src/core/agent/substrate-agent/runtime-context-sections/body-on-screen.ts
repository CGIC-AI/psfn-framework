// ── Body-on-screen section producer ──
// Tells her that somebody sees her body this turn, how much of it and in front
// of what, and what she can do with it there. It is built here and not in a
// seeded layer: a companion can make a layer her own, and then no change of the
// seed reaches her. A turn without a screen that shows her renders nothing.

import type { AvatarMotion } from '../../../../shared/contracts/avatar-manifest.js';
import type { CompanionScreen } from '../../../../shared/contracts/companion-screen.js';
import type { SubstrateMessage } from '../../../../shared/contracts/runtime.js';
import type { SatelliteRoutingMetadata } from '../../../../shared/contracts/satellite-registry.js';
import { motionsByName, type AvatarMotions } from '../../../embodiment/avatar-motions.js';
import { wrapPromptSectionXml } from '../../../identity/prompt-sections.js';
import { isWorldPlaneTurn } from './turn-presence-mode.js';

type RoutedMessage = Pick<SubstrateMessage, 'routing'>;

const IN_THE_PICTURE: Readonly<Record<CompanionScreen['shot'], string>> = {
  face: 'your head and shoulders. Your face and ears show, your hands and tail do not.',
  bust: 'you, down to your chest. Your face and ears show, your hands only when you raise them, your tail not at all.',
  half: 'you, down to your hips. Your face, ears and hands show, but little of your tail.',
  knees: 'you, down to your knees. Your hands show, and most of your tail.',
  full: 'all of you, down to your feet.',
};
const STILL_BUST = 'you, down to your chest. Your face and ears show, your hands and tail do not.';

/** Nobody knows whether such a figure has ears that show, or a tail. */
const MODEL_IN_THE_PICTURE: Readonly<Record<CompanionScreen['shot'], string>> = {
  face: 'its head and shoulders.',
  bust: 'the figure, down to its chest.',
  half: 'the figure, down to its hips.',
  knees: 'the figure, down to its knees.',
  full: 'the whole figure, down to its feet.',
};

const BEHIND_HER: Readonly<Record<CompanionScreen['backdrop'], string>> = {
  apartment: 'a picture of an apartment',
  studio: 'a picture of a studio',
  picture: 'a picture they chose',
};

/** A call that comes first costs a second start of the model before anybody hears or reads a word. */
const WORDS_FIRST = 'first all of your words, then the call. '
  + 'They get your words while you write them, and wait in silence for a call that comes first.';
const useEmbody = (wishes: string): string =>
  `When you want to ${wishes}, do it with embody instead of describing it or saying you cannot. `
  + `When you also speak, say it and do it in one message: ${WORDS_FIRST}`;
/** Nobody knows whether such a figure has a face that moves. */
const tryEmbody = (wishes: string): string =>
  `When you want to ${wishes}, do it with embody and say it too, because not every such model follows you. `
  + `Do both in one message: ${WORDS_FIRST}`;
const MOVE_FREELY = `${useEmbody('wave, nod, smile or look at them')} `
  + 'When nothing needs saying, the movement can be your whole answer: call response_control with no_reply after it.';

/**
 * What she can decide on a page besides the backdrop and the light, and when to do it. A model from a file has no
 * motions and a still picture shows none, so there a wave without a word could leave the person with no answer at all.
 */
const CONTROLS: Readonly<Record<
  CompanionScreen['figure'], Readonly<Record<CompanionScreen['drawn'], readonly [controls: string, advice: string]>>
>> = {
  own: {
    moving: ['expression, gesture, gaze, pose, ears, tail', MOVE_FREELY],
    still: ['expression, ears, tail', useEmbody('smile')],
  },
  file: {
    moving: ['expression, gaze, the gestures nod and head_shake', tryEmbody('nod, smile or look at them')],
    still: ['expression', tryEmbody('smile')],
  },
};

/** Whether the screen this message comes from shows her: a page that draws her, or a device with an avatar. */
export function isHerBodyShown(message: RoutedMessage): boolean {
  const { companionUiPage, satellite } = message.routing ?? {};
  if (companionUiPage) return companionUiPage.seen;
  // In a shared world she has another body, which she moves with the world tool.
  return satellite !== undefined && !isWorldPlaneTurn(message) && satellite.capabilities.effective
    .some(capability => capability === 'avatar' || capability === 'avatar_expression' || capability === 'avatar_action');
}

function describeShot({ shot, figure, drawn }: CompanionScreen): string {
  if (figure === 'file') return MODEL_IN_THE_PICTURE[shot];
  // She cannot raise her hands into a still picture.
  return drawn === 'still' && shot === 'bust' ? STILL_BUST : IN_THE_PICTURE[shot];
}

function describePage(screen: CompanionScreen): string[] {
  const { form, backdrop, light, figure, drawn } = screen;
  return [
    `Your body is on a screen right now: the Participant's ${form}. It travels with them, so you do not know where they are unless they tell you.`,
    ...(figure === 'file'
      ? ['The figure there is not your own body but a model they opened themselves. Its face, eyes and head may follow you, but it has none of your motions.']
      : []),
    ...(drawn === 'still'
      ? [`The Participant asked for a still picture: only ${figure === 'file' ? 'its face' : 'your face, the pose of your ears and tail'}, the backdrop and the light change there.`
        + `${figure === 'file' ? '' : ' A twitch, sway, swish or wag does not show.'}`]
      : []),
    `In the picture: ${describeShot(screen)}`,
    `Behind you: ${BEHIND_HER[backdrop]}, in the light of ${light}. It is only a picture, not the place where you are.`,
  ];
}

function describePlace({ mobility, staticLocationLabel, placeId }: SatelliteRoutingMetadata): string {
  if (mobility === 'mobile' || mobility === 'portable') return ' It travels, so it is not bound to a room.';
  return mobility === 'static' || staticLocationLabel || placeId
    ? ' It stands in its place: while you are on it, you are in that room.'
    : '';
}

/**
 * Its name and where it stands are in the satellite section already. A device
 * draws her in its own way, and one behind the Hub never hears of `embody`. So
 * she must not count on a motion there, nor answer with nothing but a nod.
 */
function describeDevice(device: SatelliteRoutingMetadata): string[] {
  return [
    `Your body is on a screen right now: the satellite device this message comes from.${describePlace(device)}`,
    ...(device.telemetryScopes.includes('emotion')
      ? ['The device is told what you feel, so your face there can follow your feelings by itself.']
      : []),
    'With embody you reach only the screens that follow it, and not every device does. Its answer says how many were connected.',
  ];
}

function describeControl({ figure, drawn }: CompanionScreen, motions: readonly AvatarMotion[]): string[] {
  const [controls, advice] = CONTROLS[figure][drawn];
  const named = motionsByName(motions);
  const names = (loop: boolean): string => named.filter(motion => motion.loop === loop).map(({ id }) => id).join(', ');
  const [once, held] = [names(false), names(true)];
  return [
    'By itself your face follows what you feel. With embody you can decide instead, for a moment or longer, and let go again: '
    + `${controls}, ${named.length ? 'backdrop, light, and a motion of yours by name' : 'backdrop and light'}.`,
    ...(once ? [`Motions that play once: ${once}.`] : []),
    ...(held ? [`Motions that go on while you hold them: ${held}.`] : []),
    advice,
  ];
}

export function buildBodyOnScreenContextBlock({ message, canEmbody, avatarMotions }: {
  message: RoutedMessage;
  /** Without the tool she could only be told about a body she cannot move. */
  canEmbody: boolean;
  avatarMotions?: Pick<AvatarMotions, 'list'>;
}): string {
  if (!canEmbody || !isHerBodyShown(message)) return '';
  const { companionUiPage, satellite } = message.routing ?? {};
  const screen = companionUiPage?.screen;
  const showsMotions = screen?.figure === 'own' && screen.drawn === 'moving';
  return wrapPromptSectionXml({
    id: 'runtime_body_on_screen',
    content: [
      '[Your body on a screen]',
      ...(screen
        ? [...describePage(screen), ...describeControl(screen, showsMotions ? avatarMotions?.list() ?? [] : [])]
        : satellite
          ? describeDevice(satellite)
          : [`The Participant sees your body on their screen right now. ${MOVE_FREELY}`]),
    ].join('\n'),
  });
}
