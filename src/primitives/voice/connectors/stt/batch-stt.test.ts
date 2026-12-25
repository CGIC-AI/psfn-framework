import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBatchSttConnector, type BatchSttConnectorConfig } from './batch-stt.js';
import { mixToPcm, roomNoise, voice } from './generated-audio.test-support.js';
import type { SttStreamConfig, SttStreamSession, SttTranscriptChunk } from './types.js';

const MONO_16K: SttStreamConfig = { sampleRateHz: 16_000, channels: 1, encoding: 'pcm_s16le' };

function room(seconds: number, turns: Array<[start: number, seconds: number]>): Buffer {
  return mixToPcm(roomNoise(seconds, -62), turns.map(([start, length]) => [start, voice(length, -24)]));
}

async function speak(session: SttStreamSession, pcm: Buffer): Promise<void> {
  for (let offset = 0; offset < pcm.byteLength; offset += 3_200) {
    await session.writeAudio(pcm.subarray(offset, offset + 3_200));
  }
}

function read(session: SttStreamSession): { chunks: SttTranscriptChunk[]; done: Promise<void> } {
  const chunks: SttTranscriptChunk[] = [];
  const done = (async () => {
    for await (const chunk of session.transcripts) chunks.push(chunk);
  })();
  done.catch(() => undefined);
  return { chunks, done };
}

/** A server whose answers the test gives one by one, in any order. */
function heldServer() {
  const requests: Array<{
    wav: Buffer;
    signal: AbortSignal;
    language?: string;
    answer(text: string): void;
    fail(error: Error): void;
  }> = [];
  const transcribe: BatchSttConnectorConfig['transcribe'] = (wav, options) => (
    new Promise((resolve, reject) => {
      requests.push({ wav, ...options, answer: resolve, fail: reject });
    })
  );
  return { requests, connector: createBatchSttConnector({ id: 'held', transcribe }) };
}

const settle = (): Promise<void> => new Promise(resolve => { setImmediate(resolve); });

afterEach(() => {
  vi.useRealTimers();
});

