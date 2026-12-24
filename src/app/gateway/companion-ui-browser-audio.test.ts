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

  hear(text: string): void {
    this.heard.push({ type: 'final', text, utteranceFinal: true });
    this.wake();
  }

  end(): void {
    this.ended = true;
    this.wake();
  }

  async *transcripts(): AsyncIterable<SttTranscriptChunk> {
    for (;;) {
      while (this.heard.length > 0) yield this.heard.shift()!;
      if (this.ended) return;
      await new Promise<void>(resolve => { this.wake = resolve; });
    }
  }
}

const microphones: SyntheticMicrophone[] = [];
const connector: StreamingSttConnector = {
  id: 'synthetic',
  startStream: async () => {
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
      capabilities: ['text', 'vision', 'image_upload', 'touch', 'audio_input', 'speech_to_text'],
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
