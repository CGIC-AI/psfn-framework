import { describe, expect, it } from 'vitest';
import { burst, heldNote, mixToPcm, roomNoise, voice } from './generated-audio.test-support.js';
import { SpeechTurnDetector, type SpeechPiece } from './speech-turn-detector.js';

const BYTES_PER_MS = 32;
const QUIET_ROOM = -62;

function detect(pcm: Buffer, chunkBytes = 3_200): SpeechPiece[] {
  const detector = new SpeechTurnDetector();
  const pieces: SpeechPiece[] = [];
  for (let offset = 0; offset < pcm.byteLength; offset += chunkBytes) {
    pieces.push(...detector.push(pcm.subarray(offset, offset + chunkBytes)));
  }
  return [...pieces, ...detector.flush()];
}

/** Each expected turn as [start, end] in seconds, matched within `toleranceMs`. */
function expectTurns(pieces: SpeechPiece[], expected: Array<[number, number]>, toleranceMs = 80): void {
  const found = pieces.map(({ startMs, endMs }) => [startMs / 1_000, endMs / 1_000]);
  expect(found, JSON.stringify(found)).toHaveLength(expected.length);
  expected.forEach(([start, end], index) => {
    expect(Math.abs(pieces[index]!.startMs - start * 1_000), `start of ${JSON.stringify(found)}`).toBeLessThanOrEqual(toleranceMs);
    expect(Math.abs(pieces[index]!.endMs - end * 1_000), `end of ${JSON.stringify(found)}`).toBeLessThanOrEqual(toleranceMs);
  });
}

/** How much of the audio between two moments is in none of the recordings. */
function unsentMs(pcm: Buffer, pieces: SpeechPiece[], fromMs: number, toMs: number): number {
  const sent = pieces.map(piece => {
    const start = pcm.indexOf(piece.pcm) / BYTES_PER_MS;
    return { start, end: start + piece.pcm.byteLength / BYTES_PER_MS };
  });
  let unsent = 0;
  for (let ms = fromMs; ms < toMs; ms += 10) {
    if (!sent.some(({ start, end }) => ms >= start && ms + 10 <= end)) unsent += 10;
  }
  return unsent;
}

