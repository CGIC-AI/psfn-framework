import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  mixToPcm,
  roomNoise,
  voice,
} from '../../primitives/voice/connectors/stt/generated-audio.test-support.js';
import type { CompanionScreen } from '../../shared/contracts/companion-screen.js';
import { encodeCompanionUiAudioChunk } from '../../shared/contracts/companion-ui-audio.js';
import {
  COMPANION_ONE,
  COMPANION_TWO,
  eventually,
  PERSON_ONE,
  PERSON_TWO,
  startCompanionUiSurface,
  type CompanionUiSurface,
  type SurfaceFrame,
  type SurfaceSocket,
} from './__tests__/companion-ui-surface.js';
import {
  SPOKEN_MS_PER_CHARACTER,
  SPOKEN_RATE_HZ,
  startFakeSpeechServer,
  type FakeSpeechServer,
} from './__tests__/fake-speech-server.js';

const SENTENCES = [
  'I dreamt of a quiet lake.',
  'There was a small boat on it.',
  'You were rowing it, of course.',
  'I had brought the sandwiches.',
];
const STORY = SENTENCES.join(' ');
const CHUNK_BYTES = 640;

interface HeardClip {
  readonly durationMs: number;
  /** Index of the frame that ended it. */
  readonly at: number;
}

/** Plays the frames back as a browser would: one WAV file for each closed bracket. */
function heard(frames: readonly SurfaceFrame[]): HeardClip[] {
  const clips: HeardClip[] = [];
  let open: Buffer[] | null = null;
  frames.forEach((frame, at) => {
    const event = frame.event as { type: string; data: unknown } | undefined;
    if (event?.type === 'text' && event.data === 'audio-init') open = [];
    if (event?.type === 'audio') open!.push(Buffer.from(String(event.data), 'base64'));
    if (event?.type === 'action') open = null;
    if (event?.type !== 'text' || event.data !== 'audio-end') return;
    const wav = Buffer.concat(open!);
    open = null;
    expect(wav.toString('latin1', 0, 4) + wav.toString('latin1', 8, 12)).toBe('RIFFWAVE');
    expect(wav.readUInt32LE(24)).toBe(SPOKEN_RATE_HZ);
    expect(wav.readUInt32LE(40)).toBe(wav.byteLength - 44);
    clips.push({ durationMs: ((wav.byteLength - 44) / 2 / SPOKEN_RATE_HZ) * 1_000, at });
  });
  return clips;
}

const lengths = (sentences: readonly string[]) => sentences.map(text => text.length * SPOKEN_MS_PER_CHARACTER);
const heardLengths = (socket: SurfaceSocket) => heard(socket.frames).map(clip => Math.round(clip.durationMs));