describe('createBatchSttConnector', () => {
  it('gives one final transcript per turn, in spoken order, when answers come back out of order', async () => {
    const { requests, connector } = heldServer();
    const session = await connector.startStream({ ...MONO_16K, language: 'en' });
    const { chunks, done } = read(session);

    await speak(session, room(7, [[1, 1], [3.5, 1]]));
    expect(requests).toHaveLength(2);
    requests[1]!.answer(' And the second. ');
    await settle();
    expect(chunks).toEqual([]);
    requests[0]!.answer('The first turn.');
    await session.endInput();
    await done;

    expect(chunks.map(({ type, text, utteranceFinal }) => ({ type, text, utteranceFinal }))).toEqual([
      { type: 'final', text: 'The first turn.', utteranceFinal: true },
      { type: 'final', text: 'And the second.', utteranceFinal: true },
    ]);
    expect(chunks[0]!.startMs).toBeGreaterThan(900);
    expect(chunks[0]!.endMs).toBeLessThan(2_100);
    expect(requests[0]!.language).toBe('en');
  });

  it('sends 16 kHz mono WAV recordings whatever the channel delivers', async () => {
    const { requests, connector } = heldServer();
    const session = await connector.startStream({ sampleRateHz: 48_000, channels: 2, encoding: 'pcm_s16le' });
    const mono = room(4, [[1, 1]]);
    const stereo48 = Buffer.alloc(mono.byteLength * 6);
    for (let sample = 0; sample < mono.byteLength / 2; sample += 1) {
      for (let copy = 0; copy < 6; copy += 1) {
        stereo48.writeInt16LE(mono.readInt16LE(sample * 2), (sample * 6 + copy) * 2);
      }
    }
    // Cut inside samples: a network does not know where they end.
    for (let offset = 0; offset < stereo48.byteLength; offset += 3_333) {
      await session.writeAudio(stereo48.subarray(offset, offset + 3_333));
    }

    const { wav } = requests[0]!;
    expect(wav.subarray(0, 4).toString('ascii')).toBe('RIFF');
    expect(wav.readUInt16LE(22)).toBe(1);
    expect(wav.readUInt32LE(24)).toBe(16_000);
    // One second of speech with 300 ms on both sides.
    expect((wav.byteLength - 44) / 32_000).toBeCloseTo(1.6, 1);
    await session.cancel();
  });

  it('joins the pieces of a monologue into one final transcript and shows it growing', async () => {
    const answers = ['We walked along the river', 'and then', 'back over the bridge.'];
    const connector = createBatchSttConnector({ id: 'instant', transcribe: async () => answers.shift() ?? '' });
    const session = await connector.startStream(MONO_16K);
    const { chunks, done } = read(session);

    await speak(session, room(72, [[1, 69]]));
    await session.endInput();
    await done;

    expect(chunks.map(({ type, text }) => [type, text])).toEqual([
      ['partial', 'We walked along the river'],
      ['partial', 'We walked along the river and then'],
      ['final', 'We walked along the river and then back over the bridge.'],
    ]);
    expect(chunks[2]).toMatchObject({ utteranceFinal: true });
    expect(chunks[2]!.startMs).toBeLessThan(1_100);
    expect(chunks[2]!.endMs).toBeGreaterThan(69_900);
  });

  it('ends a transcript before it outgrows what consumers accept', async () => {
    const connector = createBatchSttConnector({ id: 'instant', transcribe: async () => 'я'.repeat(1_500) });
    const session = await connector.startStream({ ...MONO_16K, interimResults: false });
    const { chunks, done } = read(session);

    await speak(session, room(72, [[1, 69]]));
    await session.endInput();
    await done;

    expect(chunks.map(chunk => chunk.utteranceFinal)).toEqual([true, true, true]);
    for (const chunk of chunks) expect(Buffer.byteLength(chunk.text)).toBeLessThanOrEqual(4_000);
  });

  it('gives the first words while they are being said, once per turn, to who asks for them', async () => {
    const { requests, connector } = heldServer();
    const session = await connector.startStream({ ...MONO_16K, earlyWords: true });
    const { chunks, done } = read(session);
    const pcm = room(5, [[1, 2]]);
    const second = 32_000;

    await speak(session, pcm.subarray(0, 1.9 * second));
    await settle();
    expect(requests).toHaveLength(1);
    // Half a second of speech and what came before it.
    expect((requests[0]!.wav.byteLength - 44) / second).toBeLessThan(1);
    requests[0]!.answer('Wait, I');
    await settle();
    expect(chunks).toEqual([{ type: 'partial', text: 'Wait, I' }]);

    await speak(session, pcm.subarray(1.9 * second));
    expect(requests).toHaveLength(2);
    requests[1]!.answer('Wait, I meant tomorrow.');
    await session.endInput();
    await done;
    expect(chunks.slice(1).map(({ type, text }) => [type, text])).toEqual([['final', 'Wait, I meant tomorrow.']]);
  });

  it('gives the first words of a turn only after the turn before it', async () => {
    const { requests, connector } = heldServer();
    const session = await connector.startStream({ ...MONO_16K, earlyWords: true });
    const { chunks, done } = read(session);

    await speak(session, room(6, [[1, 1], [3.5, 1]]));
    expect(requests).toHaveLength(4);
    requests[2]!.answer('And');
    await settle();
    requests[1]!.answer('One.');
    await settle();
    requests[3]!.answer('And two.');
    await session.endInput();
    await done;

    expect(chunks.map(({ type, text }) => [type, text])).toEqual([
      ['final', 'One.'], ['partial', 'And'], ['final', 'And two.'],
    ]);
  });

  it('takes the first words back when the whole turn holds none', async () => {
    const { requests, connector } = heldServer();
    const session = await connector.startStream({ ...MONO_16K, earlyWords: true });
    const { chunks, done } = read(session);

    await speak(session, room(4, [[1, 1]]));
    requests[0]!.answer('Mm');
    await settle();
    requests[1]!.answer('');
    await session.endInput();
    await done;

    expect(chunks).toEqual([{ type: 'partial', text: 'Mm' }, { type: 'partial', text: '' }]);
  });

  it('leaves out first words that come too late, are none, or cannot be had', async () => {
    const { requests, connector } = heldServer();
    const session = await connector.startStream({ ...MONO_16K, earlyWords: true });
    const { chunks, done } = read(session);

    await speak(session, room(10, [[1, 1], [3.5, 1], [6, 1], [8.5, 0.25]]));
    // Three turns with a beginning of their own, and a sound too short to have one.
    expect(requests).toHaveLength(7);
    requests[1]!.answer('One.');
    await settle();
    requests[0]!.answer('Late');
    requests[2]!.answer(' ');
    requests[4]!.fail(new Error('busy'));
    requests[3]!.answer('Two.');
    requests[5]!.answer('Three.');
    requests[6]!.answer('');
    await session.endInput();
    await done;

    expect(chunks.map(chunk => chunk.text)).toEqual(['One.', 'Two.', 'Three.']);
  });

  it('asks for whole turns only, unless somebody wants the first words', async () => {
    const { requests, connector } = heldServer();
    const session = await connector.startStream({ ...MONO_16K, interimResults: true });
    read(session);

    await speak(session, room(4, [[1, 1.5]]));

    expect(requests).toHaveLength(1);
    await session.cancel();
  });

  it('says nothing for a sound the server finds no words in', async () => {
    const connector = createBatchSttConnector({ id: 'instant', transcribe: async () => '  ' });
    const session = await connector.startStream(MONO_16K);
    const { chunks, done } = read(session);

    await speak(session, room(4, [[1, 1]]));
    await session.endInput();
    await done;

    expect(chunks).toEqual([]);
  });

  it('transcribes what is being said when the input ends, and then ends the transcripts', async () => {
    const { requests, connector } = heldServer();
    const session = await connector.startStream(MONO_16K);
    const { chunks, done } = read(session);

    await speak(session, room(2, [[0, 2]]));
    expect(requests).toHaveLength(0);
    await session.endInput();
    await session.endInput();
    expect(requests).toHaveLength(1);
    requests[0]!.answer('Right away.');
    await done;

    expect(chunks.map(chunk => chunk.text)).toEqual(['Right away.']);
    await expect(session.writeAudio(Buffer.alloc(640))).rejects.toThrow('stream is closed');
  });

  it.each(['cancel', 'signal'] as const)('stops everything on %s without an error', async (how) => {
    const { requests, connector } = heldServer();
    const outside = new AbortController();
    const session = await connector.startStream(MONO_16K, outside.signal);
    const { chunks, done } = read(session);
    await speak(session, room(4, [[1, 1]]));
    expect(requests[0]!.signal.aborted).toBe(false);

    if (how === 'cancel') await session.cancel('left the room');
    else outside.abort();
    await done;

    expect(chunks).toEqual([]);
    expect(requests[0]!.signal.aborted).toBe(true);
    await expect(session.writeAudio(Buffer.alloc(640))).rejects.toThrow('stream is closed');
    await session.endInput();
    expect(requests).toHaveLength(1);
  });

  it('fails the stream when one recording cannot be transcribed, after what was said before it', async () => {
    const { requests, connector } = heldServer();
    const session = await connector.startStream(MONO_16K);
    const { chunks, done } = read(session);

    await speak(session, room(10, [[1, 1], [3.5, 1], [6, 1]]));
    requests[1]!.fail(new Error('the model is gone'));
    await settle();
    requests[0]!.answer('This one arrived.');

    await expect(done).rejects.toThrow('the model is gone');
    expect(chunks.map(chunk => chunk.text)).toEqual(['This one arrived.']);
    expect(requests[2]!.signal.aborted).toBe(true);
    await expect(session.writeAudio(Buffer.alloc(640))).rejects.toThrow('stream is closed');
  });

  it('gives a silent server two bounded tries and then fails the stream', async () => {
    vi.useFakeTimers();
    const { requests, connector } = heldServer();
    const session = await connector.startStream(MONO_16K);
    const { done } = read(session);
    await speak(session, room(4, [[1, 1]]));

    await vi.advanceTimersByTimeAsync(45_000);

    await expect(done).rejects.toThrow('stt stage exceeded timeout budget');
    expect(requests).toHaveLength(2);
    expect(requests.every(request => request.signal.aborted)).toBe(true);
  });

  it('fails instead of collecting recordings for a server that has fallen behind', async () => {
    const { requests, connector } = heldServer();
    const session = await connector.startStream(MONO_16K);
    const { done } = read(session);
    const turns = Array.from({ length: 12 }, (_, turn): [number, number] => [1 + turn * 1.4, 0.4]);

    await expect(speak(session, room(18, turns))).rejects.toThrow('stream is closed');

    await expect(done).rejects.toThrow('fell behind: 8 recordings are waiting');
    expect(requests).toHaveLength(8);
    expect(requests.every(request => request.signal.aborted)).toBe(true);
  });

  it('refuses compressed audio it cannot listen to', async () => {
    const { connector } = heldServer();

    await expect(connector.startStream({ ...MONO_16K, encoding: 'opus' })).rejects.toThrow(
      'STT provider "held" takes PCM16 audio, not opus',
    );
  });
});