describe('SpeechTurnDetector', () => {
  it('finds each turn in a quiet room, with a lead-in and a tail around the speech', () => {
    const pcm = mixToPcm(roomNoise(9, QUIET_ROOM), [[1.2, voice(1.7, -24)], [5, voice(0.3, -24)]]);

    const pieces = detect(pcm);

    expectTurns(pieces, [[1.2, 2.9], [5, 5.3]]);
    for (const piece of pieces) {
      expect(piece.endsTurn).toBe(true);
      // The bytes are the original audio from 300 ms before to 300 ms after.
      const from = (piece.startMs - 300) * BYTES_PER_MS;
      const to = (piece.endMs + 300) * BYTES_PER_MS;
      expect(piece.pcm.equals(pcm.subarray(from, to))).toBe(true);
    }
  });

  it('reports a turn as soon as the pause after it is long enough', () => {
    const pcm = mixToPcm(roomNoise(6, QUIET_ROOM), [[1, voice(1, -24)]]);
    const detector = new SpeechTurnDetector();

    let heardAtMs = 0;
    for (let offset = 0; heardAtMs === 0 && offset < pcm.byteLength; offset += 640) {
      if (detector.push(pcm.subarray(offset, offset + 640)).length > 0) heardAtMs = offset / BYTES_PER_MS;
    }

    expect(heardAtMs).toBeGreaterThan(2_600);
    expect(heardAtMs).toBeLessThan(2_800);
  });

  it('learns a loud room and then finds speech in it', () => {
    // Loud from the first sample: that sounds like speech until the room is
    // known, which costs one recording of noise and nothing after it.
    const pieces = detect(mixToPcm(roomNoise(14, -34), [[6, voice(2, -20)], [10, voice(1, -20)]]));

    expect(pieces[0]!.startMs).toBeLessThan(100);
    expect(pieces[0]!.endMs).toBeLessThan(3_500);
    expectTurns(pieces.slice(1), [[6, 8], [10, 11]], 120);
  });

  it('hears speech that starts with the stream, before the room is known', () => {
    expectTurns(detect(mixToPcm(roomNoise(4, QUIET_ROOM), [[0, voice(2, -24)]])), [[0, 2]]);
  });

  it('ignores a cough that is too short to be a word', () => {
    expect(detect(mixToPcm(roomNoise(5, QUIET_ROOM), [[2, burst(0.12, -18)]]))).toEqual([]);
  });

  it('ignores typing', () => {
    const clicks = Array.from({ length: 30 }, (_, key): [number, Float64Array] => [
      0.5 + key * 0.17, burst(0.015, -20),
    ]);

    expect(detect(mixToPcm(roomNoise(7, QUIET_ROOM), clicks))).toEqual([]);
  });

  it('does not hear a hum or an offset in the microphone as sound', () => {
    const faulty = roomNoise(10, QUIET_ROOM).map((sample, index) => (
      sample + 0.02 + 0.004 * Math.sin((2 * Math.PI * 50 * index) / 16_000)
    ));

    expect(detect(mixToPcm(faulty, []))).toEqual([]);
    expectTurns(detect(mixToPcm(faulty, [[5, voice(1.5, -36)]])), [[5, 6.5]]);
  });

  it('ignores a room that only swells and fades', () => {
    expect(detect(mixToPcm(roomNoise(20, -56), []))).toEqual([]);
  });

  it('keeps a sentence with a pause for thought together, and splits at a real pause', () => {
    const room = roomNoise(8, QUIET_ROOM);

    expectTurns(detect(mixToPcm(room, [[1, voice(1.2, -24)], [2.65, voice(1, -24)]])), [[1, 3.65]]);
    expectTurns(
      detect(mixToPcm(room, [[1, voice(1.2, -24)], [3.2, voice(1, -24)]])),
      [[1, 2.2], [3.2, 4.2]],
    );
  });

  it.each([2.7, 3.6])('hears a soft second person after a loud first one, from %s s on', (start) => {
    const pieces = detect(mixToPcm(roomNoise(8, QUIET_ROOM), [
      [1, voice(1.5, -14, 110)],
      [start, voice(1.5, -38, 210)],
    ]));

    expectTurns(pieces, [[1, 2.5], [start, start + 1.5]]);
  });

  it.each<[string, Array<[number, Float64Array]>, number, number]>([
    ['a much softer person who answers after 100 ms', [[1, voice(1, -18)], [2.1, voice(0.4, -40)]], 2_100, 2_500],
    ['a much softer person who answers after 240 ms', [[1, voice(1, -18)], [2.24, voice(0.4, -40)]], 2_240, 2_640],
    ['a sentence whose last words are much softer', [[1, voice(1, -18)], [2, voice(0.6, -39)]], 1_000, 2_600],
    ['soft speech right after a knock', [[1, burst(0.12, -8)], [1.18, voice(2, -32)]], 1_180, 3_180],
    ['soft speech with a knock in the middle', [[1, voice(2, -38)], [1.8, burst(0.12, -8)]], 1_000, 3_000],
  ])('sends all of %s', (_name, sounds, fromMs, toMs) => {
    const pcm = mixToPcm(roomNoise(5, QUIET_ROOM), sounds);

    expect(unsentMs(pcm, detect(pcm), fromMs, toMs)).toBe(0);
    // The same when the stream ends with the last word.
    const cut = pcm.subarray(0, toMs * BYTES_PER_MS);
    expect(unsentMs(cut, detect(cut), fromMs, toMs)).toBe(0);
  });

  it.each([0.2, 0.5])('keeps an ending that fades for %s s with its sentence', (seconds) => {
    const pcm = mixToPcm(roomNoise(5, QUIET_ROOM), [[1, voice(1, -18)], [2, voice(seconds, -40)]]);

    const pieces = detect(pcm);

    expectTurns(pieces, [[1, 2 + seconds]]);
    expect(unsentMs(pcm, pieces, 700, (2.2 + seconds) * 1_000)).toBe(0);
  });

  it('ends a turn although a television goes on talking in the background', () => {
    const pieces = detect(mixToPcm(roomNoise(10, QUIET_ROOM), [
      [0.5, voice(9, -46, 180)],
      [3, voice(2, -18, 110)],
    ]));

    const turn = pieces.find(piece => piece.endMs > 4_500 && piece.endMs < 6_000);
    expect(turn?.endMs).toBeGreaterThan(4_900);
    expect(turn?.endMs).toBeLessThan(5_150);
  });

  it('does not take a held note for the room', () => {
    // Longer than the time in which a quiet stretch of room is forgotten.
    expectTurns(detect(mixToPcm(roomNoise(12, QUIET_ROOM), [[2, heldNote(6, -24)]])), [[2, 8]]);
  });

  it('is not thrown by packets lost in a loud room', () => {
    const pcm = mixToPcm(roomNoise(12, -36), [[6, voice(2, -20)]]);
    for (let ms = 330; ms < 12_000; ms += 700) pcm.fill(0, ms * BYTES_PER_MS, (ms + 20) * BYTES_PER_MS);

    expectTurns(detect(pcm).slice(1), [[6, 8]], 120);
  });

  it('splits a long monologue at quiet points and marks only its last piece as the end', () => {
    // Four voices with breaths of 300 ms, too short to end a turn.
    const breaths = [14.3, 27.1, 41.4];
    const pcm = mixToPcm(roomNoise(60, QUIET_ROOM), [
      [1, voice(13.3, -24)], [14.6, voice(12.5, -24)], [27.4, voice(14, -24)], [41.7, voice(13, -24)],
    ]);

    const pieces = detect(pcm);

    expect(pieces.map(piece => piece.endsTurn)).toEqual([false, true]);
    expect(pieces[1]!.startMs).toBe(pieces[0]!.endMs);
    expect(breaths.some(breath => (
      pieces[0]!.endMs >= breath * 1_000 && pieces[0]!.endMs <= breath * 1_000 + 300
    )), `cut at ${pieces[0]!.endMs}`).toBe(true);
    // Together the pieces are the original audio: nothing lost, nothing twice.
    const from = (pieces[0]!.startMs - 300) * BYTES_PER_MS;
    expect(Buffer.concat(pieces.map(piece => piece.pcm)).equals(
      pcm.subarray(from, (pieces[1]!.endMs + 300) * BYTES_PER_MS),
    )).toBe(true);
  });

  it('ends a turn of speech that never pauses after two minutes', () => {
    const pieces = detect(mixToPcm(roomNoise(170, QUIET_ROOM), [[1, voice(165, -24)]]));

    const firstEnd = pieces.findIndex(piece => piece.endsTurn);
    expect(firstEnd).toBe(3);
    expect(pieces[firstEnd]!.endMs).toBeLessThan(122_000);
    expect(pieces.at(-1)!.endsTurn).toBe(true);
    for (const piece of pieces) expect(piece.pcm.byteLength).toBeLessThanOrEqual(30_000 * BYTES_PER_MS);
  });

  it('returns what is being said when the stream ends without a pause', () => {
    const pcm = mixToPcm(roomNoise(3, QUIET_ROOM), [[1, voice(1.99, -24)]]);

    expectTurns(detect(pcm), [[1, 3]]);
  });

  it('gives the same turns however the audio is cut into chunks', () => {
    const pcm = mixToPcm(roomNoise(7, QUIET_ROOM), [[1.2, voice(1.7, -24)], [4.4, voice(1, -30)]]);

    const whole = detect(pcm, pcm.byteLength);

    expect(whole).toHaveLength(2);
    for (const chunkBytes of [2, 638, 640, 4_096]) expect(detect(pcm, chunkBytes)).toEqual(whole);
  });
});
