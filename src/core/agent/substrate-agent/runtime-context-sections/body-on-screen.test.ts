import { describe, expect, it } from 'vitest';
import type { AvatarMotion } from '../../../../shared/contracts/avatar-manifest.js';
import type { CompanionScreen } from '../../../../shared/contracts/companion-screen.js';
import type { SubstrateMessage } from '../../../../shared/contracts/runtime.js';
import type { SatelliteCapability, SatelliteRoutingMetadata } from '../../../../shared/contracts/satellite-registry.js';
import { buildBodyOnScreenContextBlock, isHerBodyShown } from './body-on-screen.js';

type Routing = SubstrateMessage['routing'];

const PHONE: CompanionScreen = { form: 'phone', shot: 'half', backdrop: 'apartment', light: 'day', figure: 'own', drawn: 'moving' };

function onPage(screen: Partial<CompanionScreen> = {}): Routing {
  return { companionUiPage: { heard: false, seen: true, screen: { ...PHONE, ...screen } } };
}

function onDevice(
  fields: Partial<SatelliteRoutingMetadata> = {},
  effective: SatelliteCapability[] = ['text', 'avatar'],
): Routing {
  return {
    satellite: {
      schemaVersion: 1,
      satelliteId: 'desk-lamp',
      satelliteDisplayName: 'Desk Lamp',
      endpointId: 'display',
      endpointDisplayName: 'Display',
      claimType: 'room-display',
      sessionId: 'evening',
      mobility: 'static',
      promptChannelType: 'room_satellite',
      staticLocationLabel: 'Workshop',
      capabilities: { advertised: effective, registryMax: effective, effective, policyDenied: [] },
      telemetryScopes: [],
      auth: { mode: 'api_key', principalId: 'key-test', certBound: false },
      ...fields,
    },
  };
}

const motion = (id: string, loop: boolean, more: Partial<AvatarMotion> = {}): AvatarMotion =>
  ({ id, loop, kind: 'idle', sha256: 'a'.repeat(64), bytes: 1, ...more });

const MOTIONS = [
  motion('breathing', true),
  motion('stretch', false),
  motion('gesture-wave', false, { kind: 'gesture', gesture: 'wave' }),
  motion('slow-dance', true, { kind: 'gesture', gesture: 'celebrate' }),
  motion('big-wave', false, { kind: 'gesture', gesture: 'wave' }),
];

function block(routing: Routing, { motions = [] as readonly AvatarMotion[], canEmbody = true } = {}): string {
  return buildBodyOnScreenContextBlock({ message: { routing }, canEmbody, avatarMotions: { list: () => motions } });
}

const WORDS_FIRST = 'first all of your words, then the call. '
  + 'They get your words while you write them, and wait in silence for a call that comes first.';
const TOGETHER = `When you also speak, say it and do it in one message: ${WORDS_FIRST}`;
const ASK = `When you want to wave, nod, smile or look at them, do it with embody instead of describing it or saying you cannot. ${TOGETHER} `
  + 'When nothing needs saying, the movement can be your whole answer: call response_control with no_reply after it.';