describe('A browser that hears her', () => {
  let surface: CompanionUiSurface;
  let provider: FakeSpeechServer;

  beforeEach(async () => {
    provider = await startFakeSpeechServer();
    surface = await startCompanionUiSurface({
      config: provider.settings,
      mayUseProviders: companionId => companionId !== COMPANION_TWO,
    });
    for (const companion of [COMPANION_ONE, COMPANION_TWO]) {
      surface.authority.grant(PERSON_ONE, companion, 'owner');
    }
    surface.authority.grant(PERSON_TWO, COMPANION_ONE, 'member');
    surface.agent(COMPANION_ONE).respond = async () => STORY;
  });

  afterEach(async () => {
    await surface.close();
    await provider.close();
  });

  async function open(person = PERSON_ONE, ...capabilities: string[]) {
    const token = surface.authority.signIn(person);
    const socket = await surface.openBrowser(COMPANION_ONE, token);
    const ready = await socket.configure('reply.deltas.v1', ...capabilities);
    return { socket, token, ready };
  }

  /** A microphone on a live socket: it sends 20 ms at a time, no faster than the gateway takes them. */
  async function microphone(socket: SurfaceSocket, requestId = 'microphone') {
    socket.sendRaw({ schemaVersion: 1, type: 'audio.start', requestId });
    await socket.next(frame => frame.type === 'audio.ready' && frame.requestId === requestId);
    let sequence = 0;
    return {
      hears: async (pcm: Buffer) => {
        for (let offset = 0; offset + CHUNK_BYTES <= pcm.byteLength; offset += CHUNK_BYTES) {
          const sent = sequence;
          socket.socket.send(encodeCompanionUiAudioChunk(sequence, pcm.subarray(offset, offset + CHUNK_BYTES)));
          sequence += 1;
          if (sent % 16 === 15) {
            await socket.next(frame => frame.type === 'audio.ack' && frame.requestId === requestId && frame.sequence === sent);
          }
        }
      },
      off: () => { socket.sendRaw({ schemaVersion: 1, type: 'audio.stop', requestId }); },
      stopped: () => socket.next(frame => frame.type === 'audio.stopped' && frame.requestId === requestId),
    };
  }

  /** Two seconds of room with a question in it, and as long a pause after it as asked for. */
  const question = (pauseSeconds: number) => mixToPcm(roomNoise(1.5 + pauseSeconds, -55), [[0.5, voice(1, -25)]]);

  it('answers a spoken question aloud, over a real socket and a real provider address', async () => {
    const { socket, ready } = await open(PERSON_ONE, 'speech.v1');
    expect(ready).toMatchObject({
      capabilities: expect.arrayContaining(['audio_input', 'speech_to_text', 'audio_output']),
      eventCapabilities: expect.arrayContaining(['speech.v1']),
    });
    const mic = await microphone(socket);
    await mic.hears(question(1));
    await eventually(() => expect(heard(socket.frames)).toHaveLength(SENTENCES.length));

    // Its first words, and the whole question.
    expect(provider.recordings).toHaveLength(2);
    expect(surface.agent(COMPANION_ONE).turns).toMatchObject([
      { content: provider.state.hears, routing: { companionUiPage: { heard: true, seen: false } } },
    ]);
    expect(provider.spoken).toEqual(SENTENCES);
    expect(heardLengths(socket)).toEqual(lengths(SENTENCES));
    // The words are in the chat before she says them.
    const written = socket.frames.findIndex(frame => JSON.stringify(frame).includes('"role":"assistant"'));
    expect(written).toBeGreaterThan(0);
    expect(written).toBeLessThan(heard(socket.frames)[0]!.at);
  });

  /** Measured: 316 ms after the final reply, with a provider that needs 300 ms for a sentence. */
  it('has the first sound about one sentence after the reply', async () => {
    provider.state.speechDelayMs = () => 300;
    const { socket } = await open(PERSON_ONE, 'speech.v1');
    let replied = 0;
    let sounded = 0;
    socket.socket.on('message', data => {
      const text = data.toString();
      if (text.includes('"type":"result"')) replied = performance.now();
      if (!sounded && text.includes('"type":"audio"')) sounded = performance.now();
    });
    await socket.say('Tell me.');
    await eventually(() => expect(sounded).toBeGreaterThan(0));
    const waited = sounded - replied;
    expect(waited).toBeGreaterThanOrEqual(290);
    expect(waited).toBeLessThan(600);
  });

  it.each(['typed', 'spoken'])('begins to answer a %s question while the rest is still being written', async how => {
    let writeOn = () => {};
    const heardFirst = new Promise<void>(resolve => { writeOn = resolve; });
    surface.agent(COMPANION_ONE).respond = async ({ stream }) => {
      await stream(`${SENTENCES[0]} *She smiles. Then she looks away.* `);
      await stream(`${SENTENCES[1]} You`);
      await heardFirst;
      await stream(STORY.slice(STORY.indexOf('You') + 3));
      return STORY.replace('There was', '*She smiles. Then she looks away.* There was');
    };
    const { socket } = await open(PERSON_ONE, 'speech.v1');
    if (how === 'typed') socket.send('companion.interact', 'conversation.interact', { content: 'Tell me.' });
    else await (await microphone(socket)).hears(question(1));
    await eventually(() => expect(heard(socket.frames)).toHaveLength(2));
    expect(provider.spoken).toEqual(SENTENCES.slice(0, 2));
    writeOn();
    await eventually(() => expect(heard(socket.frames)).toHaveLength(SENTENCES.length));
    expect(provider.spoken).toEqual(SENTENCES);
  });

  it.each([
    ['before the last words are written down', 0, async () => undefined],
    ['while she is thinking', 0, async (socket: SurfaceSocket) => {
      await socket.next(frame => frame.type === 'audio.turn.started');
    }],
    ['while she is answering', 1, async (socket: SurfaceSocket) => {
      await eventually(() => expect(heard(socket.frames).length).toBeGreaterThan(0));
    }],
  ])('hears the whole answer when the microphone goes off %s', async (_, clipsBefore, moment) => {
    provider.state.transcriptDelayMs = 60;
    surface.agent(COMPANION_ONE).respond = async () => {
      await new Promise(resolve => setTimeout(resolve, 100));
      return STORY;
    };
    const { socket } = await open(PERSON_ONE, 'speech.v1');
    const mic = await microphone(socket);
    // Without a pause at the end, the microphone going off is what ends the question.
    await mic.hears(question(moment.length === 0 ? 0 : 1));
    await moment(socket);
    mic.off();
    await mic.stopped();
    expect(heard(socket.frames).length).toBeGreaterThanOrEqual(clipsBefore);
    await eventually(() => expect(heardLengths(socket)).toEqual(lengths(SENTENCES)));
    expect(JSON.stringify(socket.frames)).not.toContain('pause-audio');
    expect(provider.abandoned).toEqual([]);

    // Listening has ended, not the connection, and a new one may begin at once.
    await microphone(socket, 'microphone-again');
  });

  it('hears that somebody talks over her while they are still talking, and noise is nobody', async () => {
    provider.state.hears = '';
    const { socket } = await open(PERSON_ONE, 'speech.v1');
    const mic = await microphone(socket);
    const lines = () => socket.frames
      .map(frame => (frame.event as { data?: { role?: string } } | undefined)?.data)
      .filter(data => data?.role === 'user');
    await mic.hears(question(1));
    await eventually(() => expect(provider.recordings).toHaveLength(2));
    expect(lines()).toEqual([]);

    provider.state.hears = 'No, wait';
    const talking = mixToPcm(roomNoise(4, -55), [[0.5, voice(3, -25)]]);
    const oneAndAQuarterSeconds = 40_000;
    await mic.hears(talking.subarray(0, oneAndAQuarterSeconds));
    await eventually(() => expect(lines()).toEqual([{ role: 'user', content: 'No, wait', live: true }]));
    expect(surface.agent(COMPANION_ONE).turns).toEqual([]);
  });

  it('is stopped with the microphone off as well', async () => {
    provider.state.speechDelayMs = () => 40;
    const { socket } = await open(PERSON_ONE, 'speech.v1');
    const mic = await microphone(socket);
    await mic.hears(question(1));
    mic.off();
    await mic.stopped();
    await eventually(() => expect(heard(socket.frames).length).toBeGreaterThan(0));
    socket.sendRaw({ schemaVersion: 1, type: 'audio.interrupt', requestId: 'microphone' });
    await socket.next(frame => JSON.stringify(frame).includes('"interrupt"'));
    const after = socket.frames.length;
    await new Promise(resolve => setTimeout(resolve, 400));
    expect(socket.frames.slice(after)).toEqual([]);
    expect(JSON.stringify(socket.frames).match(/pause-audio/gu)).toHaveLength(1);
  });

  it('reads a typed reply and a touch reply aloud, and stops for whatever is newer', async () => {
    const { socket } = await open(PERSON_ONE, 'speech.v1');
    const first = socket.send('companion.interact', 'conversation.interact', { content: 'Tell me.' });
    await socket.result(first);
    await eventually(() => expect(heard(socket.frames)).toHaveLength(3));

    surface.agent(COMPANION_ONE).respond = async () => 'That was lovely of you.';
    await socket.request('companion.interact', 'conversation.touch', {
      kind: 'headpat', region: 'head', count: 1, durationMs: 0,
    });
    await eventually(() => expect(provider.spoken.at(-1)).toBe('That was lovely of you.'));
    await eventually(() => expect(heardLengths(socket).at(-1)).toBe(lengths(['That was lovely of you.'])[0]));
    expect(provider.spoken).not.toContain(SENTENCES[3]);
    expect(JSON.stringify(socket.frames).match(/pause-audio/gu)).toHaveLength(1);
  });

  it.each<[string, (socket: SurfaceSocket, turn: string) => void]>([
    ['Stop', (socket, turn) => { socket.send('companion.interact', 'conversation.interrupt', { interactionId: turn }); }],
    ['a page that no longer listens', socket => { void socket.configure('reply.deltas.v1'); }],
  ])('is silenced by %s, and the provider with her', async (_, silence) => {
    const { socket } = await open(PERSON_ONE, 'speech.v1');
    provider.state.speechDelayMs = text => (text === SENTENCES[2] ? 60_000 : 0);
    const turn = socket.send('companion.interact', 'conversation.interact', { content: 'Tell me.' });
    await socket.result(turn);
    await eventually(() => expect(provider.spoken).toHaveLength(3));
    silence(socket, turn);
    await eventually(() => expect(provider.abandoned).toEqual([SENTENCES[2]]));
    expect(heard(socket.frames)).toHaveLength(2);
    expect(JSON.stringify(socket.frames).match(/pause-audio/gu)).toHaveLength(1);
    await expect(socket.say('Still there?')).resolves.toMatchObject({ ok: true });
  });

  /** Without a limit she would send all she has to say into such a line, and whatever comes next would wait behind it. */
  it.each(['goes on when the page has it', 'is stopped there'])('gives a slow line one sentence at a time, and %s', async then => {
    const { socket } = await open(PERSON_ONE, 'speech.v1');
    const turn = socket.send('companion.interact', 'conversation.interact', { content: 'Tell me.' });
    socket.socket.pause();
    // The next one is ready by the time the page has the first.
    await eventually(() => expect(provider.spoken).toHaveLength(2));
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(provider.spoken).toHaveLength(2);

    if (then === 'is stopped there') {
      socket.send('companion.interact', 'conversation.interrupt', { interactionId: turn });
      socket.send('companion.interact', 'conversation.interact', { content: 'Are you there?' });
      await eventually(() => expect(surface.agent(COMPANION_ONE).turns).toHaveLength(2));
      socket.socket.resume();
      await eventually(() => expect(heard(socket.frames).length).toBeGreaterThan(1));
      const stopped = socket.frames.findIndex(frame => JSON.stringify(frame).includes('pause-audio'));
      expect(heard(socket.frames.slice(0, stopped))).toHaveLength(1);
    } else socket.socket.resume();
    await eventually(() => expect(heardLengths(socket).slice(-SENTENCES.length)).toEqual(lengths(SENTENCES)));
  });

  it('says nothing to a page that never asked, not even on the other socket of the same person', async () => {
    const { socket, token, ready } = await open();
    expect(ready.capabilities).toContain('audio_output');
    expect(ready.eventCapabilities).not.toContain('speech.v1');
    const other = await surface.openBrowser(COMPANION_ONE, token);
    await other.configure('speech.v1');
    await socket.say('Tell me.');
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(provider.spoken).toEqual([]);
    expect(heard([...socket.frames, ...other.frames])).toEqual([]);

    await other.say('And now aloud.');
    await eventually(() => expect(heard(other.frames).length).toBeGreaterThan(0));
    expect(heard(socket.frames)).toEqual([]);
  });

  it('keeps two people apart', async () => {
    const first = await open(PERSON_ONE, 'speech.v1');
    const second = await open(PERSON_TWO, 'speech.v1');
    surface.agent(COMPANION_ONE).respond = async ({ message }) => (
      message.content === 'one' ? 'This is only for the first person.' : 'This one is only for the second person, not for others.'
    );
    await Promise.all([first.socket.say('one'), second.socket.say('two')]);
    await eventually(() => {
      expect(heardLengths(first.socket)).toEqual(lengths(['This is only for the first person.']));
      expect(heardLengths(second.socket)).toEqual(lengths(['This one is only for the second person, not for others.']));
    });
  });

  it('goes silent when the person loses access while she speaks', async () => {
    const { socket, token } = await open(PERSON_ONE, 'speech.v1');
    await socket.say('Tell me.');
    await eventually(() => expect(heard(socket.frames)).toHaveLength(3));
    surface.authority.signOut(token);
    await expect(socket.closed).resolves.toMatchObject({ code: 4401 });
    expect(heard(socket.frames)).toHaveLength(3);
  });

  it('speaks to an operator key too, and has no voice where the companion may not use the provider', async () => {
    const operator = await surface.openKey(COMPANION_ONE);
    await operator.configure('speech.v1');
    await operator.say('Tell me.');
    await eventually(() => expect(heard(operator.frames).length).toBeGreaterThan(0));

    const mute = await surface.openBrowser(COMPANION_TWO, surface.authority.signIn(PERSON_ONE));
    const ready = await mute.configure('speech.v1');
    expect(ready.capabilities).not.toContain('audio_output');
    expect(ready.eventCapabilities).not.toContain('speech.v1');
    await expect(mute.say('Hello?')).resolves.toMatchObject({ ok: true });
  });

  /** Every companion waits while the one gateway process works on a reply. */
  it.each(['.', ',', '!?', 'a.'])('holds up nobody over a reply with a long row of %j', async mark => {
    surface.agent(COMPANION_ONE).respond = async () => `Here you are: ${mark.repeat(20_000 / mark.length)}`;
    const { socket } = await open(PERSON_ONE, 'speech.v1');
    let longest = 0;
    let last = performance.now();
    const clock = setInterval(() => {
      longest = Math.max(longest, performance.now() - last);
      last = performance.now();
    }, 1);
    await socket.say('Give me a long row of them.');
    await eventually(() => expect(provider.spoken.length + socket.frames.filter(
      frame => (frame.event as { type?: string } | undefined)?.type === 'error-event',
    ).length).toBeGreaterThan(0));
    clearInterval(clock);
    expect(longest).toBeLessThan(300);
  });

  it('keeps the reply in the chat when she cannot be heard, and says so once', async () => {
    provider.state.speechStatus = 400;
    const { socket } = await open(PERSON_ONE, 'speech.v1');
    await expect(socket.say('Tell me.')).resolves.toMatchObject({ ok: true, result: { content: STORY } });
    await socket.next(frame => JSON.stringify(frame).includes('error-event'));
    await expect(socket.say('Again.')).resolves.toMatchObject({ ok: true });
    await eventually(() => expect(provider.spoken).toHaveLength(2));
    expect(socket.frames.filter(frame => (frame.event as { type?: string } | undefined)?.type === 'error-event')[0]).toEqual({
      schemaVersion: 1,
      type: 'event',
      event: {
        type: 'error-event',
        data: { message: 'Spoken reply unavailable; the reply remains in chat', scope: 'speech' },
      },
    });
  });

  it.each(['a signed-in person', 'the operator key'])('tells her what the page of %s makes of her answer', async who => {
    const socket = who === 'the operator key'
      ? await surface.openKey(COMPANION_ONE)
      : (await open()).socket;
    const pages = () => surface.agent(COMPANION_ONE).turns.map(turn => turn.routing?.companionUiPage);
    const ask = async (screen?: CompanionScreen, ...capabilities: string[]) => {
      await socket.describe(screen, 'reply.deltas.v1', ...capabilities);
      await socket.say('Can you see me?');
    };
    const phone: CompanionScreen = { form: 'phone', shot: 'half', backdrop: 'apartment', light: 'day', figure: 'own', drawn: 'moving' };
    await ask();
    await ask(undefined, 'embodiment.v1');
    await ask(phone, 'embodiment.v1');
    await ask({ ...phone, shot: 'full', drawn: 'still' }, 'embodiment.v1', 'speech.v1');
    await ask(undefined, 'embodiment.v1', 'speech.v1');
    // The page went back to the chat, and the speaker is off again.
    await ask();
    expect(pages()).toEqual([
      { heard: false, seen: false },
      { heard: false, seen: true },
      { heard: false, seen: true, screen: phone },
      { heard: true, seen: true, screen: { ...phone, shot: 'full', drawn: 'still' } },
      { heard: true, seen: true },
      { heard: false, seen: false },
    ]);
  });

  it('takes nobody at their word about being seen', async () => {
    const { socket } = await open(PERSON_ONE);
    socket.sendRaw({
      schemaVersion: 1, requestId: 'claims', action: 'companion.interact', resource: 'conversation.interact',
      body: { content: 'I see you.', companionUiPage: { heard: true, seen: true } },
    });
    await socket.closed;
    expect(surface.agent(COMPANION_ONE).turns).toEqual([]);
  });
});

it.each(['/v1', '/v1/', '/v1/audio/speech'])('A gateway starts with a speechServerUrl that was saved with %s', async (path) => {
  const provider = await startFakeSpeechServer();
  try {
    // With a key the voice socket is there as well, which builds its connectors at the start.
    const surface = await startCompanionUiSurface({
      env: { API_KEY: randomBytes(32).toString('base64url') },
      config: { ...provider.settings, speechServerUrl: `${provider.settings.speechServerUrl}${path}` },
    });
    await surface.close();
  } finally {
    await provider.close();
  }
});
