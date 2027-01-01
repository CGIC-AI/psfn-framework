"""Says the spoken line with Piper, and writes it with cues that come from the lengths the voice gave to each sound.

    docker build -t spoken-line . && docker run --network none --name spoken-line spoken-line
    docker cp spoken-line:/out/. ..

The voice breathes differently every time, so each run sounds a little different: sound and cues always belong together.
"""
import hashlib
import json
import wave
from pathlib import Path

import numpy as np
from piper_tts import PiperVoice, SynthesisConfig

TEXT = "Hello! It's good to see you."
RATE = 24_000
OUT = Path('/out')
#: The mouth that goes with each sound, as the phonemizer writes them: a vowel, and how far it opens.
MOUTHS = {
    'oʊ': ('oh', 0.8), 'əʊ': ('oh', 0.8), 'ə': ('ou', 0.35), 'ɐ': ('aa', 0.35), 'o': ('oh', 0.8), 'ʊ': ('ou', 0.55), 'ɪ': ('ih', 0.5), 'i': ('ih', 0.65), 'u': ('ou', 0.75),
    'ɛ': ('ee', 0.6), 'e': ('ee', 0.6), 'a': ('aa', 0.8), 'l': ('ih', 0.2), 'j': ('ih', 0.3), 's': ('ih', 0.12), 'z': ('ih', 0.12),
}
#: The voice gives time of their own to marks: one belongs to the sound before it, the others to the sound after them.
LONGER = 'ː'
STRESS = 'ˈˌ'
#: Glides that are one sound with the vowel before them.
GLIDES = ('oʊ', 'əʊ')
#: Where no sound is: the beginning and the end of a sentence, and what is between words.
NOTHING = '^$ .!,?'
#: A cue at least this often, in samples, because a mouth shape that nothing renews fades.
RENEW = 0.08 * RATE
#: Silence that stays before the first and after the last sound, in seconds.
ROOM = (0.1, 0.16)


def resampled(samples, rate):
    """The same sound with RATE samples a second. Both lengths are whole periods of the two rates."""
    step = np.gcd(rate, RATE)
    (up, down) = (RATE // step, rate // step)
    padded = np.pad(samples, (0, -len(samples) % down))
    spectrum = np.fft.rfft(padded)
    count = len(padded) * up // down
    wide = np.zeros(count // 2 + 1, complex)
    wide[:len(spectrum)] = spectrum
    return np.fft.irfft(wide, count) * up / down


def sounds_of(chunk, start):
    """Each sound of a sentence with the sample where it begins and ends."""
    found = []
    at = start
    waiting = None
    for alignment in chunk.phoneme_alignments:
        end = at + alignment.num_samples
        name = alignment.phoneme
        if name in STRESS:
            waiting = at if waiting is None else waiting
        elif found and name == LONGER:
            found[-1][2] = end
        elif found and waiting is None and found[-1][0] + name in GLIDES:
            found[-1][0] += name
            found[-1][2] = end
        else:
            found.append([name, at if waiting is None else waiting, end])
            waiting = None
        at = end
    return found


voice = PiperVoice.load('/voice/voice.onnx', include_alignments=True)
chunks = list(voice.synthesize(TEXT, SynthesisConfig(length_scale=1.2, noise_scale=0.667, noise_w_scale=0.8), include_alignments=True))
rate = chunks[0].sample_rate
pieces, sounds, length = [], [], 0
for number, chunk in enumerate(chunks):
    if number > 0:
        pause = np.zeros(int(0.12 * rate))
        pieces.append(pause)
        length += len(pause)
    sounds += sounds_of(chunk, length)
    pieces.append(chunk.audio_float_array)
    length += len(chunk.audio_float_array)
whole = np.concatenate(pieces).astype(float)

# Only a little room stays before the first sound and after the last.
loud = np.convolve(np.abs(whole), np.ones(220) / 220, 'same') > 0.006 * np.abs(whole).max() / 0.7
first = max(0, int(np.argmax(loud)) - int(ROOM[0] * rate))
last = min(len(whole), len(loud) - int(np.argmax(loud[::-1])) + int(ROOM[1] * rate))
samples = resampled(whole[first:last], rate)
edge = int(0.01 * RATE)
samples[:edge] *= np.linspace(0, 1, edge)
samples[-edge:] *= np.linspace(1, 0, edge)
samples = np.round(samples / np.abs(samples).max() * 0.7 * 32_767).astype('<i2')


def placed(at):
    return int(np.clip((at - first) * RATE / rate, 0, len(samples) - 1))


sounds = [(name, placed(begin), placed(end)) for name, begin, end in sounds if name not in NOTHING]
cues = []
for name, begin, end in sounds:
    if name not in MOUTHS or end - begin < 2:
        continue
    vowel, weight = MOUTHS[name]
    # Lips arrive in the first quarter of a sound and leave in the last.
    (arrive, leave) = (begin + (end - begin) / 4, end - (end - begin) / 4)
    steps = int(np.ceil((leave - arrive) / RENEW))
    cues += [{'at': round(arrive + (leave - arrive) * step / max(1, steps)), 'vowel': vowel, 'weight': weight} for step in range(steps + 1)]


def loudness(at):
    return float(np.sqrt(np.mean(samples[max(0, at - 240):at + 240].astype(float) ** 2)))


# Shut where nothing is heard between the sentences and after the last: as soon as the sound has gone after a cue.
gaps = [(one, other) for one, other in zip(cues, [*cues[1:], {'at': len(samples)}], strict=True) if other['at'] - one['at'] > RENEW]
for one, other in gaps:
    silent = next((at for at in range(one['at'], other['at'] - 240, 120) if loudness(at) < 400), None)
    if silent is not None:
        cues.append({'at': silent, 'vowel': one['vowel'], 'weight': 0})
cues.sort(key=lambda cue: cue['at'])

OUT.mkdir(exist_ok=True)
with wave.open(str(OUT / 'line.spoken.wav'), 'wb') as file:
    file.setnchannels(1)
    file.setsampwidth(2)
    file.setframerate(RATE)
    file.writeframes(samples.tobytes())
about = {
    'text': TEXT, 'sound': 'line.spoken.wav', 'rate': RATE, 'samples': len(samples),
    'origin': 'Spoken by Piper 1.9.3 with its voice en_US-ljspeech-high, which was trained on LJ Speech, recordings in the public domain. Made by spoken/speak.py.',
    'voice': hashlib.sha256(Path('/voice/voice.onnx').read_bytes()).hexdigest(),
}
lines = [f'  {json.dumps(key)}: {json.dumps(value)},' for key, value in about.items()]
lines += ['  "sounds": [', ',\n'.join(f'    {json.dumps({"at": begin, "to": end, "sound": name}, ensure_ascii=False)}' for name, begin, end in sounds), '  ],']
lines += ['  "cues": [', ',\n'.join(f'    {json.dumps(cue)}' for cue in cues), '  ]']
(OUT / 'line.spoken.json').write_text('{\n' + '\n'.join(lines) + '\n}\n', encoding='utf8')
print(f'line.spoken.wav  {len(samples) / RATE:.2f} s, {len(cues)} cues')
