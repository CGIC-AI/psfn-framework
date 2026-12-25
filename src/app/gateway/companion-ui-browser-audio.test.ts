import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  StreamingSttConnector,
  SttTranscriptChunk,
} from '../../primitives/voice/connectors/stt/types.js';
import { companionUiThreadChannelId } from '../../shared/contracts/browser-session-attachment.js';
import { encodeCompanionUiAudioChunk } from '../../shared/contracts/companion-ui-audio.js';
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
const connector: StreamingSttConnector = {
  id: 'synthetic',
  startStream: async () => {
    if (refusal.error) throw refusal.error;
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
    surface = await startCompanionUiSurface();
    surface.authority.grant(PERSON_ONE, COMPANION_ONE, 'owner');
    surface.authority.grant(PERSON_TWO, COMPANION_ONE, 'member');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await surface.close();
  });

  async function openMicrophone(person: SurfacePerson, token = surface.authority.signIn(person)) {
    const socket = await surface.openBrowser(COMPANION_ONE, token);
    await socket.configure('reply.deltas.v1', 'thread.history.v1');
    socket.sendRaw({ schemaVersion: 1, type: 'audio.start', requestId: 'microphone' });
    await socket.next(frame => frame.type === 'audio.ready');
    return { socket, microphone: microphones.at(-1)!, token };
  }

  function spoken(socket: SurfaceSocket): unknown[] {
    return socket.frames
      .filter(frame => frame.type === 'event')
      .map(frame => (frame.event as { data: unknown }).data);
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

  it('shows her words while she writes them, and none after somebody has stopped her', async () => {
    const written: string[] = [];
    surface.agent(COMPANION_ONE).respond = async ({ message, stream, signal }) => {
      await stream('Let me ');
      await stream('think.');
      written.push(message.content);
      if (message.content === 'never mind') {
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

    microphone.hear('never mind');
    await eventually(() => expect(written).toHaveLength(2));
    socket.sendRaw({ schemaVersion: 1, type: 'audio.interrupt', requestId: 'microphone' });
    await eventually(() => expect(socket.frames.filter(frame => frame.type === 'audio.turn.ended')).toHaveLength(2));
    expect(JSON.stringify(socket.frames)).not.toContain('another thing');
  });

  it('never mixes up two people speaking at once', async () => {
    const releases = new Map<string, () => void>();
    surface.agent(COMPANION_ONE).respond = async ({ message, signal }) => {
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
      { role: 'assistant', content: 'Reply to: first secret', final: true },
    ]);
    expect(JSON.stringify(second.socket.frames)).not.toContain('first secret');
    expect(JSON.stringify(second.socket.frames)).not.toContain('Reply to');
  });

  it('finishes the reply to speech when its connection is lost, and has it on the next one', async () => {
    let finish!: () => void;
    surface.agent(COMPANION_ONE).respond = async ({ message }) => {
      await new Promise<void>(resolve => { finish = resolve; });
      return `Reply to: ${message.content}`;
    };
    const { socket, microphone, token } = await openMicrophone(PERSON_ONE);
    microphone.hear('tell me a story');
    await eventually(() => expect(surface.agent(COMPANION_ONE).turns).toHaveLength(1));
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
    const answers: Array<() => void> = [];

    beforeEach(() => {
      answers.length = 0;
      surface.agent(COMPANION_ONE).respond = async ({ message, signal }) => {
        await new Promise<void>((resolve, reject) => {
          answers.push(resolve);
          signal.addEventListener('abort', () => reject(new Error('interrupted')), { once: true });
        });
        return `Reply to: ${message.content}`;
      };
    });

    it('lets go of the first answer and gives one after the rest', async () => {
      const { socket, microphone } = await openMicrophone(PERSON_ONE);
      microphone.hear('I moved the meeting.');
      await eventually(() => expect(answers).toHaveLength(1));
      microphone.guess('And I');
      await socket.next(frame => frame.type === 'audio.turn.ended');
      microphone.hear('And I told everybody.');
      await eventually(() => expect(answers).toHaveLength(2));
      answers[1]!();
      await eventually(() => expect(spoken(socket)).toEqual([
        { role: 'user', content: 'I moved the meeting.', final: true },
        { role: 'user', content: 'And I', live: true },
        { role: 'user', content: 'And I told everybody.', final: true },
        { role: 'assistant', content: 'Reply to: And I told everybody.', final: true },
      ]));
      expect(surface.agent(COMPANION_ONE).turns).toMatchObject([
        { content: 'I moved the meeting.' }, { content: 'And I told everybody.' },
      ]);
    });

    it('keeps an answer that somebody has waited for', async () => {
      const { socket, microphone } = await openMicrophone(PERSON_ONE);
      microphone.hear('Look it up, please.');
      await eventually(() => expect(answers).toHaveLength(1));
      const now = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(now + 3_000);
      microphone.guess('Take your time');
      await socket.next(frame => JSON.stringify(frame).includes('Take your time'));
      answers[0]!();
      await eventually(() => expect(spoken(socket).at(-1)).toMatchObject({ content: 'Reply to: Look it up, please.' }));
    });

    it('does not take noise for words', async () => {
      const { socket, microphone } = await openMicrophone(PERSON_ONE);
      microphone.hear('Good night.');
      await eventually(() => expect(answers).toHaveLength(1));
      microphone.guess('');
      await socket.next(frame => JSON.stringify(frame).includes('"live":true'));
      answers[0]!();
      await eventually(() => expect(spoken(socket).at(-1)).toMatchObject({ content: 'Reply to: Good night.' }));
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

  it('still closes when more is said than can wait for an answer', async () => {
    surface.agent(COMPANION_ONE).respond = async ({ signal }) => {
      await new Promise<void>(resolve => { signal.addEventListener('abort', () => resolve(), { once: true }); });
      return '';
    };
    const { socket, microphone } = await openMicrophone(PERSON_ONE);
    for (let utterance = 0; utterance < 200; utterance += 1) microphone.hear(`and another thing, number ${utterance}`);
    await expect(socket.closed).resolves.toMatchObject({ code: 4403 });
    expect(JSON.stringify(socket.frames)).not.toContain('audio.failed');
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
