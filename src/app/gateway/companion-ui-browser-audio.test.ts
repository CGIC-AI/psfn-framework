import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  StreamingSttConnector,
  SttTranscriptChunk,
} from '../../primitives/voice/connectors/stt/types.js';
import { companionUiThreadChannelId } from '../../shared/contracts/browser-session-attachment.js';
import { encodeCompanionUiAudioChunk } from '../../shared/contracts/companion-ui-audio.js';
import { GatewayCompanionUiActionBroker } from '../../boundary/gateway/companion-ui-action-broker.js';
import { testShadowIntakeScreening } from '../../test-support/intake-screening.js';
import {
  COMPANION_ONE,
  eventually,
  PERSON_ONE,
  PERSON_TWO,
  startCompanionUiSurface,
  type CompanionUiSurface,
  type SurfacePerson,
  type SurfaceSocket,
} from './__tests__/companion-ui-surface.js';
import { startFakeSpeechServer, type FakeSpeechServer } from './__tests__/fake-speech-server.js';

/** One microphone at the speech provider: what it was sent, and what it is told it heard. */
class SyntheticMicrophone {
  readonly audio: number[] = [];
  cancelled = false;
  private readonly heard: SttTranscriptChunk[] = [];
  private wake: () => void = () => undefined;
  private ended = false;
  private failure: Error | null = null;

  hear(text: string): void {
    this.heard.push({ type: 'final', text, utteranceFinal: true });
    this.wake();
  }

  guess(text: string): void {
    this.heard.push({ type: 'partial', text });
    this.wake();
  }

  get off(): boolean {
    return this.ended;
  }

  end(): void {
    this.ended = true;
    this.wake();
  }

  fail(): void {
    this.failure = new Error('the speech provider is gone');
    this.wake();
  }

  async *transcripts(): AsyncIterable<SttTranscriptChunk> {
    for (;;) {
      while (this.heard.length > 0) yield this.heard.shift()!;
      if (this.failure) throw this.failure;
      if (this.ended && !lastWords.held) return;
      await new Promise<void>(resolve => { this.wake = resolve; });
    }
  }
}

const microphones: SyntheticMicrophone[] = [];
/** What the provider does to a microphone that goes off, or that wants to start. */
const lastWords = { held: false };
const refusal: { error: Error | null } = { error: null };
/** The provider takes this long to open the next stream. */
let opening: Promise<void> | null = null;
const connector: StreamingSttConnector = {
  id: 'synthetic',
  startStream: async () => {
    if (refusal.error) throw refusal.error;
    const wait = opening;
    opening = null;
    await wait;
    const microphone = new SyntheticMicrophone();
    microphones.push(microphone);
    return {
      transcripts: microphone.transcripts(),
      writeAudio: async chunk => { microphone.audio.push(chunk.byteLength); },
      endInput: async () => { microphone.end(); },
      cancel: async () => { microphone.cancelled = true; microphone.end(); },
    };
  },
};

vi.mock('../../channels/backplane/voice-provider-runtime.js', async importOriginal => ({
  ...await importOriginal<object>(),
  createRuntimeVoiceSttConnector: () => ({ provider: 'synthetic', connector }),
}));