describe('what she reads about her body on a screen', () => {
  it('says how a page shows her and what she can do there', () => {
    expect(block(onPage())).toBe([
      '<runtime_body_on_screen>',
      '[Your body on a screen]',
      "Your body is on a screen right now: the Participant's phone. It travels with them, so you do not know where they are unless they tell you.",
      'In the picture: you, down to your hips. Your face, ears and hands show, but little of your tail.',
      'Behind you: a picture of an apartment, in the light of day. It is only a picture, not the place where you are.',
      'By itself your face follows what you feel. With embody you can decide instead, for a moment or longer, and let go again: expression, gesture, gaze, pose, ears, tail, backdrop and light.',
      ASK,
      '</runtime_body_on_screen>',
    ].join('\n'));
  });

  it.each<[CompanionScreen['form'], string]>([
    ['phone', "the Participant's phone. It travels with them"],
    ['tablet', "the Participant's tablet. It travels with them"],
    ['computer', "the Participant's computer. It travels with them"],
  ])('names a %s, which says nothing about a place', (form, said) => {
    expect(block(onPage({ form }))).toContain(`Your body is on a screen right now: ${said}, so you do not know where they are unless they tell you.\n`);
  });

  it.each<[CompanionScreen['shot'], string]>([
    ['face', 'your head and shoulders. Your face and ears show, your hands and tail do not.'],
    ['bust', 'you, down to your chest. Your face and ears show, your hands only when you raise them, your tail not at all.'],
    ['half', 'you, down to your hips. Your face, ears and hands show, but little of your tail.'],
    ['knees', 'you, down to your knees. Your hands show, and most of your tail.'],
    ['full', 'all of you, down to your feet.'],
  ])('says what is in a %s shot', (shot, said) => {
    expect(block(onPage({ shot }))).toContain(`\nIn the picture: ${said}\n`);
  });

  it('does not say that she can raise her hands into a still picture', () => {
    expect(block(onPage({ shot: 'bust', drawn: 'still' })))
      .toContain('\nIn the picture: you, down to your chest. Your face and ears show, your hands and tail do not.\n');
  });

  // Nobody knows whether such a figure has ears that show, or a tail.
  it.each<[CompanionScreen['shot'], string]>([
    ['face', 'its head and shoulders.'],
    ['bust', 'the figure, down to its chest.'],
    ['half', 'the figure, down to its hips.'],
    ['knees', 'the figure, down to its knees.'],
    ['full', 'the whole figure, down to its feet.'],
  ])('says of a model that somebody opened only how far a %s shot reaches', (shot, said) => {
    for (const drawn of ['moving', 'still'] as const) {
      expect(block(onPage({ shot, figure: 'file', drawn }))).toContain(`\nIn the picture: ${said}\n`);
    }
  });

  it.each<[Partial<CompanionScreen>, string]>([
    [{ backdrop: 'apartment', light: 'night' }, 'a picture of an apartment, in the light of night'],
    [{ backdrop: 'studio', light: 'sunset' }, 'a picture of a studio, in the light of sunset'],
    [{ backdrop: 'picture', light: 'evening' }, 'a picture they chose, in the light of evening'],
  ])('tells what is behind her from where she is: %j', (screen, said) => {
    expect(block(onPage(screen))).toContain(`\nBehind you: ${said}. It is only a picture, not the place where you are.\n`);
  });

  it('names the motions she can only reach by name, and which of them go on', () => {
    expect(block(onPage(), { motions: MOTIONS })).toContain([
      'expression, gesture, gaze, pose, ears, tail, backdrop, light, and a motion of yours by name.',
      'Motions that play once: stretch, big-wave.',
      'Motions that go on while you hold them: slow-dance.',
      ASK,
    ].join('\n'));
  });

  it.each<[string, AvatarMotion[], string[]]>([
    ['only motions that play once', [motion('stretch', false)], ['Motions that play once: stretch.']],
    ['only motions that go on', [motion('slow-dance', true, { kind: 'gesture', gesture: 'celebrate' })], ['Motions that go on while you hold them: slow-dance.']],
    ['only motions she reaches with a word', [motion('breathing', true), motion('quiet-joy', true, { kind: 'mood', expression: 'joy' })], []],
  ])('has no empty list with %s', (_case, motions, lines) => {
    expect(block(onPage(), { motions }).split('\n').filter(line => line.startsWith('Motions'))).toEqual(lines);
    expect(block(onPage(), { motions }).includes('a motion of yours by name')).toBe(lines.length > 0);
  });

  // A wave without a word would leave the person in front of such a model with nothing at all.
  it('promises her no more of a model that somebody opened than it can do', () => {
    const said = block(onPage({ figure: 'file' }), { motions: MOTIONS });
    expect(said).toContain('\nThe figure there is not your own body but a model they opened themselves. Its face, eyes and head may follow you, but it has none of your motions.\n');
    expect(said).toContain([
      'and let go again: expression, gaze, the gestures nod and head_shake, backdrop and light.',
      `When you want to nod, smile or look at them, do it with embody and say it too, because not every such model follows you. Do both in one message: ${WORDS_FIRST}`,
      '</runtime_body_on_screen>',
    ].join('\n'));
    expect(block(onPage())).not.toContain('model');
  });

  it.each<[string, CompanionScreen['figure'], string, string, string]>([
    [
      'her own body', 'own',
      'your face, the pose of your ears and tail, the backdrop and the light change there. A twitch, sway, swish or wag does not show.',
      'expression, ears, tail',
      `do it with embody instead of describing it or saying you cannot. ${TOGETHER}`,
    ],
    [
      'a model that somebody opened', 'file',
      'its face, the backdrop and the light change there.',
      'expression',
      `do it with embody and say it too, because not every such model follows you. Do both in one message: ${WORDS_FIRST}`,
    ],
  ])('says what still changes in a still picture of %s', (_case, figure, changes, words, ask) => {
    const said = block(onPage({ figure, drawn: 'still' }), { motions: MOTIONS });
    expect(said).toContain(`\nThe Participant asked for a still picture: only ${changes}\n`);
    expect(said).toContain([
      `and let go again: ${words}, backdrop and light.`,
      `When you want to smile, ${ask}`,
      '</runtime_body_on_screen>',
    ].join('\n'));
    expect(block(onPage({ figure }))).not.toContain('still picture');
  });

  it('says of a page that does not describe its screen what it always said', () => {
    expect(block({ companionUiPage: { heard: true, seen: true } }, { motions: MOTIONS })).toBe([
      '<runtime_body_on_screen>',
      '[Your body on a screen]',
      `The Participant sees your body on their screen right now. ${ASK}`,
      '</runtime_body_on_screen>',
    ].join('\n'));
  });

  // A device may never hear of `embody`: a promise of motions, or a nod in place of an answer, would be lost there.
  it('puts her into the room of a satellite device and promises her nothing that it may not do', () => {
    expect(block(onDevice({ telemetryScopes: ['status', 'emotion'] }), { motions: MOTIONS })).toBe([
      '<runtime_body_on_screen>',
      '[Your body on a screen]',
      'Your body is on a screen right now: the satellite device this message comes from. It stands in its place: while you are on it, you are in that room.',
      'The device is told what you feel, so your face there can follow your feelings by itself.',
      'With embody you reach only the screens that follow it, and not every device does. Its answer says how many were connected.',
      '</runtime_body_on_screen>',
    ].join('\n'));
  });

  it('does not say that a device knows her feelings when they are kept from it', () => {
    expect(block(onDevice({ telemetryScopes: ['status'] }))).not.toContain('feel');
  });

  const room = 'It stands in its place: while you are on it, you are in that room.';
  const travels = 'It travels, so it is not bound to a room.';
  it.each<[string, Partial<SatelliteRoutingMetadata>, string]>([
    ['is fixed', { mobility: 'static', staticLocationLabel: undefined }, room],
    ['has a place', { mobility: 'unknown', staticLocationLabel: undefined, placeId: 'workshop' }, room],
    ['has a label for its place', { mobility: 'unknown' }, room],
    ['is mobile', { mobility: 'mobile', staticLocationLabel: undefined }, travels],
    ['is portable', { mobility: 'portable', staticLocationLabel: undefined }, travels],
    ['does not say', { mobility: 'unknown', staticLocationLabel: undefined }, ''],
  ])('says only what is known of the place of a device that %s', (_case, fields, said) => {
    const [, , where] = block(onDevice(fields)).split('\n');
    expect(where).toBe(['Your body is on a screen right now: the satellite device this message comes from.', said].join(' ').trimEnd());
  });

  it.each<SatelliteCapability>(['avatar', 'avatar_expression', 'avatar_action'])('counts a device with the capability %s', (capability) => {
    expect(isHerBodyShown({ routing: onDevice({}, ['text', capability]) })).toBe(true);
  });

  it.each<[string, Routing]>([
    ['comes from anywhere else', undefined],
    ['comes from a page in its chat', { companionUiPage: { heard: true, seen: false } }],
    ['comes from a device without an avatar', onDevice({}, ['text', 'audio_input', 'vision'])],
    // There she has another body, which she moves with the world tool.
    ['comes from a shared world', onDevice({ claimType: 'world-avatar' })],
  ])('says nothing when a message %s', (_case, routing) => {
    expect(isHerBodyShown({ routing })).toBe(false);
    expect(block(routing, { motions: MOTIONS })).toBe('');
  });

  it('does not speak of a body she cannot move', () => {
    expect(block(onPage(), { canEmbody: false })).toBe('');
  });
});
