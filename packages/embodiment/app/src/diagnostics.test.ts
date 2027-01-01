import { expect, it } from 'vitest';
import { report, type Measured } from './diagnostics.js';

const CALM: Measured = {
  frames: [16, 17, 16, 50], stepMs: 1.25, points: 300, steps: 58, dropped: 2, profile: 'desktop', quality: 'auto', contacts: 0, speech: 'off', lips: null, controller: 'off', save: 'saved', lastError: null, offline: true,
};

it('says how long pictures take and how many steps were left out', () => {
  expect(Object.fromEntries(report(CALM))).toMatchObject({ 'Time of a picture': '17.0 ms (59 a second)', 'Slowest of 20 pictures': '50.0 ms', 'Steps left out': '2 of 60', 'Last error': 'none' });
  expect(Object.fromEntries(report({ ...CALM, frames: [], stepMs: null, steps: 0, dropped: 0 }))).toMatchObject({ 'Time of a picture': 'not measured', 'Steps left out': 'not measured' });
  expect(Object.fromEntries(report({ ...CALM, speech: 'playing', lips: 'loudness' }))['Her lips follow']).toMatch(/only how loud/u);
});

it('lets no words through that it does not know', () => {
  const secret = 'wss://my-home.example/?token=abc /home/me/figure.vrm';
  const text = JSON.stringify(report({ ...CALM, profile: secret, quality: secret, speech: secret, controller: secret, save: secret, lastError: secret }));
  for (const part of ['home', 'token', 'figure', 'wss']) expect(text).not.toContain(part);
});