describe('A signed-in browser with a microphone', () => {
  let surface: CompanionUiSurface;

  beforeEach(async () => {
    microphones.length = 0;
    lastWords.held = false;
    refusal.error = null;
    opening = null;
    surface = await startCompanionUiSurface();
    surface.authority.grant(PERSON_ONE, COMPANION_ONE, 'owner');
    surface.authority.grant(PERSON_TWO, COMPANION_ONE, 'member');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await surface.close();
  });

  async function openMicrophone(
    person: SurfacePerson, token = surface.authority.signIn(person), requestId = 'microphone', ...known: string[]
  ) {
    const socket = await surface.openBrowser(COMPANION_ONE, token);
    await socket.configure('reply.deltas.v1', 'thread.history.v1', ...known);
    socket.sendRaw({ schemaVersion: 1, type: 'audio.start', requestId });
    const { taken } = await socket.next(frame => frame.type === 'audio.ready');
    return { socket, microphone: microphones.at(-1)!, token, taken };
  }

  function spoken(socket: SurfaceSocket): unknown[] {
    return socket.frames
      .filter(frame => frame.type === 'event')
      .map(frame => (frame.event as { data: unknown }).data);
  }

  /** The conversation as a page has it that is loaded now. */
  async function history(socket: SurfaceSocket): Promise<string[]> {
    const { result } = await socket.request('companion.read', 'conversation.history');
    return (result as Array<{ content: string }>).map(({ content }) => content);
  }

  /** Lets this much time go by at once for the gateway. */
  function later(ms: number): void {
    const from = Date.now() + ms - performance.now();
    vi.spyOn(Date, 'now').mockImplementation(() => Math.round(from + performance.now()));
  }

  function turnsEnded(socket: SurfaceSocket): number {
    return socket.frames.filter(frame => frame.type === 'audio.turn.ended').length;
  }

  it('is offered speech input, and no speech output where the gateway has no voice', async () => {
    const socket = await surface.openBrowser(COMPANION_ONE, surface.authority.signIn(PERSON_ONE));
    await expect(socket.configure()).resolves.toMatchObject({
      capabilities: ['text', 'vision', 'image_upload', 'touch', 'avatar', 'audio_input', 'speech_to_text'],
    });
  });

  it('speaks on the same private thread it types on', async () => {
    const screen = vi.spyOn(testShadowIntakeScreening(), 'screen');
    const { socket, microphone } = await openMicrophone(PERSON_ONE);
    await socket.say('typed first');
    socket.socket.send(encodeCompanionUiAudioChunk(0, Uint8Array.of(1, 0, 2, 0)));
    await socket.next(frame => frame.type === 'audio.ack' && frame.sequence === 0);
    expect(microphone.audio).toEqual([4]);

    microphone.hear('and then spoken');
    await socket.next(frame => frame.type === 'audio.turn.ended');
    expect(spoken(socket)).toEqual([
      { role: 'user', content: 'and then spoken', final: true },
      { role: 'assistant', content: 'Reply to: and then spoken', final: true },
    ]);

    const thread = companionUiThreadChannelId(COMPANION_ONE, PERSON_ONE.principalId);
    expect(surface.agent(COMPANION_ONE).turns).toMatchObject([
      { content: 'typed first', channelId: thread, routing: { channelPrivacy: 'private' } },
      { content: 'and then spoken', channelId: thread, routing: { channelPrivacy: 'private' } },
    ]);
    expect(screen).toHaveBeenCalledWith('and then spoken', expect.objectContaining({
      sourceClass: 'audio_transcript', sourceChannelId: thread,
    }));
    const history = await socket.request('companion.read', 'conversation.history');
    expect(history.result).toMatchObject([
      { content: 'typed first' }, { content: 'Reply to: typed first' },
      { content: 'and then spoken' }, { content: 'Reply to: and then spoken' },
    ]);
  });

  it('shows her words while she writes them, and keeps what is there when somebody stops her', async () => {
    const written: string[] = [];
    surface.agent(COMPANION_ONE).respond = async ({ message, stream, signal }) => {
      await stream('Let me ');
      await stream('think.');
      if (message.content === 'tell me more') {
        await stream(' It was');
        written.push(message.content);
        await new Promise<void>(resolve => { signal.addEventListener('abort', () => resolve(), { once: true }); });
        await stream(' And another thing');
        throw new Error('interrupted');
      }
      return 'Let me think.';
    };
    const { socket, microphone } = await openMicrophone(PERSON_ONE);
    microphone.hear('what is it');
    await socket.next(frame => frame.type === 'audio.turn.ended');
    expect(spoken(socket)).toEqual([
      { role: 'user', content: 'what is it', final: true },
      { role: 'assistant', content: 'Let me ', live: true },
      { role: 'assistant', content: 'think.', live: true },
      { role: 'assistant', content: 'Let me think.', final: true },
    ]);

    microphone.hear('tell me more');
    await eventually(() => expect(written).toHaveLength(1));
    socket.sendRaw({ schemaVersion: 1, type: 'audio.interrupt', requestId: 'microphone' });
    await eventually(() => expect(turnsEnded(socket)).toBe(2));
    expect(spoken(socket)).toContainEqual({ role: 'assistant', content: 'Let me think. It was —', final: true });
    expect(JSON.stringify(socket.frames)).not.toContain('another thing');
    // It is what she remembers, and what the page has when it is loaded again.
    await expect(history(socket)).resolves.toEqual(['what is it', 'Let me think.', 'tell me more', 'Let me think. It was —']);
  });

  it('never mixes up two people speaking at once', async () => {
    const releases = new Map<string, () => void>();
    surface.agent(COMPANION_ONE).respond = async ({ message, signal, stream }) => {
      await stream('Hm. ');
      await new Promise<void>(resolve => {
        releases.set(message.content, resolve);
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
      return `Reply to: ${message.content}`;
    };
    const first = await openMicrophone(PERSON_ONE);
    const second = await openMicrophone(PERSON_TWO);
    first.microphone.hear('first secret');
    second.microphone.hear('second secret');
    await eventually(() => expect(releases.size).toBe(2));

    second.socket.sendRaw({ schemaVersion: 1, type: 'audio.interrupt', requestId: 'microphone' });
    await second.socket.next(frame => frame.type === 'audio.turn.ended');
    releases.get('first secret')!();
    await first.socket.next(frame => frame.type === 'audio.turn.ended');

    expect(spoken(first.socket)).toEqual([
      { role: 'user', content: 'first secret', final: true },
      { role: 'assistant', content: 'Hm. ', live: true },
      { role: 'assistant', content: 'Reply to: first secret', final: true },
    ]);
    expect(JSON.stringify(second.socket.frames)).not.toContain('first secret');
    expect(JSON.stringify(second.socket.frames)).not.toContain('Reply to');
  });

  it.each([
    ['while nobody talks', ''],
    ['while somebody seems to go on', 'And'],
  ])('finishes the reply to speech when its connection is lost %s, and has it on the next one', async (_, guess) => {
    let finish!: () => void;
    surface.agent(COMPANION_ONE).respond = async ({ message }) => {
      await new Promise<void>(resolve => { finish = resolve; });
      return `Reply to: ${message.content}`;
    };
    const { socket, microphone, token } = await openMicrophone(PERSON_ONE);
    microphone.hear('tell me a story');
    await eventually(() => expect(surface.agent(COMPANION_ONE).turns).toHaveLength(1));
    microphone.guess(guess);
    await socket.close();
    await eventually(() => expect(microphone.cancelled).toBe(true));

    const next = await surface.openBrowser(COMPANION_ONE, token);
    await next.configure('thread.history.v1');
    const history = async () => (await next.request('companion.read', 'conversation.history')).result;
    await expect(history()).resolves.toMatchObject([{ content: 'tell me a story', pending: true }]);
    finish();
    await eventually(async () => expect(await history()).toMatchObject([
      { content: 'tell me a story' }, { content: 'Reply to: tell me a story' },
    ]));
  });

  describe('when somebody goes on after a pause', () => {
    /** How the model is asked for each answer, and what lets it write it. */
    const answers = new Map<string, () => void>();
    const agent = () => surface.agent(COMPANION_ONE);

    beforeEach(() => {
      answers.clear();
      agent().respond = async ({ message, signal }) => {
        await new Promise<void>((resolve, reject) => {
          answers.set(message.content, resolve);
          signal.addEventListener('abort', () => reject(new Error('interrupted')), { once: true });
        });
        return `Reply to: ${message.content}`;
      };
    });

    async function answer(content: string): Promise<void> {
      await eventually(() => expect([...answers.keys()]).toContain(content));
      answers.get(content)!();
    }

    it('lets go of the first answer and gives one after the rest', async () => {
      const { socket, microphone } = await openMicrophone(PERSON_ONE);
      microphone.hear('I moved the meeting.');
      await eventually(() => expect(answers.size).toBe(1));
      microphone.guess('And I');
      // She may have written all of it before they are done. Until then she can still let go of it.
      await answer('I moved the meeting.');
      await history(socket);
      expect(turnsEnded(socket)).toBe(0);
      microphone.guess('And I told');
      microphone.hear('And I told everybody.');
      await answer('And I told everybody.');
      await eventually(() => expect(turnsEnded(socket)).toBe(2));
      expect(spoken(socket)).toEqual([
        { role: 'user', content: 'I moved the meeting.', final: true },
        { role: 'user', content: 'And I', live: true },
        { role: 'user', content: 'And I told', live: true },
        { role: 'user', content: 'And I told everybody.', final: true },
        { role: 'assistant', content: 'Reply to: And I told everybody.', final: true },
      ]);
      expect(agent().turns.map(turn => turn.content)).toEqual(['I moved the meeting.', 'And I told everybody.']);
      // Both parts are there when the page is loaded again.
      await expect(history(socket)).resolves.toEqual([
        'I moved the meeting.', 'And I told everybody.', 'Reply to: And I told everybody.',
      ]);
    });

    it('still sees with the rest what they showed her with the first part', async () => {
      const { socket, microphone } = await openMicrophone(PERSON_ONE);
      const views = [{ source: 'back_camera', jpegBase64: '/9j/AAAA' }];
      socket.sendRaw({ schemaVersion: 1, type: 'session.sight', views });
      await history(socket);
      microphone.hear('Look at this.');
      await eventually(() => expect(answers.size).toBe(1));
      microphone.hear('What is it?');
      await answer('What is it?');
      await eventually(() => expect(turnsEnded(socket)).toBe(2));
      expect(agent().turns.map(({ id }) => agent().shown.get(id))).toEqual([views, views]);
    });

    describe.each<[string, (gateway: { socket: SurfaceSocket; microphone: SyntheticMicrophone }) => void]>([
      ['a cough was taken back', ({ microphone }) => { microphone.guess(''); }],
      ['a guess had grown before it was taken back', ({ microphone }) => { microphone.guess('Hm yeah'); microphone.guess(''); }],
      ['the microphone went off after a cough', ({ socket }) => { socket.sendRaw({ schemaVersion: 1, type: 'audio.stop', requestId: 'microphone' }); }],
      ['the speech provider failed after a cough', ({ microphone }) => { microphone.fail(); }],
    ])('answers the question once when %s', (_, nothingFollows) => {
      it.each([
        ['had been asked', 1],
        ['had not been asked yet', 0],
      ])('and the model %s', async (__, asked) => {
        const { socket, microphone } = await openMicrophone(PERSON_ONE);
        microphone.hear('Good night.');
        await eventually(() => expect(answers.size).toBeGreaterThanOrEqual(asked));
        microphone.guess('Hm');
        await answer('Good night.');
        await history(socket);
        expect(turnsEnded(socket)).toBe(0);
        nothingFollows({ socket, microphone });
        await eventually(() => expect(turnsEnded(socket)).toBe(1));
        expect(agent().turns).toHaveLength(1);
        expect(spoken(socket).filter(line => (line as { live?: true }).live === undefined)).toEqual([
          { role: 'user', content: 'Good night.', final: true },
          { role: 'assistant', content: 'Reply to: Good night.', final: true },
        ]);
        await expect(history(socket)).resolves.toEqual(['Good night.', 'Reply to: Good night.']);
      });
    });

    it('waits with the end of an answer only for words that may belong to the question', async () => {
      const { socket, microphone } = await openMicrophone(PERSON_ONE);
      microphone.hear('Good night.');
      await eventually(() => expect(answers.size).toBe(1));
      later(3_000);
      microphone.guess('Ahem');
      await socket.next(frame => JSON.stringify(frame).includes('Ahem'));
      await answer('Good night.');
      await eventually(() => expect(turnsEnded(socket)).toBe(1));
      expect(spoken(socket)).toContainEqual({ role: 'assistant', content: 'Reply to: Good night.', final: true });
    });

    it('answers what they write in the meantime without waiting for the end of a sentence', async () => {
      const { socket, microphone } = await openMicrophone(PERSON_ONE);
      microphone.hear('Good night.');
      await eventually(() => expect(answers.size).toBe(1));
      microphone.guess('And the news of today');
      await answer('Good night.');
      await history(socket);
      expect(turnsEnded(socket)).toBe(0);
      const written = socket.send('companion.interact', 'conversation.interact', { content: 'What time is it?' });
      await answer('What time is it?');
      await expect(socket.result(written)).resolves.toMatchObject({ ok: true });
      await expect(history(socket)).resolves.toEqual([
        'Good night.', 'Reply to: Good night.', 'What time is it?', 'Reply to: What time is it?',
      ]);
    });

    it.each([
      ['another window of the same person', async (token: string) => await surface.openBrowser(COMPANION_ONE, token), true],
      ['the page of somebody else', async () => await surface.openBrowser(COMPANION_ONE, surface.authority.signIn(PERSON_TWO)), false],
    ])('knows what is written in %s', async (_, open, sameConversation) => {
      const { socket, microphone, token } = await openMicrophone(PERSON_ONE);
      const window = await open(token);
      await window.configure('reply.deltas.v1');
      microphone.hear('Good night.');
      await eventually(() => expect(answers.size).toBe(1));
      microphone.guess('And the news of today');
      await answer('Good night.');
      await history(socket);
      expect(turnsEnded(socket)).toBe(0);
      window.send('companion.interact', 'conversation.interact', { content: 'What time is it?' });
      if (sameConversation) await eventually(() => expect(turnsEnded(socket)).toBe(1));
      else {
        await answer('What time is it?');
        await history(socket);
        expect(turnsEnded(socket)).toBe(0);
      }
    });

    it('does not come back to an answer that somebody stopped while they coughed', async () => {
      const { socket, microphone } = await openMicrophone(PERSON_ONE);
      microphone.hear('Tell me a long story.');
      await eventually(() => expect(answers.size).toBe(1));
      later(1_500);
      microphone.guess('Hm');
      socket.sendRaw({ schemaVersion: 1, type: 'audio.interrupt', requestId: 'microphone' });
      await eventually(() => expect(turnsEnded(socket)).toBe(1));
      microphone.guess('');
      await expect(history(socket)).resolves.toEqual(['Tell me a long story.']);
      expect(turnsEnded(socket)).toBe(1);
      expect(agent().turns).toHaveLength(1);
      expect(spoken(socket)).toContain('interrupt');
    });

    it('knows it from the last words as well, when there was only a guess before them or nothing at all', async () => {
      const { socket, microphone } = await openMicrophone(PERSON_ONE);
      microphone.hear('I moved');
      await eventually(() => expect(answers.size).toBe(1));
      microphone.guess('the');
      microphone.hear('the meeting');
      await eventually(() => expect(answers.size).toBe(2));
      microphone.hear('to Monday.');
      await answer('to Monday.');
      await eventually(() => expect(turnsEnded(socket)).toBe(3));
      expect(spoken(socket).filter(line => (line as { role: string }).role === 'assistant')).toHaveLength(1);
    });

    it('keeps an answer that somebody has waited for', async () => {
      const { socket, microphone } = await openMicrophone(PERSON_ONE);
      microphone.hear('Look it up, please.');
      await eventually(() => expect(answers.size).toBe(1));
      later(3_000);
      microphone.guess('Take');
      microphone.hear('Take your time.');
      await socket.next(frame => JSON.stringify(frame).includes('"Take"'));
      await answer('Look it up, please.');
      await answer('Take your time.');
      await eventually(() => expect(spoken(socket).at(-1)).toMatchObject({ content: 'Reply to: Take your time.' }));
      expect(spoken(socket)).toContainEqual({ role: 'assistant', content: 'Reply to: Look it up, please.', final: true });
    });

    it('never asks the model about a first part that was withdrawn while the turn was prepared', async () => {
      let prepared = (): void => undefined;
      agent().prepare = async ({ content }) => {
        if (content === 'I moved the meeting.') await new Promise<void>(resolve => { prepared = resolve; });
      };
      const { socket, microphone } = await openMicrophone(PERSON_ONE);
      microphone.hear('I moved the meeting.');
      await eventually(() => expect(agent().turns).toHaveLength(1));
      microphone.hear('And I told everybody.');
      await new Promise(resolve => setTimeout(resolve, 20));
      prepared();
      await answer('And I told everybody.');
      await eventually(() => expect(turnsEnded(socket)).toBe(2));
      expect([...answers.keys()]).toEqual(['And I told everybody.']);
      await expect(history(socket)).resolves.toEqual([
        'I moved the meeting.', 'And I told everybody.', 'Reply to: And I told everybody.',
      ]);
    });

    it('tells her the first part with the rest where it has not reached her', async () => {
      let waiting = 0;
      agent().eventBus.on('channel.queue.telemetry', ({ phase }) => { if (phase === 'contended') waiting += 1; });
      const { socket, microphone, token } = await openMicrophone(PERSON_ONE);
      // One thread answers one message at a time, and this one comes from another tab.
      const tab = await surface.openBrowser(COMPANION_ONE, token);
      await tab.configure('reply.deltas.v1');
      const typed = tab.send('companion.interact', 'conversation.interact', { content: 'typed' });
      await eventually(() => expect(answers.size).toBe(1));

      microphone.hear('I moved the meeting.');
      await eventually(() => expect(waiting).toBe(1));
      microphone.hear('And I told everybody.');
      await answer('typed');
      await tab.result(typed);
      await answer('I moved the meeting. And I told everybody.');
      await eventually(() => expect(turnsEnded(socket)).toBe(2));
      expect(spoken(socket)).toEqual([
        { role: 'user', content: 'I moved the meeting.', final: true },
        { role: 'user', content: 'And I told everybody.', final: true },
        { role: 'assistant', content: 'Reply to: I moved the meeting. And I told everybody.', final: true },
      ]);
      // What she has heard once is not told again.
      microphone.hear('What do you think?');
      await answer('What do you think?');
    });

    it('hears the next words also while the ones before are still being checked', async () => {
      const screening = testShadowIntakeScreening();
      const screen = screening.screen.bind(screening);
      let checked = (): void => undefined;
      vi.spyOn(screening, 'screen').mockImplementation(async (content, options) => {
        if (content === 'I moved the meeting.') await new Promise<void>(resolve => { checked = resolve; });
        return await screen(content, options);
      });
      const { socket, microphone } = await openMicrophone(PERSON_ONE);
      microphone.hear('I moved the meeting.');
      await eventually(() => expect(screening.screen).toHaveBeenCalledOnce());
      microphone.guess('And');
      microphone.guess('And I told');
      await socket.next(frame => JSON.stringify(frame).includes('And I told'));
      checked();
      await eventually(() => expect(answers.size).toBe(1));
      // The page let go of the words that are being said when it took the ones before them.
      expect(spoken(socket).slice(-2)).toEqual([
        { role: 'user', content: 'I moved the meeting.', final: true },
        { role: 'user', content: 'And I told', live: true },
      ]);
      microphone.hear('And I told everybody.');
      await answer('And I told everybody.');
      await eventually(() => expect(turnsEnded(socket)).toBe(2));
      expect(spoken(socket).at(-1)).toEqual({ role: 'assistant', content: 'Reply to: And I told everybody.', final: true });
    });

    it('does not take a stop for the new answer that was on its way for the old one', async () => {
      const { socket, microphone } = await openMicrophone(PERSON_ONE);
      microphone.hear('What day is it?');
      await eventually(() => expect(answers.size).toBe(1));
      const stop = async () => {
        socket.sendRaw({ schemaVersion: 1, type: 'audio.interrupt', requestId: 'microphone' });
        // The gateway takes one frame after the other.
        await history(socket);
      };
      await stop();
      await answer('What day is it?');
      await eventually(() => expect(spoken(socket).at(-1)).toMatchObject({ content: 'Reply to: What day is it?' }));
      expect(spoken(socket)).not.toContain('interrupt');

      microphone.hear('And tomorrow?');
      await eventually(() => expect(answers.size).toBe(2));
      later(1_500);
      await stop();
      await eventually(() => expect(turnsEnded(socket)).toBe(2));
      expect(spoken(socket)).toContain('interrupt');
    });
  });

  describe('who hears her as well', () => {
    const LONG = 'I dreamt of a quiet lake. There was a small boat on it. You were rowing it, of course.';
    let voice: FakeSpeechServer;

    beforeEach(async () => {
      voice = await startFakeSpeechServer();
      await surface.close();
      surface = await startCompanionUiSurface({ config: voice.settings });
      surface.authority.grant(PERSON_ONE, COMPANION_ONE, 'owner');
    });
    afterEach(async () => { await voice.close(); });

    async function openConversation() {
      const { socket, microphone } = await openMicrophone(PERSON_ONE);
      await socket.configure('reply.deltas.v1', 'thread.history.v1', 'speech.v1');
      return { socket, microphone };
    }
    const sounds = (socket: SurfaceSocket): string => spoken(socket)
      .filter(data => data === 'audio-init' || data === 'audio-end' || data === 'pause-audio').join(' ');

    it.each([
      ['right after their question', 1_000],
      ['later', 3_000],
    ])('is not talked over %s: she begins when they are done, or when it was nothing', async (_, after) => {
      let think = (): void => undefined;
      surface.agent(COMPANION_ONE).respond = async () => {
        await new Promise<void>(resolve => { think = resolve; });
        return 'Good night to you too!';
      };
      const { socket, microphone } = await openConversation();
      microphone.hear('Good night.');
      await eventually(() => expect(surface.agent(COMPANION_ONE).turns).toHaveLength(1));
      later(after);
      microphone.guess('Hm');
      await history(socket);
      think();
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(sounds(socket)).toBe('');
      microphone.guess('');
      await eventually(() => expect(sounds(socket)).toBe('audio-init audio-end'));
      expect(voice.spoken).toEqual(['Good night to you too!']);
      expect(surface.agent(COMPANION_ONE).turns).toHaveLength(1);
    });

    it('hears one answer to a sentence with a pause in it, however long the rest of it takes', async () => {
      const { socket, microphone } = await openConversation();
      microphone.hear('Should I take');
      microphone.guess('the');
      await eventually(() => expect(surface.agent(COMPANION_ONE).turns).toHaveLength(1));
      await new Promise(resolve => setTimeout(resolve, 100));
      microphone.guess('the dog out');
      microphone.hear('the dog out for a walk?');
      await eventually(() => expect(sounds(socket)).toBe('audio-init audio-end'));
      expect(voice.spoken).toEqual(['Reply to: the dog out for a walk?']);
      await expect(history(socket)).resolves.toEqual([
        'Should I take', 'the dog out for a walk?', 'Reply to: the dog out for a walk?',
      ]);
    });

    it('hears an answer that was complete before they went on, and then the one to what they went on to say', async () => {
      voice.state.speechDelayMs = () => 150;
      surface.agent(COMPANION_ONE).respond = async ({ message }) => (
        message.content === 'Will it rain?' ? 'It will be sunny tomorrow.' : 'Yes, do go out with him.'
      );
      const { socket, microphone } = await openConversation();
      microphone.hear('Will it rain?');
      await eventually(() => expect(turnsEnded(socket)).toBe(1));
      microphone.guess('And should');
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(sounds(socket)).toBe('audio-init');
      microphone.hear('And should I take the dog out?');
      await eventually(() => expect(sounds(socket)).toBe('audio-init audio-end audio-init audio-end'));
      expect(voice.spoken).toEqual(['It will be sunny tomorrow.', 'Yes, do go out with him.']);
    });

    it('hears what she looks up also when they say something while she is silent', async () => {
      let found = (): void => undefined;
      surface.agent(COMPANION_ONE).respond = async ({ message, stream }) => {
        if (message.content === 'Okay, thank you.') return 'You are welcome, of course.';
        await stream('One moment, I will look that up. ');
        await new Promise<void>(resolve => { found = resolve; });
        return 'One moment, I will look that up. It will be sunny tomorrow.';
      };
      const { socket, microphone } = await openConversation();
      microphone.hear('Will it rain?');
      await eventually(() => expect(sounds(socket)).toBe('audio-init audio-end'));
      later(5_000);
      microphone.hear('Okay, thank you.');
      await history(socket);
      found();
      await eventually(() => expect(voice.spoken).toHaveLength(3));
      expect(voice.spoken).toEqual([
        'One moment, I will look that up.', 'It will be sunny tomorrow.', 'You are welcome, of course.',
      ]);
      expect(sounds(socket)).not.toContain('pause-audio');
    });

    it('hears one answer to a sentence with a pause in it also when they say it in the middle of another reply', async () => {
      let found = (): void => undefined;
      surface.agent(COMPANION_ONE).respond = async ({ message, stream }) => {
        if (message.content !== 'Will it rain?') return `Reply to: ${message.content}`;
        await stream('One moment, I will look that up. ');
        await new Promise<void>(resolve => { found = resolve; });
        return 'One moment, I will look that up. It will be sunny tomorrow.';
      };
      const { socket, microphone } = await openConversation();
      microphone.hear('Will it rain?');
      await eventually(() => expect(sounds(socket)).toBe('audio-init audio-end'));
      later(5_000);
      microphone.hear('And should I');
      microphone.guess('take');
      microphone.hear('take the dog out?');
      await history(socket);
      found();
      await eventually(() => expect(turnsEnded(socket)).toBe(3));
      await eventually(() => expect(voice.spoken).toHaveLength(3));
      expect(voice.spoken).toEqual([
        'One moment, I will look that up.', 'It will be sunny tomorrow.', 'Reply to: And should I take the dog out?',
      ]);
      expect(sounds(socket)).not.toContain('pause-audio');
    });

    describe.each([
      ['she is working on', false],
      ['she has answered in writing already', true],
    ])('while there is a second question that %s', (_, answered) => {
      it.each<[string, (gateway: { socket: SurfaceSocket; microphone: SyntheticMicrophone }) => void, string[]]>([
        ['a cough', ({ microphone }) => { microphone.guess('Hm'); microphone.guess(''); }, []],
        ['a word', ({ microphone }) => { microphone.guess('Okay'); microphone.hear('Okay.'); }, ['Good.']],
        ['a word that was recognised at once', ({ microphone }) => { microphone.hear('Okay.'); }, ['Good.']],
        ['the Stop button', ({ socket }) => { socket.sendRaw({ schemaVersion: 1, type: 'audio.interrupt', requestId: 'microphone' }); }, []],
      ])('%s ends the answer they hear, and that one is read all the same', async (__, interrupt, then) => {
        const thinking = new Map<string, () => void>();
        const answers = new Map([['Tell me your dream.', LONG], ['Are you there?', 'Yes, I am still with you.'], ['Okay.', 'Good.']]);
        surface.agent(COMPANION_ONE).respond = async ({ message }) => {
          if (message.content !== 'Okay.') await new Promise<void>(resolve => { thinking.set(message.content, resolve); });
          return answers.get(message.content)!;
        };
        voice.state.speechDelayMs = text => (text.startsWith('You were') ? 60_000 : 0);
        const { socket, microphone } = await openConversation();
        microphone.hear('Tell me your dream.');
        await eventually(() => expect(thinking.size).toBe(1));
        later(3_000);
        microphone.guess('Are you');
        microphone.hear('Are you there?');
        await history(socket);
        later(3_000);
        thinking.get('Tell me your dream.')!();
        await eventually(() => expect(thinking.size).toBe(2));
        if (answered) {
          thinking.get('Are you there?')!();
          await eventually(() => expect(turnsEnded(socket)).toBe(2));
        }
        // They hear the first two sentences, and the third is being made.
        await eventually(() => expect(voice.spoken).toHaveLength(3));
        interrupt({ socket, microphone });
        await eventually(() => expect(sounds(socket)).toContain('pause-audio'));
        thinking.get('Are you there?')!();
        await eventually(() => expect(turnsEnded(socket)).toBe(2 + then.length));
        await eventually(() => expect(voice.spoken.slice(-1 - then.length)).toEqual(['Yes, I am still with you.', ...then]));
        await eventually(() => expect(voice.abandoned).toEqual(['You were rowing it, of course.']));
        expect(sounds(socket).match(/pause-audio/gu)).toHaveLength(1);
        await expect(history(socket)).resolves.toEqual([
          'Tell me your dream.', LONG, 'Are you there?', 'Yes, I am still with you.', ...then.flatMap(words => ['Okay.', words]),
        ]);
      });
    });

    it('hears the whole answer after the words that somebody began before her first sound', async () => {
      const ready = Promise.withResolvers<void>();
      voice.state.speechDelayMs = () => 150;
      surface.agent(COMPANION_ONE).respond = async ({ message, stream }) => {
        if (message.content !== 'Tell me your dream.') return 'Yes, I am still with you.';
        await stream(LONG);
        await ready.promise;
        return LONG;
      };
      const { socket, microphone } = await openConversation();
      microphone.hear('Tell me your dream.');
      await eventually(() => expect(sounds(socket)).toBe('audio-init'));
      later(3_000);
      microphone.guess('Are');
      microphone.guess('Are you');
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(sounds(socket)).toBe('audio-init');
      microphone.hear('Are you there?');
      ready.resolve();
      await eventually(() => expect(voice.spoken).toHaveLength(4));
      expect(voice.spoken).toEqual([...LONG.split(/(?<=\.) /u), 'Yes, I am still with you.']);
      expect(sounds(socket)).not.toContain('pause-audio');
    });

    it('stops the reply to a typed message by talking over it, in writing as well', async () => {
      surface.agent(COMPANION_ONE).respond = async ({ signal, stream }) => {
        await stream(`${LONG} And then`);
        await new Promise<void>(resolve => { signal.addEventListener('abort', () => resolve(), { once: true }); });
        throw new Error('interrupted');
      };
      const { socket, microphone } = await openConversation();
      const typed = socket.send('companion.interact', 'conversation.interact', { content: 'Tell me your dream.' });
      await eventually(() => expect(sounds(socket)).toContain('audio-end'));
      microphone.guess('Wait');
      await expect(socket.result(typed)).resolves.toMatchObject({ ok: false, error: { code: 'cancelled' } });
      expect(sounds(socket)).toContain('pause-audio');
      await expect(history(socket)).resolves.toEqual(['Tell me your dream.', `${LONG} And then —`]);
    });

    it('stops her with one short word that was recognised at once, and what she had said stays', async () => {
      let stopped = false;
      surface.agent(COMPANION_ONE).respond = async ({ message, signal, stream }) => {
        if (message.content === 'Stop!') return 'All right, I am quiet.';
        await stream(`${LONG} And then`);
        await new Promise<void>(resolve => { signal.addEventListener('abort', () => resolve(), { once: true }); });
        stopped = true;
        throw new Error('interrupted');
      };
      const { socket, microphone } = await openConversation();
      microphone.hear('Tell me your dream.');
      await eventually(() => expect(sounds(socket)).toContain('audio-end'));
      microphone.hear('Stop!');
      await eventually(() => expect(turnsEnded(socket)).toBe(2));
      expect(stopped).toBe(true);
      expect(sounds(socket)).toContain('pause-audio');
      await expect(history(socket)).resolves.toEqual([
        'Tell me your dream.', `${LONG} And then —`, 'Stop!', 'All right, I am quiet.',
      ]);
    });

    it('hears the first answer to its end when they asked for more while she was thinking', async () => {
      let think = (): void => undefined;
      surface.agent(COMPANION_ONE).respond = async ({ message }) => {
        if (message.content === 'Are you there?') return 'Yes, I am still with you.';
        await new Promise<void>(resolve => { think = resolve; });
        return LONG;
      };
      const { socket, microphone } = await openConversation();
      microphone.hear('Tell me your dream.');
      await eventually(() => expect(surface.agent(COMPANION_ONE).turns).toHaveLength(1));
      later(3_000);
      microphone.hear('Are you there?');
      think();
      await eventually(() => expect(turnsEnded(socket)).toBe(2));
      await eventually(() => expect(voice.spoken).toHaveLength(4));
      expect(voice.spoken).toEqual([...LONG.split(/(?<=\.) /u), 'Yes, I am still with you.']);
      expect(sounds(socket)).not.toContain('pause-audio');
    });

    it.each([
      ['something', ['Are you there?']],
      ['something with a pause in it', ['Are you', 'there?']],
    ])('hears the reply to a typed message also when they said %s while she was thinking about it', async (_, said) => {
      let think = (): void => undefined;
      surface.agent(COMPANION_ONE).respond = async ({ message }) => {
        if (message.content === 'Are you there?') return 'Yes, I am still with you.';
        await new Promise<void>(resolve => { think = resolve; });
        return LONG;
      };
      const { socket, microphone } = await openConversation();
      const typed = socket.send('companion.interact', 'conversation.interact', { content: 'Tell me your dream.' });
      await eventually(() => expect(surface.agent(COMPANION_ONE).turns).toHaveLength(1));
      for (const [index, words] of said.entries()) {
        microphone.hear(words);
        await eventually(() => expect(socket.frames.filter(frame => frame.type === 'audio.turn.started')).toHaveLength(index + 1));
      }
      think();
      await expect(socket.result(typed)).resolves.toMatchObject({ ok: true });
      await eventually(() => expect(voice.spoken).toHaveLength(4));
      expect(voice.spoken).toEqual([...LONG.split(/(?<=\.) /u), 'Yes, I am still with you.']);
      expect(sounds(socket)).not.toContain('pause-audio');
    });

    it('hears no more of what she had begun to say when she decides to say nothing', async () => {
      let decide = (): void => undefined;
      surface.agent(COMPANION_ONE).respond = async ({ stream }) => {
        await stream('I would rather think about this. Well');
        await new Promise<void>(resolve => { decide = resolve; });
        return '';
      };
      const { socket, microphone } = await openConversation();
      microphone.hear('What do you think?');
      await eventually(() => expect(sounds(socket)).toContain('audio-end'));
      decide();
      await eventually(() => expect(turnsEnded(socket)).toBe(1));
      expect(sounds(socket)).toContain('pause-audio');
    });
  });

  it('ends listening and nothing else when speech cannot be transcribed', async () => {
    let finish!: () => void;
    surface.agent(COMPANION_ONE).respond = async ({ message }) => {
      if (message.content === 'tell me a story') await new Promise<void>(resolve => { finish = resolve; });
      return `Reply to: ${message.content}`;
    };
    const { socket, microphone } = await openMicrophone(PERSON_ONE);
    microphone.hear('tell me a story');
    await socket.next(frame => frame.type === 'audio.turn.started');
    microphone.fail();
    await socket.next(frame => frame.type === 'audio.failed' && frame.requestId === 'microphone');

    // The page had not heard of it yet.
    socket.socket.send(encodeCompanionUiAudioChunk(0, Uint8Array.of(1, 0)));
    socket.sendRaw({ schemaVersion: 1, type: 'audio.stop', requestId: 'microphone' });
    finish();
    await socket.next(frame => frame.type === 'audio.turn.ended');
    expect(spoken(socket)).toEqual([
      { role: 'user', content: 'tell me a story', final: true },
      { role: 'assistant', content: 'Reply to: tell me a story', final: true },
    ]);
    await expect(socket.say('and in writing')).resolves.toMatchObject({ ok: true });

    socket.sendRaw({ schemaVersion: 1, type: 'audio.start', requestId: 'again' });
    await socket.next(frame => frame.type === 'audio.ready' && frame.requestId === 'again');
    microphones.at(-1)!.hear('and aloud');
    await eventually(() => expect(spoken(socket).at(-1)).toMatchObject({ content: 'Reply to: and aloud' }));
    expect(JSON.stringify(socket.frames)).not.toContain('error-event');
  });

  it('goes on listening after a turn that failed, says so, and does not tell her those words again', async () => {
    surface.agent(COMPANION_ONE).respond = async ({ message, stream }) => {
      if (message.content !== 'tell me a story') return `Reply to: ${message.content}`;
      await stream('Once upon');
      throw new Error('the model is gone');
    };
    const { socket, microphone } = await openMicrophone(PERSON_ONE);
    microphone.hear('tell me a story');
    await socket.next(frame => frame.type === 'audio.turn.ended');
    expect(socket.frames.filter(frame => frame.type === 'result')).toEqual([
      { schemaVersion: 1, type: 'result', requestId: expect.any(String), ok: false, error: { code: 'internal_error' } },
    ]);
    expect(JSON.stringify(socket.frames)).not.toContain('the model is gone');
    microphone.hear('are you there');
    await eventually(() => expect(spoken(socket).at(-1)).toMatchObject({ content: 'Reply to: are you there' }));
    expect(surface.agent(COMPANION_ONE).turns.map(({ content }) => content)).toEqual(['tell me a story', 'are you there']);
    expect(microphones).toHaveLength(1);
  });

  it('closes when access ends while she answers', async () => {
    surface.agent(COMPANION_ONE).respond = async () => { surface.authority.signOut(token); throw new Error('the model is gone'); };
    const { socket, microphone, token } = await openMicrophone(PERSON_ONE);
    microphone.hear('tell me a story');
    await eventually(() => expect(turnsEnded(socket)).toBe(1));
    microphone.hear('are you there');
    await expect(socket.closed).resolves.toMatchObject({ code: 4403 });
    expect(surface.agent(COMPANION_ONE).turns).toHaveLength(1);
  });

  it('says that the last words were lost when that is only known after the microphone went off', async () => {
    lastWords.held = true;
    const { socket, microphone } = await openMicrophone(PERSON_ONE);
    socket.sendRaw({ schemaVersion: 1, type: 'audio.stop', requestId: 'microphone' });
    await eventually(() => expect(microphone.off).toBe(true));
    microphone.fail();
    await socket.next(frame => frame.type === 'audio.failed' && frame.requestId === 'microphone');
    expect(JSON.stringify(socket.frames)).not.toContain('audio.stopped');
    await expect(socket.say('still here')).resolves.toMatchObject({ ok: true });
  });

  it('shows the last words before it says that listening has ended, so that the page waits for the answer', async () => {
    const { socket, microphone } = await openMicrophone(PERSON_ONE);
    microphone.hear('do you know');
    await socket.next(frame => frame.type === 'audio.turn.ended');
    const before = socket.frames.length;
    lastWords.held = true;
    socket.sendRaw({ schemaVersion: 1, type: 'audio.stop', requestId: 'microphone' });
    await eventually(() => expect(microphone.off).toBe(true));
    lastWords.held = false;
    microphone.hear('what day it is');
    await socket.next((frame, index) => index >= before && frame.type === 'audio.turn.ended');
    expect(socket.frames.slice(before).map(frame => (frame.event as { data: unknown } | undefined)?.data ?? frame.type)).toEqual([
      { role: 'user', content: 'what day it is', live: true },
      'audio.stopped',
      'audio.turn.started',
      { role: 'user', content: 'what day it is', final: true },
      { role: 'assistant', content: 'Reply to: what day it is', final: true },
      'audio.turn.ended',
    ]);

    socket.sendRaw({ schemaVersion: 1, type: 'audio.start', requestId: 'silent' });
    await socket.next(frame => frame.type === 'audio.ready' && frame.requestId === 'silent');
    const silent = socket.frames.length;
    socket.sendRaw({ schemaVersion: 1, type: 'audio.stop', requestId: 'silent' });
    await socket.next(frame => frame.type === 'audio.stopped' && frame.requestId === 'silent');
    expect(socket.frames.slice(silent).map(frame => frame.type)).toEqual(['audio.stopped']);
  });

  it('may try again when the speech provider could not be reached at first', async () => {
    refusal.error = new Error('connection refused');
    const socket = await surface.openBrowser(COMPANION_ONE, surface.authority.signIn(PERSON_ONE));
    await socket.configure();
    socket.sendRaw({ schemaVersion: 1, type: 'audio.start', requestId: 'first' });
    await socket.next(frame => frame.type === 'audio.failed' && frame.requestId === 'first');
    refusal.error = null;
    socket.sendRaw({ schemaVersion: 1, type: 'audio.start', requestId: 'second' });
    await socket.next(frame => frame.type === 'audio.ready' && frame.requestId === 'second');
  });

  it('still closes when more is said than can wait for an answer, and she finishes the one she is writing', async () => {
    let finish = (): void => undefined;
    surface.agent(COMPANION_ONE).respond = async ({ message, signal }) => {
      await new Promise<void>(resolve => {
        finish = resolve;
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
      return `Reply to: ${message.content}`;
    };
    const { socket, microphone, token } = await openMicrophone(PERSON_ONE);
    microphone.hear('tell me a story');
    await eventually(() => expect(surface.agent(COMPANION_ONE).turns).toHaveLength(1));
    later(3_000);
    for (let utterance = 0; utterance < 200; utterance += 1) microphone.hear(`and another thing, number ${utterance}`);
    await expect(socket.closed).resolves.toMatchObject({ code: 4403 });
    expect(JSON.stringify(socket.frames)).not.toContain('audio.failed');
    finish();
    const page = await surface.openBrowser(COMPANION_ONE, token);
    await page.configure('thread.history.v1');
    await eventually(async () => {
      await expect(history(page)).resolves.toEqual(['tell me a story', 'Reply to: tell me a story']);
    });
  });

  describe('whose account is linked to no contact here', () => {
    it('is told so, and is heard again once that is repaired', async () => {
      const { socket, microphone } = await openMicrophone(PERSON_ONE, undefined, 'microphone', 'contact.unlinked.v1');
      surface.contactIds.delete(PERSON_ONE.contactId);
      const before = socket.frames.length;
      microphone.hear('can you hear me');
      await socket.next(frame => frame.type === 'result');
      expect(socket.frames.slice(before)).toMatchObject([
        { type: 'audio.turn.started' },
        { type: 'event', event: { type: 'message', data: { role: 'user', content: 'can you hear me', final: true } } },
        { type: 'audio.turn.ended' },
        { type: 'result', requestId: '', ok: false, error: { code: 'contact_unlinked' } },
      ]);

      surface.contactIds.add(PERSON_ONE.contactId);
      microphone.hear('and now');
      await eventually(() => expect(spoken(socket).at(-1)).toMatchObject({ content: 'Reply to: and now' }));
      expect(surface.agent(COMPANION_ONE).turns.map(({ content }) => content)).toEqual(['and now']);
    });

    it('keeps the first half of a sentence that was refused while the second half was said', async () => {
      const { socket, microphone } = await openMicrophone(PERSON_ONE, undefined, 'microphone', 'contact.unlinked.v1');
      surface.contactIds.delete(PERSON_ONE.contactId);
      const { execute } = GatewayCompanionUiActionBroker.prototype;
      const begun = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      vi.spyOn(GatewayCompanionUiActionBroker.prototype, 'execute')
        .mockImplementationOnce(async function held(this: GatewayCompanionUiActionBroker, input) {
          begun.resolve();
          await released.promise;
          return await execute.call(this, input);
        })
        .mockImplementationOnce(async function repaired(this: GatewayCompanionUiActionBroker, input) {
          surface.contactIds.add(PERSON_ONE.contactId);
          return await execute.call(this, input);
        });
      microphone.hear('I moved the meeting.');
      await begun.promise;
      microphone.hear('And I told everybody.');
      await history(socket);
      released.resolve();
      await eventually(() => expect(turnsEnded(socket)).toBe(2));
      expect(surface.agent(COMPANION_ONE).turns.map(({ content }) => content))
        .toEqual(['I moved the meeting. And I told everybody.']);
    });

    it('loses the line where the page does not know that word', async () => {
      const { socket, microphone } = await openMicrophone(PERSON_ONE);
      surface.contactIds.delete(PERSON_ONE.contactId);
      microphone.hear('can you hear me');
      await expect(socket.closed).resolves.toMatchObject({ code: 4403 });
      expect(JSON.stringify(socket.frames)).toContain('Companion audio relay failed');
      expect(JSON.stringify(socket.frames)).not.toContain('contact_unlinked');
    });
  });

  describe('when the connection is lost while words wait behind an answer', () => {
    const agent = () => surface.agent(COMPANION_ONE);
    const asked = () => agent().turns.map(({ content }) => content);
    const next = 'next:after:microphone';
    let finish: () => void;

    beforeEach(() => {
      agent().respond = async ({ message }) => {
        if (message.content === 'Look up the trains.') await new Promise<void>(resolve => { finish = resolve; });
        return `Reply to: ${message.content}`;
      };
    });

    const sound = async (socket: SurfaceSocket, from: number, to: number): Promise<void> => {
      for (let sequence = from; sequence < to; sequence += 1) {
        socket.socket.send(encodeCompanionUiAudioChunk(sequence, Uint8Array.of(1, 0)));
      }
      await socket.next(frame => frame.type === 'audio.ack' && frame.sequence === to - 1);
    };

    /** She is at work on the first words, the second ones wait, and somebody has begun to say the third. */
    async function threeThings() {
      const page = await openMicrophone(PERSON_ONE);
      await sound(page.socket, 0, 3);
      page.microphone.hear('Look up the trains.');
      await eventually(() => expect(asked()).toHaveLength(1));
      later(5_000);
      await sound(page.socket, 3, 7);
      page.microphone.hear('And book a table.');
      page.microphone.guess('For');
      await page.socket.next(frame => JSON.stringify(frame).includes('"For"'));
      await sound(page.socket, 7, 9);
      expect(turnsEnded(page.socket)).toBe(0);
      return page;
    }

    it.each([
      ['says no goodbye', async () => undefined],
      ['is closed', async ({ socket, microphone }: Awaited<ReturnType<typeof threeThings>>) => {
        await socket.close();
        await eventually(() => expect(microphone.cancelled).toBe(true));
      }],
    ])('answers them once on the next one, where the one before %s', async (_, lose) => {
      const before = await threeThings();
      await lose(before);
      const after = await openMicrophone(PERSON_ONE, before.token, next);
      // The page sends the rest of the sound again, and not what waits here already.
      expect(after.taken).toBe(7);
      finish();
      await after.socket.next(frame => frame.type === 'audio.turn.ended' && frame.requestId === next);
      expect(before.microphone.cancelled).toBe(true);
      after.microphone.hear('For two.');
      before.microphone.hear('For two.');
      await eventually(() => expect(turnsEnded(after.socket)).toBe(2));
      expect(asked()).toEqual(['Look up the trains.', 'And book a table.', 'For two.']);
      expect(spoken(after.socket).filter(event => (event as { final?: boolean }).final)).toEqual([
        { role: 'user', content: 'And book a table.', final: true },
        { role: 'assistant', content: 'Reply to: And book a table.', final: true },
        { role: 'user', content: 'For two.', final: true },
        { role: 'assistant', content: 'Reply to: For two.', final: true },
      ]);
      await expect(history(after.socket)).resolves.toEqual([
        'Look up the trains.', 'Reply to: Look up the trains.', 'And book a table.', 'Reply to: And book a table.',
        'For two.', 'Reply to: For two.',
      ]);
    });

    it('answers words on the next one that were complete only after the session was renewed', async () => {
      const before = await openMicrophone(PERSON_ONE);
      await sound(before.socket, 0, 5);
      const renewed = surface.authority.signIn(PERSON_ONE);
      surface.authority.signOut(before.token);
      before.microphone.hear('Book a table.');
      await expect(before.socket.closed).resolves.toMatchObject({ code: 4403 });
      expect(asked()).toEqual([]);
      const after = await openMicrophone(PERSON_ONE, renewed, next);
      expect(after.taken).toBe(5);
      await after.socket.next(frame => frame.type === 'audio.turn.ended');
      expect(asked()).toEqual(['Book a table.']);
    });

    it('answers words on the next one whose turn came only after the session was renewed', async () => {
      const before = await threeThings();
      const renewed = surface.authority.signIn(PERSON_ONE);
      surface.authority.signOut(before.token);
      finish();
      await expect(before.socket.closed).resolves.toMatchObject({ code: 4403 });
      const after = await openMicrophone(PERSON_ONE, renewed, next);
      expect(after.taken).toBe(7);
      await after.socket.next(frame => frame.type === 'audio.turn.ended');
      expect(asked()).toEqual(['Look up the trains.', 'And book a table.']);
    });

    /** Holds the check of the next words that are complete, until it is let go. */
    function holdScreening(): { begun: Promise<void>; release: () => void } {
      const intake = testShadowIntakeScreening();
      const screen = intake.screen.bind(intake);
      const begun = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      vi.spyOn(intake, 'screen').mockImplementationOnce(async (...input) => {
        begun.resolve();
        await released.promise;
        return await screen(...input);
      });
      return { begun: begun.promise, release: released.resolve };
    }

    it('answers words on the next one that were refused because the session was renewed while they were checked', async () => {
      const before = await openMicrophone(PERSON_ONE);
      await sound(before.socket, 0, 5);
      const screening = holdScreening();
      before.microphone.hear('Book a table.');
      await screening.begun;
      const renewed = surface.authority.signIn(PERSON_ONE);
      surface.authority.signOut(before.token);
      screening.release();
      await expect(before.socket.closed).resolves.toMatchObject({ code: 4403 });
      expect(asked()).toEqual([]);
      // The page would keep a line that it has seen here, and show it twice.
      expect(spoken(before.socket)).not.toContainEqual(expect.objectContaining({ role: 'user', final: true }));
      const after = await openMicrophone(PERSON_ONE, renewed, next);
      expect(after.taken).toBe(5);
      await after.socket.next(frame => frame.type === 'audio.turn.ended');
      after.microphone.hear('For two.');
      await eventually(() => expect(turnsEnded(after.socket)).toBe(2));
      expect(asked()).toEqual(['Book a table.', 'For two.']);
    });

    /** Holds the next turn on its way to her, before anybody has looked at who asks for it. */
    function holdTurn(): { begun: Promise<void>; release: () => void } {
      const { execute } = GatewayCompanionUiActionBroker.prototype;
      const begun = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      vi.spyOn(GatewayCompanionUiActionBroker.prototype, 'execute').mockImplementationOnce(async function held(
        this: GatewayCompanionUiActionBroker, input,
      ) {
        begun.resolve();
        await released.promise;
        return await execute.call(this, input);
      });
      return { begun: begun.promise, release: released.resolve };
    }

    it('answers them also where the page went on before they were refused', async () => {
      const before = await openMicrophone(PERSON_ONE);
      await sound(before.socket, 0, 5);
      const renewed = surface.authority.signIn(PERSON_ONE);
      const turn = holdTurn();
      before.microphone.hear('Book a table.');
      await turn.begun;
      surface.authority.signOut(before.token);
      const after = await openMicrophone(PERSON_ONE, renewed, next);
      after.microphone.hear('For two.');
      await after.socket.next(frame => frame.type === 'audio.turn.ended');
      turn.release();
      // Nothing waits for the lost connection, so they may come after what was said since.
      await eventually(() => expect(asked()).toEqual(['For two.', 'Book a table.']));
    });

    it.each(['lost', 'renewed'])('answers both halves of a sentence whose first one had not reached her on the %s connection', async how => {
      const before = await openMicrophone(PERSON_ONE);
      const renewed = surface.authority.signIn(PERSON_ONE);
      const turn = holdTurn();
      before.microphone.hear('I moved the meeting.');
      await turn.begun;
      before.microphone.hear('And I told everybody.');
      await history(before.socket);
      if (how === 'lost') await before.socket.close();
      else surface.authority.signOut(before.token);
      const after = await openMicrophone(PERSON_ONE, how === 'lost' ? before.token : renewed, next);
      await after.socket.next(frame => frame.type === 'audio.turn.ended');
      turn.release();
      await eventually(() => expect(asked()).toEqual(['And I told everybody.', 'I moved the meeting.']));
    });

    it('answers on the next one also while the turn of the lost one never ends', async () => {
      const before = await openMicrophone(PERSON_ONE);
      const never = Promise.withResolvers<void>();
      const executed = vi.spyOn(GatewayCompanionUiActionBroker.prototype, 'execute').mockImplementationOnce(async () => {
        await never.promise;
      });
      before.microphone.hear('Look up the trains.');
      await eventually(() => expect(executed).toHaveBeenCalled());
      await before.socket.close();
      const after = await openMicrophone(PERSON_ONE, before.token, next);
      after.microphone.hear('Are you there?');
      await after.socket.next(frame => frame.type === 'audio.turn.ended');
      expect(asked()).toEqual(['Are you there?']);
      never.resolve();
    });

    it('keeps words for the next one where the connection has had as many requests as it may', async () => {
      const before = await openMicrophone(PERSON_ONE);
      for (let request = 0; request < 4_094; request += 1) {
        before.socket.sendRaw({ schemaVersion: 1, type: 'session.sight', views: [] });
      }
      await sound(before.socket, 0, 1);
      before.microphone.hear('Book a table.');
      await expect(before.socket.closed).resolves.toMatchObject({ code: 4403 });
      const after = await openMicrophone(PERSON_ONE, before.token, next);
      await after.socket.next(frame => frame.type === 'audio.turn.ended');
      expect(asked()).toEqual(['Book a table.']);
    });

    it('stays with the newest connection when an older one is ready only after it', async () => {
      const before = await openMicrophone(PERSON_ONE);
      await sound(before.socket, 0, 7);
      const slow = Promise.withResolvers<void>();
      opening = slow.promise;
      const second = await surface.openBrowser(COMPANION_ONE, before.token);
      await second.configure();
      second.sendRaw({ schemaVersion: 1, type: 'audio.start', requestId: next });
      await eventually(() => expect(opening).toBeNull());
      const third = await openMicrophone(PERSON_ONE, before.token, 'third:after:microphone');
      expect(third.taken).toBe(0);
      slow.resolve();
      await expect(second.closed).resolves.toMatchObject({ code: 4403 });
      expect(microphones.at(-1)!.cancelled).toBe(true);
      await sound(third.socket, 0, 2);
      third.microphone.hear('Book a table.');
      await third.socket.next(frame => frame.type === 'audio.turn.ended');
      expect(asked()).toEqual(['Book a table.']);
    });

    it('knows words whose turn had begun when the page could no longer hear of it', async () => {
      const before = await openMicrophone(PERSON_ONE);
      await sound(before.socket, 0, 3);
      before.microphone.hear('Look up the trains.');
      await eventually(() => expect(asked()).toHaveLength(1));
      const after = await openMicrophone(PERSON_ONE, before.token, next);
      expect(after.taken).toBe(3);
      finish();
      await eventually(async () => {
        await expect(history(after.socket)).resolves.toEqual(['Look up the trains.', 'Reply to: Look up the trains.']);
      });
      expect(asked()).toEqual(['Look up the trains.']);
    });

    it('does not lose them to a page that never heard that it could go on', async () => {
      const before = await threeThings();
      const screening = holdScreening();
      const second = await openMicrophone(PERSON_ONE, before.token, next);
      expect(second.taken).toBe(7);
      finish();
      await screening.begun;
      // Its answer was lost, so the page still goes on with the first one.
      const third = await openMicrophone(PERSON_ONE, before.token, 'third:after:microphone');
      expect(third.taken).toBe(7);
      screening.release();
      await third.socket.next(frame => frame.type === 'audio.turn.ended');
      expect(asked()).toEqual(['Look up the trains.', 'And book a table.']);
      expect(second.socket.frames.some(frame => frame.type === 'audio.turn.started')).toBe(false);
    });

    it('answers them once and in order when the page went on twice before the answer in front of them ended', async () => {
      const before = await threeThings();
      await openMicrophone(PERSON_ONE, before.token, next);
      const third = await openMicrophone(PERSON_ONE, before.token, 'third:after:next');
      third.microphone.hear('For two.');
      await history(third.socket);
      finish();
      await eventually(async () => {
        await expect(history(third.socket)).resolves.toEqual([
          'Look up the trains.', 'Reply to: Look up the trains.', 'And book a table.', 'Reply to: And book a table.',
          'For two.', 'Reply to: For two.',
        ]);
      });
      expect(asked()).toEqual(['Look up the trains.', 'And book a table.', 'For two.']);
    });

    it('gives them to nobody else, and says that it does not know the stream', async () => {
      const before = await threeThings();
      const other = await openMicrophone(PERSON_TWO, undefined, next);
      expect(other.taken).toBeUndefined();
      const unknown = await openMicrophone(PERSON_ONE, before.token, 'next:after:something');
      expect(unknown.taken).toBeUndefined();
      expect(before.microphone.cancelled).toBe(false);
      before.microphone.guess('');
      finish();
      await eventually(() => expect(turnsEnded(before.socket)).toBe(2));
      expect(asked()).toEqual(['Look up the trains.', 'And book a table.']);
      expect(turnsEnded(other.socket) + turnsEnded(unknown.socket)).toBe(0);
    });

    it('leaves the stream of another window alone, as the one of an older page that names none', async () => {
      const before = await threeThings();
      const other = await openMicrophone(PERSON_ONE, before.token, 'another');
      expect(other.taken).toBeUndefined();
      before.microphone.guess('');
      finish();
      await eventually(() => expect(turnsEnded(before.socket)).toBe(2));
      expect(asked()).toEqual(['Look up the trains.', 'And book a table.']);
      expect(before.microphone.cancelled).toBe(false);
    });
  });

  it('still closes for sound that breaks the protocol', async () => {
    const { socket } = await openMicrophone(PERSON_ONE);
    socket.socket.send(encodeCompanionUiAudioChunk(7, Uint8Array.of(1, 0)));
    await expect(socket.closed).resolves.toMatchObject({ code: 4403 });
  });

  it('opens no microphone for a person who has signed out', async () => {
    const token = surface.authority.signIn(PERSON_ONE);
    const socket = await surface.openBrowser(COMPANION_ONE, token);
    await socket.configure();
    surface.authority.signOut(token);
    socket.sendRaw({ schemaVersion: 1, type: 'audio.start', requestId: 'microphone' });
    await expect(socket.closed).resolves.toMatchObject({ code: 4403 });
    expect(microphones).toEqual([]);
  });

  it('delivers nothing that is heard after the person signed out', async () => {
    const { socket, microphone, token } = await openMicrophone(PERSON_ONE);
    surface.authority.signOut(token);
    microphone.hear('too late');
    await expect(socket.closed).resolves.toMatchObject({ code: 4403 });
    expect(microphone.cancelled).toBe(true);
    expect(surface.agent(COMPANION_ONE).turns).toEqual([]);
    expect(JSON.stringify(socket.frames)).not.toContain('too late');
  });
});
