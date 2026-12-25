import { describe, expect, it } from 'vitest';
import {
  companionUiAudioStreamAfter,
  companionUiAudioStreamName,
  CompanionUiAudioProtocolError,
  encodeCompanionUiAudioChunk,
  parseCompanionUiAudioChunk,
  parseCompanionUiAudioControlFrame,
  parseCompanionUiAudioServerFrame,
} from './companion-ui-audio.js';

describe('Companion UI audio wire contract', () => {
  it('round-trips ordered PCM16 chunks without carrying browser authority', () => {
    const pcm = Uint8Array.of(0x34, 0x12, 0xcc, 0xff);

    expect(parseCompanionUiAudioChunk(encodeCompanionUiAudioChunk(7, pcm))).toEqual({
      sequence: 7,
      pcm,
    });
  });

  it('accepts only exact start and stop control frames', () => {
    expect(parseCompanionUiAudioControlFrame(JSON.stringify({
      schemaVersion: 1,
      type: 'audio.start',
      requestId: 'z02-stream-1',
    }))).toEqual({ schemaVersion: 1, type: 'audio.start', requestId: 'z02-stream-1' });
    expect(parseCompanionUiAudioControlFrame(JSON.stringify({
      schemaVersion: 1,
      type: 'audio.interrupt',
      requestId: 'z02-stream-1',
    }))).toEqual({ schemaVersion: 1, type: 'audio.interrupt', requestId: 'z02-stream-1' });
    expect(parseCompanionUiAudioControlFrame(JSON.stringify({
      schemaVersion: 1,
      type: 'audio.stop',
      requestId: 'z02-stream-1',
    }))).toEqual({ schemaVersion: 1, type: 'audio.stop', requestId: 'z02-stream-1' });

    for (const frame of [
      { schemaVersion: 1, type: 'audio.start', requestId: 'z02-stream-1', deviceId: 'browser-device' },
      { schemaVersion: 1, type: 'audio.start', requestId: 'z02-stream-1', sessionId: 'browser-session' },
      { schemaVersion: 1, type: 'audio.start', requestId: 'z02-stream-1', channelId: 'browser-channel' },
      { schemaVersion: 1, type: 'audio.start', requestId: '../other' },
      { schemaVersion: 1, type: 'audio.pause', requestId: 'z02-stream-1' },
    ]) {
      expect(() => parseCompanionUiAudioControlFrame(JSON.stringify(frame)))
        .toThrow(CompanionUiAudioProtocolError);
    }
  });

  it('names the stream before in a name that an older gateway takes, and that does not grow', () => {
    const [first, second, third] = [1, 2, 3].map(digit => `${digit}`.repeat(8) + '-1111-4111-8111-111111111111') as [string, string, string];
    expect(companionUiAudioStreamName(first)).toEqual({ name: first });
    const next = companionUiAudioStreamAfter(second, first);
    expect(companionUiAudioStreamName(next)).toEqual({ name: second, former: first });
    const last = companionUiAudioStreamAfter(third, next);
    expect(companionUiAudioStreamName(last)).toEqual({ name: third, former: second });
    expect(parseCompanionUiAudioControlFrame(JSON.stringify({ schemaVersion: 1, type: 'audio.start', requestId: last })).requestId).toBe(last);
  });

  it('says how much of the stream before is taken, and only when it is ready', () => {
    const ready = { schemaVersion: 1, type: 'audio.ready', requestId: 'b:after:a', taken: 12 };
    expect(parseCompanionUiAudioServerFrame(ready)).toEqual(ready);
    for (const wrong of [{ taken: -1 }, { taken: 0.5 }, { taken: '12' }, { type: 'audio.stopped' }]) {
      expect(parseCompanionUiAudioServerFrame({ ...ready, ...wrong })).toBeUndefined();
    }
  });

  it('rejects malformed, empty, and non-PCM16 binary chunks', () => {
    expect(() => encodeCompanionUiAudioChunk(0, Uint8Array.of(1)))
      .toThrow(CompanionUiAudioProtocolError);
    expect(() => parseCompanionUiAudioChunk(Uint8Array.of(0x50, 0x53, 0x5a, 0x41)))
      .toThrow(CompanionUiAudioProtocolError);
    const malformed = encodeCompanionUiAudioChunk(0, Uint8Array.of(0, 0));
    malformed[0] = 0;
    expect(() => parseCompanionUiAudioChunk(malformed)).toThrow(CompanionUiAudioProtocolError);
  });

  it('parses only correlated server acknowledgements', () => {
    expect(parseCompanionUiAudioServerFrame({
      schemaVersion: 1,
      type: 'audio.ready',
      requestId: 'z02-stream-1',
    })).toEqual({ schemaVersion: 1, type: 'audio.ready', requestId: 'z02-stream-1' });
    expect(parseCompanionUiAudioServerFrame({
      schemaVersion: 1,
      type: 'audio.ack',
      requestId: 'z02-stream-1',
      sequence: 9,
    })).toEqual({
      schemaVersion: 1,
      type: 'audio.ack',
      requestId: 'z02-stream-1',
      sequence: 9,
    });
    expect(parseCompanionUiAudioServerFrame({
      schemaVersion: 1,
      type: 'audio.stopped',
      requestId: 'z02-stream-1',
    })).toEqual({ schemaVersion: 1, type: 'audio.stopped', requestId: 'z02-stream-1' });
    expect(parseCompanionUiAudioServerFrame({
      schemaVersion: 1,
      type: 'audio.failed',
      requestId: 'z02-stream-1',
    })).toEqual({ schemaVersion: 1, type: 'audio.failed', requestId: 'z02-stream-1' });
    expect(parseCompanionUiAudioServerFrame({
      schemaVersion: 1,
      type: 'audio.ready',
      requestId: 'z02-stream-1',
      deviceId: 'smuggled',
    })).toBeUndefined();
  });
});
