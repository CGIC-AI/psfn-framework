import { expect, it, vi } from 'vitest';
import { parseHubToClientMessage } from '../protocol/framing.js';
import { captionPages, captionTrack } from './captions.js';
import { classifyPlaybackSignal, createVoicePlaybackState, reduceVoicePlayback } from './frame-reassembly.js';
import { VoicePlaybackController } from './voice-playback-controller.js';

it('keeps all words in order, including long sentences and wide writing', () => {
  const sentence = 'I counted 3.14 of them. Now I want to tell you a story about somebody who had a lovely day outside. How was yours?';
  const pages = captionPages(sentence);
  expect(pages[0]).toBe('I counted 3.14 of them.');
  expect(pages.at(-1)).toBe('How was yours?');
  expect(pages.join(' ')).toBe(sentence);
  expect(captionPages('猫'.repeat(100)).join('')).toBe('猫'.repeat(100));
  expect(captionPages('')).toEqual([]);
  expect(captionTrack('Start. Later.', [0, 0, 0, 1, 1, 1, 1])).toEqual(
    ['Start.', 'Start.', 'Start.', 'Start.', 'Start.', 'Later.', 'Later.']);
});

it('pairs each spoken sentence with its audio at the end of the bracket', () => {
  const message = (data: string) => parseHubToClientMessage(JSON.stringify({ type: 'text', data, caption: 'First.' }));
  expect(() => message('audio-init')).toThrow();
  let state = createVoicePlaybackState(true);
  const at = new Date().toISOString();
  for (const frame of [{ kind: 'init' }, { kind: 'chunk', base64: 'AAAA' },
    classifyPlaybackSignal(message('audio-end'))!] as const) state = reduceVoicePlayback(state, frame, at);
  expect(state.queue[0]?.caption).toBe('First.');
});

it('follows the device clock through pauses, queued clips and interruption', async () => {
  let elapsed = 0;
  let tick = () => {};
  let end = () => {};
  const captions: (string | null)[] = [];
  const player = new VoicePlaybackController({
    onMouthOpen: () => {},
    onCaption: page => captions.push(page),
    setInterval: fn => { tick = fn; return 1; }, clearInterval: () => {},
    source: {
      decode: async () => ({ samples: new Float32Array(1000).fill(1), sampleRate: 1000 }),
      play: () => ({ elapsedMs: () => elapsed, finished: new Promise<void>(resolve => { end = resolve; }), stop: end }),
    },
  });
  for (const caption of ['Hello. World.', 'Still here.']) {
    player.enqueue({ caption, id: caption, chunksBase64: ['AAAA'], byteLength: 3, receivedAt: '' });
  }
  await vi.waitFor(() => expect(captions).toEqual(['Hello.']));
  for (let i = 0; i < 12; i++) tick();
  expect(captions).toEqual(['Hello.']);
  elapsed = 750;
  tick();
  expect(captions.at(-1)).toBe('World.');
  end();
  await vi.waitFor(() => expect(captions.at(-1)).toBe('Still here.'));
  player.stop();
  tick();
  expect(captions.at(-1)).toBeNull();
});
