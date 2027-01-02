import { expect, it } from 'vitest';
import { browserOf, systemOf, versions } from './device-facts.js';
import { deviceLines, figureLines, report, type Measured } from './diagnostics.js';
import { codeOf } from './error-code.js';
import { factsOf } from './figure-facts.js';

const CALM: Measured = {
  phase: 'running', frames: [16, 17, 16, 50], stepMs: 1.25, points: 300, steps: 58, dropped: 2, calls: 41, triangles: 90_210, textures: { count: 12, bytes: 48 * 1024 ** 2 }, gpuMs: 3.21,
  profile: 'desktop', quality: 'auto', contacts: 2, pose: 'own', owners: [], speech: 'off', lips: null, queuedSpeech: null, controller: 'off', save: 'saved', lastError: null, offline: 'ready',
};
const shown = (more: Partial<Measured> = {}): Readonly<Record<string, string>> => Object.fromEntries(report({ ...CALM, ...more }));

it('says how long pictures take and how many steps were left out', () => {
  expect(shown()).toMatchObject({ 'Time of a picture': '17.0 ms (59 a second)', 'Slowest of 20 pictures': '50.0 ms', 'Steps left out': '2 of 60', 'Last error': 'none' });
  expect(shown({ frames: [], stepMs: null, steps: 0, dropped: 0 })).toMatchObject({ 'Time of a picture': 'not measured', 'Steps left out': 'not measured' });
  expect(shown({ speech: 'playing', lips: 'loudness' })['The lips follow']).toMatch(/only how loud/u);
});

it('says what a step and a picture cost, what touches the figure, and with which profile', () => {
  expect(shown()).toMatchObject({
    'Simulation of one step': '1.3 ms', 'Touches right now': '2', Profile: 'desktop, quality auto', 'Draw calls': '41', Triangles: '90210', Textures: '12, 48 MiB', 'Graphics card for a picture': '3.2 ms',
  });
  expect(shown({ gpuMs: 'unavailable' })['Graphics card for a picture']).toBe('this browser does not tell');
});

it('says who leads each part of the body, and how much speech still waits', () => {
  expect(shown()).toMatchObject({ 'The body follows': 'its own movements', 'Parts that are led': 'none', 'Speech that waits': 'none' });
  const owners = [{ effector: 'leftHand', owner: 'person', pinned: true }, { effector: 'rightHand', owner: 'action', pinned: false }, { effector: 'head', owner: 'my-secret-program', pinned: false }];
  expect(shown({ pose: 'pose', owners, queuedSpeech: 1.25 })).toMatchObject({
    'The body follows': 'a pose', 'Parts that are led': 'left hand by you, pinned; right hand by a request; head by something else', 'Speech that waits': '1.3 s',
  });
});

it('names the last error by a code from closed lists, and never by what it says', () => {
  const named = (name: string): Error => Object.assign(new Error('/home/me/figure.vrm'), { name });
  expect(shown({ lastError: codeOf('figure', named('AvatarModelError')) })['Last error']).toBe('figure.AvatarModelError');
  expect(shown({ lastError: codeOf('world', new DOMException('full', 'QuotaExceededError')) })['Last error']).toBe('world.QuotaExceededError');
  expect(shown({ lastError: codeOf('app', named('MyCatIsCalledJuno')) })['Last error']).toBe('app.Error');
});

it('lets no words through that it does not know', () => {
  const secret = 'wss://my-home.example/?token=abc /home/me/figure.vrm';
  const text = JSON.stringify(report({
    ...CALM, phase: secret, profile: secret, quality: secret, speech: secret, controller: secret, save: secret, lastError: secret, offline: secret, owners: [{ effector: secret, owner: secret, pinned: false }],
  }));
  for (const part of ['home', 'token', 'figure.vrm', 'wss']) expect(text).not.toContain(part);
});

/** A GLB with nothing but its description. */
function glb(description: object): ArrayBuffer {
  const text = new TextEncoder().encode(JSON.stringify(description));
  const bytes = new Uint8Array(20 + text.length);
  new DataView(bytes.buffer).setUint32(12, text.length, true);
  bytes.set(text, 20);
  return bytes.buffer;
}

it('counts what a figure of either format brings along, and what it only names', () => {
  const bind = [{ node: 0, index: 0, weight: 1 }];
  const meshes = [{ primitives: [{ targets: [{}, {}] }, { targets: [{}, {}] }] }, { primitives: [{}] }];
  const now = glb({ meshes, extensions: {
    VRMC_vrm: { humanoid: { humanBones: { hips: { node: 0 }, head: { node: 1 } } }, expressions: { preset: { happy: { morphTargetBinds: bind }, aa: {} }, custom: { wink: { morphTargetBinds: bind } } }, lookAt: { type: 'expression' } },
    VRMC_springBone: { springs: [{}, {}, {}] },
  } });
  expect(factsOf(now)).toEqual({ joints: 2, expressions: 2, empty: 1, gaze: 'shapes', springs: 3, morphs: 2 });
  const old = glb({ extensions: { VRM: { humanoid: { humanBones: [{ bone: 'hips' }] }, blendShapeMaster: { blendShapeGroups: [{ binds: bind }, { binds: [] }] }, firstPerson: { lookAtTypeName: 'Bone' }, secondaryAnimation: { boneGroups: [{}] } } } });
  expect(factsOf(old)).toEqual({ joints: 1, expressions: 1, empty: 1, gaze: 'bones', springs: 1, morphs: 0 });
  expect(factsOf(new ArrayBuffer(3))).toEqual({ joints: 0, expressions: 0, empty: 0, gaze: 'none', springs: 0, morphs: 0 });
  expect(Object.fromEntries(figureLines(factsOf(now), 4, 0))).toEqual({
    Joints: '2', 'Feelings and mouth shapes': '2, and 1 that are only named', Gaze: 'changes the shape of the eyes', Springs: '3', 'Shapes that can be blended': '2', 'Garments that fit': '4', Sliders: 'none',
  });
});

it('says with which versions, on what device and with what abilities a result came about', () => {
  for (const version of Object.values(versions)) expect(version).toMatch(/^\d+\.\d+\.\d+/u);
  const lines = Object.fromEntries(deviceLines(versions, { webgl2: true, headset: false, workers: true, keeps: null, sound: true }, {
    graphics: 'A card', browser: 'Firefox 140.0', system: 'Linux', screen: [1920, 1080], window: [1280, 800], pixelRatio: 1.25, cores: 8,
  }));
  expect(lines).toMatchObject({
    'three.js, three-vrm, Rapier': `${versions.three}, ${versions.vrm}, ${versions.rapier}`, 'WebGL 2': 'yes', Headset: 'no', Workers: 'yes', 'Worlds stay until you remove them': 'not told',
    Sound: 'yes', Graphics: 'A card', Browser: 'Firefox 140.0', System: 'Linux', Screen: '1920 x 1080, 1.25 pixels for each', Window: '1280 x 800',
  });
});

it.each([
  ['Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36', 'Chrome 140.0.0.0', 'Linux'],
  ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1', 'Safari 18.5', 'iOS 18.5'],
  ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.1.2', 'Edge 140.0.1.2', 'Windows 10.0'],
  ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)', 'WebKit 605.1.15', 'macOS 10.15.7'],
])('tells browsers and systems apart: %s', (agent, browser, system) => {
  expect([browserOf(agent), systemOf(agent)]).toEqual([browser, system]);
});
