import { describe, expect, it } from 'vitest';
import { createPcm16leMonoConverter, createWavFromPcm16le } from './audio.js';

describe('createWavFromPcm16le', () => {
  it('builds a valid WAV header and appends PCM bytes', () => {
    const pcm = Buffer.from([0x00, 0x00, 0xff, 0x7f, 0x00, 0x80, 0x34, 0x12]);
    const wav = createWavFromPcm16le(pcm, 48_000, 2);

    expect(wav.subarray(0, 4).toString('ascii')).toBe('RIFF');
    expect(wav.subarray(8, 12).toString('ascii')).toBe('WAVE');
    expect(wav.subarray(12, 16).toString('ascii')).toBe('fmt ');
    expect(wav.subarray(36, 40).toString('ascii')).toBe('data');
    expect(wav.readUInt32LE(4)).toBe(36 + pcm.length);
    expect(wav.readUInt16LE(22)).toBe(2);
    expect(wav.readUInt32LE(24)).toBe(48_000);
    expect(wav.readUInt16LE(34)).toBe(16);
    expect(wav.readUInt32LE(40)).toBe(pcm.length);
    expect(wav.subarray(44)).toEqual(pcm);
  });
});

describe('createPcm16leMonoConverter', () => {
  function tone(input: {
    hz: number; sampleRateHz: number; channels?: number; seconds?: number;
  }): Buffer {
    const channels = input.channels ?? 1;
    const frames = Math.round((input.seconds ?? 0.5) * input.sampleRateHz);
    const pcm = Buffer.alloc(frames * channels * 2);
    for (let frame = 0; frame < frames; frame += 1) {
      const sample = Math.round(10_000 * Math.sin((2 * Math.PI * input.hz * frame) / input.sampleRateHz));
      for (let channel = 0; channel < channels; channel += 1) {
        pcm.writeInt16LE(sample, (frame * channels + channel) * 2);
      }
    }
    return pcm;
  }

  /** Amplitude of one frequency, measured away from the edges of the signal. */
  function amplitudeAt(pcm: Buffer, hz: number, sampleRateHz: number): number {
    const frames = pcm.byteLength / 2;
    const edge = Math.round(sampleRateHz * 0.05);
    let real = 0;
    let imaginary = 0;
    for (let frame = edge; frame < frames - edge; frame += 1) {
      const angle = (2 * Math.PI * hz * frame) / sampleRateHz;
      const sample = pcm.readInt16LE(frame * 2);
      real += sample * Math.cos(angle);
      imaginary += sample * Math.sin(angle);
    }
    return (2 * Math.hypot(real, imaginary)) / (frames - 2 * edge);
  }

  it('brings 48 kHz stereo speech down to 16 kHz mono without changing it', () => {
    const converted = createPcm16leMonoConverter({ sampleRateHz: 48_000, channels: 2 }, 16_000)(
      tone({ hz: 1_000, sampleRateHz: 48_000, channels: 2 }),
    );

    expect(converted.byteLength / 2 / 16_000).toBeCloseTo(0.5, 2);
    expect(amplitudeAt(converted, 1_000, 16_000)).toBeGreaterThan(9_800);
    // Aligned in time: the tone starts at the first sample, not a filter later.
    expect(converted.readInt16LE(4 * 2)).toBeGreaterThan(9_000);
  });

  it('removes what the lower rate cannot carry instead of folding it into speech', () => {
    // 15 kHz sampled at 16 kHz would show up as a 1 kHz tone.
    const converted = createPcm16leMonoConverter({ sampleRateHz: 48_000, channels: 1 }, 16_000)(
      tone({ hz: 15_000, sampleRateHz: 48_000 }),
    );

    expect(amplitudeAt(converted, 1_000, 16_000)).toBeLessThan(20);
  });

  it('doubles 24 kHz speech for a 48 kHz player without adding a mirror tone', () => {
    const converted = createPcm16leMonoConverter({ sampleRateHz: 24_000, channels: 1 }, 48_000)(
      tone({ hz: 3_000, sampleRateHz: 24_000 }),
    );

    expect(converted.byteLength / 2 / 48_000).toBeCloseTo(0.5, 2);
    expect(amplitudeAt(converted, 3_000, 48_000)).toBeGreaterThan(9_800);
    expect(amplitudeAt(converted, 21_000, 48_000)).toBeLessThan(20);
  });

  it.each([
    [48_000, 2, 16_000],
    [24_000, 1, 48_000],
    [44_100, 1, 16_000],
    [16_000, 1, 16_000],
  ])('gives the same bytes for %d Hz x%d however the stream is cut', (from, channels, to) => {
    const pcm = tone({ hz: 700, sampleRateHz: from, channels, seconds: 0.1 });
    const whole = createPcm16leMonoConverter({ sampleRateHz: from, channels }, to)(pcm);

    const convert = createPcm16leMonoConverter({ sampleRateHz: from, channels }, to);
    const pieces: Buffer[] = [];
    let size = 1;
    for (let offset = 0; offset < pcm.byteLength; offset += size, size = (size * 7) % 331) {
      pieces.push(convert(pcm.subarray(offset, offset + size)));
    }

    expect(Buffer.concat(pieces).equals(whole)).toBe(true);
    if (from === to) expect(whole.equals(pcm)).toBe(true);
  });

  it('clips instead of wrapping around when the filter overshoots a full-scale signal', () => {
    const square = Buffer.alloc(4_800 * 2);
    for (let frame = 0; frame < 4_800; frame += 1) {
      square.writeInt16LE(Math.floor(frame / 40) % 2 === 0 ? 32_767 : -32_768, frame * 2);
    }

    const converted = createPcm16leMonoConverter({ sampleRateHz: 24_000, channels: 1 }, 48_000)(square);

    // Well inside a positive half-wave: a wrapped sample would be negative.
    for (let frame = 10; frame < 70; frame += 1) {
      expect(converted.readInt16LE((3_200 + frame) * 2)).toBeGreaterThan(20_000);
    }
  });
});
