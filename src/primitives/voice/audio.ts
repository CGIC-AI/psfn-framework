export function createWavFromPcm16le(
  pcmData: Buffer,
  sampleRate: number,
  channels: number,
): Buffer {
  const bitsPerSample = 16;
  const blockAlign = channels * (bitsPerSample / 8);
  const byteRate = sampleRate * blockAlign;
  const header = Buffer.alloc(44);

  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcmData.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM format
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcmData.length, 40);

  return Buffer.concat([header, pcmData]);
}

/** Reach of the low-pass on each side, in periods of the lower sample rate. */
const LOW_PASS_REACH = 16;

function designLowPass(up: number, down: number): Float64Array {
  const widest = Math.max(up, down);
  if (widest === 1) return Float64Array.of(1);
  const reach = LOW_PASS_REACH * widest;
  // Just below the lower Nyquist frequency, so the roll-off ends there.
  const cutoff = 0.92 / widest;
  return Float64Array.from({ length: 2 * reach + 1 }, (_, tap) => {
    const x = Math.PI * cutoff * (tap - reach);
    const hann = 0.5 + 0.5 * Math.cos((Math.PI * (tap - reach)) / reach);
    return up * cutoff * hann * (x === 0 ? 1 : Math.sin(x) / x);
  });
}

/**
 * Turns a stream of interleaved PCM16LE into mono PCM16LE at another sample
 * rate. Chunks may be cut anywhere, even inside a sample. The windowed-sinc
 * low-pass keeps sounds above the new band from folding down into speech.
 */
export function createPcm16leMonoConverter(
  input: { sampleRateHz: number; channels: number },
  outputSampleRateHz: number,
): (chunk: Uint8Array) => Buffer {
  let divisor = input.sampleRateHz;
  for (let rest = outputSampleRateHz; rest > 0;) [divisor, rest] = [rest, divisor % rest];
  const up = outputSampleRateHz / divisor;
  const down = input.sampleRateHz / divisor;
  const lowPass = designLowPass(up, down);
  const frameBytes = input.channels * 2;
  const historyFrames = Math.ceil(lowPass.length / up);

  let carry = Buffer.alloc(0);
  let history = new Float64Array(historyFrames);
  // Next output, counted in upsampled steps from the start of `history`. It
  // starts half a filter late, so the output lines up with the input in time.
  let position = historyFrames * up + (lowPass.length - 1) / 2;

  return (chunk) => {
    const bytes = Buffer.concat([carry, chunk]);
    const frames = Math.floor(bytes.byteLength / frameBytes);
    carry = bytes.subarray(frames * frameBytes);

    const mono = new Float64Array(history.length + frames);
    mono.set(history);
    for (let frame = 0; frame < frames; frame += 1) {
      let sum = 0;
      for (let channel = 0; channel < input.channels; channel += 1) {
        sum += bytes.readInt16LE(frame * frameBytes + channel * 2);
      }
      mono[history.length + frame] = sum / input.channels;
    }

    const output = Buffer.alloc(Math.max(0, Math.ceil((mono.length * up - position) / down)) * 2);
    for (let offset = 0; offset < output.byteLength; offset += 2) {
      let value = 0;
      let source = Math.floor(position / up);
      for (let tap = position % up; tap < lowPass.length; tap += up) {
        value += lowPass[tap]! * mono[source]!;
        source -= 1;
      }
      output.writeInt16LE(Math.round(Math.min(32_767, Math.max(-32_768, value))), offset);
      position += down;
    }

    const used = mono.length - historyFrames;
    history = mono.slice(used);
    position -= used * up;
    return output;
  };
}
