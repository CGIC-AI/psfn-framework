import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AUDIO_END_SIGNAL,
  AUDIO_INIT_SIGNAL,
  VOICE_PLAYBACK_LIMITS,
} from '../../../companion-ui/src/lib/audio/frame-reassembly.js';
import type { StreamingTtsConnector } from '../../primitives/voice/connectors/tts/types.js';
import { DEFAULT_VOICE_SECURITY_LIMITS } from '../../primitives/voice/policy/security.js';
import { createCompanionId } from '../../shared/routing/companion-id.js';
import { WEBSOCKET_OUTPUT_LIMITS } from '../../shared/net/bounded-websocket-output.js';
import {
  GatewayCompanionUiSpeech,
  type CompanionUiSpeechEvent,
} from './companion-ui-speech.js';

const COMPANION = createCompanionId('11111111-1111-4111-8111-111111111111');
const RATE = 24_000;
const NOTICE = {
  type: 'error-event',
  data: { message: 'Spoken reply unavailable; the reply remains in chat', scope: 'speech' },
};
const OPEN = { type: 'text', data: 'audio-init' };
const PAUSE = { type: 'action', data: 'pause-audio' };
/** What she may say in one turn. */
const MOST = DEFAULT_VOICE_SECURITY_LIMITS.maxTtsChars;
const FOUR = 'This is the first sentence. This is the second sentence. This is the third sentence. This is the fourth sentence.';

/** Half a second of sound for every sentence, once the test lets it finish. */
class FakeVoice {
  readonly asked: string[] = [];
  readonly encodings: unknown[] = [];
  readonly cancelled: string[] = [];
  running = 0;
  mostRunning = 0;
  clip: (text: string) => Buffer = () => Buffer.alloc(RATE);
  /** Answers after this long; a test may replace it. */
  take: (text: string) => Promise<void> = async () => undefined;

  connector(pcm = true): StreamingTtsConnector {
    return {
      id: 'fake',
      ...(pcm ? { pcmSampleRateHz: RATE } : {}),
      synthesizeStream: async () => { throw new Error('unused'); },
      synthesizeBuffer: async ({ text, encoding }, signal) => {
        this.asked.push(text);
        this.encodings.push(encoding);
        this.running += 1;
        this.mostRunning = Math.max(this.mostRunning, this.running);
        const stopped = new Promise<never>((_, reject) => {
          signal!.addEventListener('abort', () => {
            this.cancelled.push(text);
            reject(new Error('aborted'));
          }, { once: true });
        });
        stopped.catch(() => undefined);
        try {
          await Promise.race([this.take(text), stopped]);
          return this.clip(text);
        } finally {
          this.running -= 1;
        }
      },
    };
  }
}

function service(voice: FakeVoice, options: { pcm?: boolean } = {}) {
  return new GatewayCompanionUiSpeech({
    createConnector: () => voice.connector(options.pcm),
    sentences: { minSegmentLength: 24, maxBufferLength: 240 },
  });
}

function socketOn(speech: GatewayCompanionUiSpeech, overrides: { refresh?: () => Promise<void> } = {}) {
  const events: CompanionUiSpeechEvent[] = [];
  const session = speech.open({
    companionId: COMPANION,
    send: async event => { events.push(event); },
    refresh: overrides.refresh ?? (async () => undefined),
  });
  session.setWanted(true);
  return { events, session };
}

/** What a browser would play: one file for each bracket that was closed. */
function clips(events: readonly CompanionUiSpeechEvent[]): Buffer[] {
  const whole: Buffer[] = [];
  let open: string[] | null = null;
  for (const event of events) {
    if (event.type === 'text' && event.data === AUDIO_INIT_SIGNAL) {
      expect(open).toBeNull();
      open = [];
    } else if (event.type === 'audio') {
      open!.push(event.data);
    } else if (event.type === 'text') {
      expect(event.data).toBe(AUDIO_END_SIGNAL);
      whole.push(Buffer.concat(open!.map(chunk => Buffer.from(chunk, 'base64'))));
      open = null;
    } else {
      open = null;
    }
  }
  return whole;
}

type Session = ReturnType<GatewayCompanionUiSpeech['open']>;
const reply = (content: string, more: object = {}) => ({ content, channelId: 'thread', inputTokens: 1, outputTokens: 1, ...more });
const settle = () => vi.advanceTimersByTimeAsync(0);

describe('Her voice on one Companion UI socket', () => {
  let voice: FakeVoice;

  beforeEach(() => {
    vi.useFakeTimers();
    voice = new FakeVoice();
  });
  afterEach(() => { vi.useRealTimers(); });

  describe('while the reply is being written', () => {
    const words = (turn: { write: (text: string) => void }, text: string): void => {
      for (const word of text.split(/(?<=\s)/u)) turn.write(word);
    };

    it('waits for the HUD reply and reads only the dialogue, leaving the transcript intact', async () => {
      const { events, session } = socketOn(service(voice));
      session.setWanted(true, true);
      const turn = session.beginTurn();
      const content = 'She looks out through the open door. _Her ears twitch._ “Welcome back!” *waves*';
      words(turn, content);
      await settle();
      expect(voice.asked).toEqual([]);
      const result = reply(content);
      turn.answer(result);
      turn.end();
      await settle();
      expect(voice.asked).toEqual(['Welcome back!']);
      expect(clips(events)).toHaveLength(1);
      expect(events.at(-1)).toEqual({ type: 'text', data: 'audio-end', caption: 'Welcome back!' });
      expect(result.content).toBe(content);
    });

    it('keeps a HUD action silent and still reads a plain response', async () => {
      const { events, session } = socketOn(service(voice));
      session.setWanted(true, true);
      session.beginTurn().answer(reply('_She folds the letter._ [pause]'));
      await settle();
      expect(events).toEqual([]);
      session.beginTurn().answer(reply('I am here. *waves*'));
      await settle();
      expect(voice.asked).toEqual(['I am here.']);
    });

    it('does not let a queued HUD fragment come through after a mode switch', async () => {
      const { session } = socketOn(service(voice));
      session.setWanted(true, true);
      const turn = session.beginTurn();
      words(turn, 'She reads through the entire letter. Then she turns. ');
      session.setWanted(true);
      await settle();
      expect(voice.asked).toEqual([]);
      turn.answer(reply('I finished the letter.'));
      await settle();
      expect(voice.asked).toEqual(['I finished the letter.']);
    });

    it('says the first sentence before the last is written, and every sentence once', async () => {
      const { events, session } = socketOn(service(voice));
      const turn = session.beginTurn();
      words(turn, 'This is the first sentence. *She looks up. Then she smiles.* This is ');
      await settle();
      expect(voice.asked).toEqual(['This is the first sentence.']);
      expect(clips(events)).toHaveLength(1);
      // Nothing is announced that is not written yet.
      expect(events.at(-1)).toEqual({ type: 'text', data: 'audio-end' });
      words(turn, 'the second one. And the last');
      turn.answer(reply('This is the first sentence. *She looks up. Then she smiles.* This is the second one. And the last'));
      turn.end();
      await settle();
      expect(voice.asked).toEqual(['This is the first sentence.', 'This is the second one.', 'And the last']);
      expect(clips(events)).toHaveLength(3);
    });

    it.each([
      ['nothing, when she chose silence', reply('', { noReply: { reason: 'x' } }), []],
      ['the reply as it was decided', reply('I would rather not say that now.'), ['I would rather not say that now.']],
    ])('stops and says %s', async (_, result, then) => {
      const { events, session } = socketOn(service(voice));
      const turn = session.beginTurn();
      words(turn, 'Of course I can tell you. One moment');
      await settle();
      turn.answer(result);
      turn.end();
      await settle();
      expect(events).toContainEqual(PAUSE);
      expect(voice.asked).toEqual(['Of course I can tell you.', ...then]);
    });

    it('finishes what was written of a turn that failed', async () => {
      const { events, session } = socketOn(service(voice));
      const turn = session.beginTurn();
      words(turn, 'Of course I can tell you. One moment');
      turn.end();
      words(turn, 'more. And even more of this. ');
      await settle();
      expect(voice.asked).toEqual(['Of course I can tell you.']);
      expect(events).not.toContainEqual(PAUSE);
    });

    it('is silent at once when somebody talks over her, whatever is still written', async () => {
      const { session } = socketOn(service(voice));
      const turn = session.beginTurn();
      words(turn, 'Of course I can tell you. One moment');
      await settle();
      session.stop();
      words(turn, 'more. And even more of this. ');
      turn.answer(reply('Of course I can tell you. One moment more. And even more of this.'));
      await settle();
      expect(voice.asked).toEqual(['Of course I can tell you.']);
    });

    it('waits for the whole reply where the page began to listen in the middle', async () => {
      const { session } = socketOn(service(voice));
      session.setWanted(false);
      const turn = session.beginTurn();
      words(turn, 'This is the first sentence. ');
      await settle();
      session.setWanted(true);
      words(turn, 'This is the second sentence. ');
      await settle();
      expect(voice.asked).toEqual([]);
      turn.answer(reply('This is the first sentence. This is the second sentence.'));
      await settle();
      expect(voice.asked).toEqual(['This is the first sentence.', 'This is the second sentence.']);
    });

    it('says no more in pieces than at once', async () => {
      const long = 'She counts one more sheep now. '.repeat(400);
      const { session } = socketOn(service(voice));
      const turn = session.beginTurn();
      words(turn, long);
      turn.answer(reply(long));
      await vi.advanceTimersByTimeAsync(600_000);
      const inPieces = voice.asked.splice(0);
      session.beginTurn().answer(reply(long));
      await vi.advanceTimersByTimeAsync(600_000);
      expect(inPieces).toEqual(voice.asked);
    });

    it.each([1, 7, 64, 100_000])('stops at the sentence that does not fit, in pieces of %i characters', async size => {
      const sheep = 'She counts one more sheep now.';
      const filled = `${sheep} `.repeat(Math.floor(MOST / sheep.length) - 2);
      // The long one would be too much. The short one behind it would not, and nobody would know what was left out.
      const text = `${filled}This one is a good deal longer than what is left of everything that she may say. She sleeps by now, I think. So do they.`;
      const { events, session } = socketOn(service(voice));
      const turn = session.beginTurn();
      for (let at = 0; at < text.length; at += size) turn.write(text.slice(at, at + size));
      await vi.advanceTimersByTimeAsync(600_000);
      turn.answer(reply(text));
      turn.end();
      await vi.advanceTimersByTimeAsync(600_000);
      expect(voice.asked.join(' ')).toBe(filled.trim());
      expect(events).not.toContainEqual(PAUSE);
    });

    it('says what she wrote before she used a tool once, and goes on behind it', async () => {
      const { events, session } = socketOn(service(voice));
      const turn = session.beginTurn();
      words(turn, 'One moment, I will look that up.');
      await settle();
      // The next message begins a new paragraph, which also ends the sentence before it.
      words(turn, '\n\nThe train leaves at nine in the morning. ');
      await settle();
      expect(voice.asked).toEqual(['One moment, I will look that up.', 'The train leaves at nine in the morning.']);
      turn.answer(reply('One moment, I will look that up.\n\nThe train leaves at nine in the morning. Sleep well until then.'));
      turn.end();
      await settle();
      expect(voice.asked).toEqual([
        'One moment, I will look that up.', 'The train leaves at nine in the morning.', 'Sleep well until then.',
      ]);
      expect(events).not.toContainEqual(PAUSE);
    });
  });

  describe('when more was said before she began to answer', () => {
    it('says the first answer to its end, and then the second one, which is written meanwhile', async () => {
      const { events, session } = socketOn(service(voice));
      session.queueTurn().answer(reply('Here is what I found for you.'));
      const next = session.queueTurn();
      next.write('And yes, I am still here. ');
      await settle();
      expect(session.audible).toBe(true);
      expect(voice.asked).toEqual(['Here is what I found for you.']);
      // Half a second of sound: the first answer has been heard by now.
      await vi.advanceTimersByTimeAsync(500);
      expect(voice.asked).toEqual(['Here is what I found for you.', 'And yes, I am still here.']);
      next.write('What else? ');
      next.answer(reply('And yes, I am still here. What else?'));
      next.end();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(voice.asked.slice(2)).toEqual(['What else?']);
      expect(clips(events)).toHaveLength(3);
      expect(events).not.toContainEqual(PAUSE);
      expect(session.speaking).toBe(false);
    });

    it.each([
      ['somebody stops her', (session: Session) => { session.stop(); }, []],
      ['somebody writes to her', (session: Session) => { session.beginTurn().answer(reply('Good to read from you!')); }, ['Good to read from you!']],
      ['the page is gone', (session: Session) => { session.close(); }, []],
      ['nobody listens any more', (session: Session) => { session.setWanted(false); }, []],
    ])('says neither of them once %s', async (_, happens, then) => {
      const { session } = socketOn(service(voice));
      session.queueTurn().answer(reply('Here is what I found for you.'));
      const next = session.queueTurn();
      await settle();
      next.answer(reply('And yes, I am still here.'));
      happens(session);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(voice.asked).toEqual(['Here is what I found for you.', ...then]);
    });

    it('reads every answer that waits, in the order of the questions', async () => {
      const { events, session } = socketOn(service(voice));
      const answers = ['Here is what I found for you.', 'And yes, I am still here.', 'It is a quarter past eight.'];
      for (const words of answers) {
        const turn = session.queueTurn();
        turn.answer(reply(words));
        turn.end();
      }
      await settle();
      expect(voice.asked).toEqual(answers.slice(0, 1));
      await vi.advanceTimersByTimeAsync(5_000);
      expect(voice.asked).toEqual(answers);
      expect(clips(events)).toHaveLength(3);
    });

    it('reads the first answer also where she was still thinking about it', async () => {
      const { events, session } = socketOn(service(voice));
      const typed = session.beginTurn();
      const next = session.queueTurn();
      typed.write('Here is what I found for you. ');
      typed.answer(reply('Here is what I found for you.'));
      typed.end();
      next.write('And yes, I am still here. ');
      next.answer(reply('And yes, I am still here.'));
      next.end();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(voice.asked).toEqual(['Here is what I found for you.', 'And yes, I am still here.']);
      expect(clips(events)).toHaveLength(2);
      expect(events).not.toContainEqual(PAUSE);
    });

    it('reads one after the other also where the second answer came first', async () => {
      const { events, session } = socketOn(service(voice));
      const typed = session.beginTurn();
      const next = session.queueTurn();
      next.write('And yes, I am still here. ');
      await settle();
      typed.write('Here is what I found for you. ');
      next.answer(reply('And yes, I am still here.'));
      next.end();
      typed.answer(reply('Here is what I found for you.'));
      await settle();
      expect(voice.asked).toEqual(['And yes, I am still here.']);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(voice.asked).toEqual(['And yes, I am still here.', 'Here is what I found for you.']);
      expect(clips(events)).toHaveLength(2);
    });

    it.each([
      ['waits behind it', true],
      ['came before it', false],
    ])('reads the first answer also where the second is taken back that %s', async (_, first) => {
      const { events, session } = socketOn(service(voice));
      const typed = session.beginTurn();
      const next = session.queueTurn();
      session.hold();
      if (first) typed.answer(reply('Here is what I found for you.'));
      next.write('And yes, I am still here. ');
      await settle();
      next.drop();
      next.write('It is a quarter past eight. ');
      next.end();
      if (!first) typed.answer(reply('Here is what I found for you.'));
      session.release();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(voice.asked).toEqual(['Here is what I found for you.']);
      expect(clips(events)).toHaveLength(1);
      expect(events).not.toContainEqual(PAUSE);
    });

    it.each([
      ['page', (session: Session) => { session.skip(); }, 0],
      ['words of the person', (session: Session) => { expect(session.interrupt()).toBe(true); }, 1],
    ])('does not begin again with an answer that the %s ended while she wrote it, and reads the second one', async (_, end, stopped) => {
      const { session } = socketOn(service(voice));
      const stopFirst = vi.fn();
      const stopSecond = vi.fn();
      const first = session.beginTurn(stopFirst);
      const second = session.queueTurn(stopSecond);
      expect(session.interrupt()).toBe(false);
      first.write('Here is what I found for you. ');
      await settle();
      end(session);
      first.write('It will be sunny tomorrow. ');
      first.answer(reply('Here is what I found for you. It will be sunny tomorrow.'));
      second.answer(reply('And yes, I am still here.'));
      await vi.advanceTimersByTimeAsync(5_000);
      expect(voice.asked).toEqual(['Here is what I found for you.', 'And yes, I am still here.']);
      expect(session.interrupt()).toBe(false);
      expect(stopFirst).toHaveBeenCalledTimes(stopped);
      expect(stopSecond).not.toHaveBeenCalled();
    });

    it('reads the first answer also where nothing came of the second', async () => {
      const { session } = socketOn(service(voice));
      const typed = session.beginTurn();
      session.queueTurn().end();
      typed.answer(reply('Here is what I found for you.'));
      await settle();
      expect(voice.asked).toEqual(['Here is what I found for you.']);
    });

    it.each([
      ['stopped her', (session: Session) => { session.stop(); }],
      ['wrote to her', (session: Session) => { session.beginTurn(); }],
    ])('says nothing of an answer that somebody %s before', async (_, happens) => {
      const { session } = socketOn(service(voice));
      const next = session.queueTurn();
      happens(session);
      next.write('And yes, I am still here. ');
      next.answer(reply('And yes, I am still here.'));
      await vi.advanceTimersByTimeAsync(5_000);
      expect(voice.asked).toEqual([]);
    });

    it('says the second answer where the first could not be said', async () => {
      voice.take = async text => { if (text.includes('found')) throw new Error('Speech server answered HTTP 400'); };
      const { events, session } = socketOn(service(voice));
      session.queueTurn().answer(reply('Here is what I found for you.'));
      session.queueTurn().answer(reply('And yes, I am still here.'));
      await vi.advanceTimersByTimeAsync(5_000);
      expect(events.filter(event => event.type === 'error-event')).toEqual([NOTICE]);
      expect(clips(events)).toHaveLength(1);
    });
  });

  describe('while somebody else is talking', () => {
    it('does not begin before they are done, and has not told the page that she would', async () => {
      const { events, session } = socketOn(service(voice));
      const turn = session.beginTurn();
      session.hold();
      turn.answer(reply(FOUR));
      turn.end();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(events).toEqual([]);
      expect(session.speaking).toBe(false);
      session.release();
      // Somebody who goes on at once holds her again, before she has begun.
      session.hold();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(events).toEqual([]);
      session.release();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(clips(events)).toHaveLength(4);
    });

    it('is silent while nothing more is written, and does not go on before they are done', async () => {
      const { events, session } = socketOn(service(voice));
      const turn = session.beginTurn();
      turn.write('One moment, I will look that up. ');
      expect(turn.heard).toBe(false);
      await settle();
      expect([turn.heard, session.speaking, session.audible]).toEqual([true, true, true]);
      await vi.advanceTimersByTimeAsync(500);
      expect([turn.heard, session.speaking, session.audible]).toEqual([true, false, false]);
      session.hold();
      turn.answer(reply('One moment, I will look that up. It will be sunny tomorrow.'));
      await vi.advanceTimersByTimeAsync(5_000);
      expect(clips(events)).toHaveLength(1);
      session.release();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(clips(events)).toHaveLength(2);
      expect(session.speaking).toBe(false);
    });

    it.each([
      ['first', 0],
      ['second', 1],
    ])('keeps the %s sentence, which was being made when they began, until they are done', async (which, before) => {
      const made = Promise.withResolvers<void>();
      voice.take = async text => { if (text.includes(which)) await made.promise; };
      const { events, session } = socketOn(service(voice));
      session.beginTurn().answer(reply(FOUR));
      await vi.advanceTimersByTimeAsync(5_000);
      expect([session.speaking, session.audible]).toEqual([before > 0, false]);
      session.hold();
      made.resolve();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(clips(events)).toHaveLength(before);
      session.release();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(clips(events)).toHaveLength(4);
      expect(events).not.toContainEqual(PAUSE);
    });

    it('does not begin where they began while her first sentence was on its way', async () => {
      const events: CompanionUiSpeechEvent[] = [];
      const taken = Promise.withResolvers<void>();
      const session = service(voice).open({
        companionId: COMPANION,
        send: async event => {
          events.push(event);
          if (event.type === 'audio') await taken.promise;
        },
        refresh: async () => undefined,
      });
      session.setWanted(true);
      const turn = session.beginTurn();
      turn.answer(reply('Good morning, my dear friend!'));
      await settle();
      expect(events.map(event => event.type)).toEqual(['text', 'audio']);
      session.hold();
      taken.resolve();
      await vi.advanceTimersByTimeAsync(5_000);
      expect([clips(events).length, turn.heard, session.audible]).toEqual([0, false, false]);
      session.release();
      await settle();
      expect([clips(events).length, turn.heard, session.audible]).toEqual([1, true, true]);
    });

    it('never begins where it was stopped meanwhile, or where the page is gone', async () => {
      const { events, session } = socketOn(service(voice));
      session.hold();
      session.beginTurn().answer(reply(FOUR));
      await settle();
      session.stop();
      session.release();
      await vi.advanceTimersByTimeAsync(5_000);
      session.hold();
      session.beginTurn().answer(reply(FOUR));
      await settle();
      session.close();
      session.release();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(events).toEqual([]);
      expect(voice.asked).toEqual([]);
    });
  });

  it('reads a reply one sentence at a time, each as a whole WAV file', async () => {
    const { events, session } = socketOn(service(voice));
    session.beginTurn().answer(reply('**Good morning**, my dear friend! *smiles* How did you sleep last night? 😊'));
    await settle();
    expect(voice.asked).toEqual(['Good morning, my dear friend!', 'How did you sleep last night?']);
    expect(voice.encodings).toEqual(['pcm_s16le', 'pcm_s16le']);
    const played = clips(events);
    expect(played).toHaveLength(2);
    for (const wav of played) {
      expect(wav.toString('latin1', 0, 4)).toBe('RIFF');
      expect(wav.readUInt32LE(24)).toBe(RATE);
      expect(wav.byteLength).toBe(44 + RATE);
    }
  });

  it('hands on an MP3 file as the provider made it', async () => {
    voice.clip = () => Buffer.from('an mp3 file');
    const { events, session } = socketOn(service(voice, { pcm: false }));
    session.beginTurn().answer(reply('Good morning, my dear friend!'));
    await settle();
    expect(voice.encodings).toEqual(['mp3']);
    expect(clips(events).map(String)).toEqual(['an mp3 file']);
  });

  it('sends the first sentence before it has made the last', async () => {
    voice.take = async text => { if (text.includes('second')) await new Promise(() => undefined); };
    const { events, session } = socketOn(service(voice));
    session.beginTurn().answer(reply(FOUR));
    await settle();
    expect(clips(events)).toHaveLength(1);
    expect(voice.asked).toHaveLength(2);
    // So the browser knows that more is to come.
    expect(events.at(-1)).toEqual({ type: 'text', data: 'audio-init' });
  });

  it('is never more than two sentences ahead of what she is saying', async () => {
    const { events, session } = socketOn(service(voice));
    session.beginTurn().answer(reply(FOUR));
    await settle();
    expect(voice.asked).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(490);
    expect(voice.asked).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(20);
    expect(voice.asked).toHaveLength(4);
    expect(clips(events)).toHaveLength(4);
  });

  // Half a second of sound, on a line that needs four seconds for it.
  it('speaks for as long as a sentence is on its way, makes the next one meanwhile, and sends it after it', async () => {
    const arrivals: (() => void)[] = [];
    const events: CompanionUiSpeechEvent[] = [];
    voice.take = async () => { await new Promise(resolve => { setTimeout(resolve, 300); }); };
    const session = service(voice).open({
      companionId: COMPANION,
      send: async event => {
        events.push(event);
        if (event.data === AUDIO_END_SIGNAL) await new Promise<void>(arrived => { arrivals.push(arrived); });
      },
      refresh: async () => undefined,
    });
    session.setWanted(true);
    const turn = session.beginTurn();
    turn.answer(reply(FOUR));
    await vi.advanceTimersByTimeAsync(300);
    // The browser may play it at any moment.
    expect([turn.heard, session.speaking, session.audible]).toEqual([true, true, true]);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(voice.asked).toHaveLength(2);
    expect(events.filter(event => event.data === AUDIO_END_SIGNAL)).toHaveLength(1);
    expect(events.at(-1)).toEqual(OPEN);
    expect(session.speaking).toBe(true);

    arrivals[0]!();
    await settle();
    // It was ready, so she goes on without a pause.
    expect(clips(events)).toHaveLength(2);
    expect(session.audible).toBe(true);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(voice.asked).toHaveLength(3);
    expect(events.filter(event => event.data === AUDIO_END_SIGNAL)).toHaveLength(2);

    // Nobody waits for the rest any more, also not for what is still on its way.
    session.stop();
    session.beginTurn().answer(reply('An answer to the latest question.'));
    await vi.advanceTimersByTimeAsync(4_000);
    expect(voice.asked.slice(3)).toEqual(['An answer to the latest question.']);
    arrivals[1]!();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(voice.asked).toHaveLength(4);
  });

  it('is silent for as long as nothing follows the sentence that has arrived', async () => {
    const { session } = socketOn(service(voice));
    const turn = session.beginTurn();
    turn.write('This is the first sentence. ');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(session.speaking).toBe(false);
  });

  it('says that the rest failed only when the browser has the sentence before it', async () => {
    voice.take = async text => { if (text.includes('second')) throw new Error('Speech server answered HTTP 400'); };
    const events: CompanionUiSpeechEvent[] = [];
    let arrives!: () => void;
    const session = service(voice).open({
      companionId: COMPANION,
      send: async event => {
        events.push(event);
        if (event.data === AUDIO_END_SIGNAL) await new Promise<void>(resolve => { arrives = resolve; });
      },
      refresh: async () => undefined,
    });
    session.setWanted(true);
    session.beginTurn().answer(reply(FOUR));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(events).not.toContainEqual(NOTICE);
    arrives();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(events).not.toContainEqual(NOTICE);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(events.at(-1)).toEqual(NOTICE);
  });

  it('reads the next answer after one that was stopped while the browser never confirmed it', async () => {
    const session = service(voice).open({
      companionId: COMPANION,
      send: async event => { if (event.data === AUDIO_END_SIGNAL) await new Promise(() => undefined); },
      refresh: async () => undefined,
    });
    session.setWanted(true);
    session.queueTurn(() => undefined).answer(reply('Good morning, my dear friend!'));
    session.queueTurn(() => undefined).answer(reply('An answer to the latest question.'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(voice.asked).toEqual(['Good morning, my dear friend!']);
    expect(session.interrupt()).toBe(true);
    await settle();
    expect(voice.asked).toEqual(['Good morning, my dear friend!', 'An answer to the latest question.']);
  });

  it.each([
    ['a page that never asked', false, reply('Good morning, my dear friend!')],
    ['a reply she chose not to give', true, reply('Good morning, my dear friend!', { noReply: { reason: 'x' } })],
    ['an empty reply', true, reply('')],
    ['a reply with nothing to say aloud', true, reply('```\ncode\n```\n😊')],
    ['something that is no reply', true, { interrupted: true }],
  ])('says nothing for %s', async (_, wanted, result) => {
    const { events, session } = socketOn(service(voice));
    session.setWanted(wanted);
    session.beginTurn().answer(result);
    await settle();
    expect(voice.asked).toEqual([]);
    expect(events).toEqual([]);
  });

  it.each<[string, (session: ReturnType<typeof socketOn>['session']) => void, unknown[]]>([
    ['an interruption', session => { session.stop(); }, [PAUSE]],
    ['the next turn', session => { session.beginTurn(); }, [PAUSE]],
    ['a page that no longer wants to hear her', session => { session.setWanted(false); }, [PAUSE]],
    ['the end of the socket', session => { session.close(); }, []],
  ])('is stopped at once by %s, which cancels the running request', async (_, stop, last) => {
    voice.take = async text => { if (text.includes('second')) await new Promise(() => undefined); };
    const { events, session } = socketOn(service(voice));
    session.beginTurn().answer(reply(FOUR));
    await settle();
    const before = events.length;
    stop(session);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(voice.cancelled).toEqual(['This is the second sentence.']);
    expect(events.slice(before)).toEqual(last);
    session.stop();
    expect(events.slice(before)).toEqual(last);
  });

  it('sends no chunk of a sentence that was cut off', async () => {
    const sent: CompanionUiSpeechEvent[] = [];
    let release!: () => void;
    const session = service(voice).open({
      companionId: COMPANION,
      send: async event => {
        sent.push(event);
        if (event.type === 'audio') await new Promise<void>(resolve => { release = resolve; });
      },
      refresh: async () => undefined,
    });
    voice.clip = () => Buffer.alloc(100_000);
    session.setWanted(true);
    session.beginTurn().answer(reply('Good morning, my dear friend!'));
    await settle();
    session.stop();
    release();
    await settle();
    expect(sent.map(event => event.type)).toEqual(['text', 'audio', 'action']);
  });

  it('tells the browser that she is about to speak before the first sentence is made', async () => {
    voice.take = async () => { await new Promise(() => undefined); };
    const { events, session } = socketOn(service(voice));
    session.beginTurn().answer(reply(FOUR));
    await settle();
    expect(voice.asked).toHaveLength(1);
    expect(events).toEqual([OPEN]);
    session.stop();
    expect(events).toEqual([OPEN, PAUSE]);
  });

  it('does not say the reply of a turn that was stopped or overtaken', async () => {
    const { session } = socketOn(service(voice));
    const stopped = session.beginTurn().answer;
    session.stop();
    stopped(reply('An answer nobody waits for any more.'));
    const older = session.beginTurn().answer;
    const newer = session.beginTurn().answer;
    older(reply('An answer to the question before.'));
    newer(reply('An answer to the latest question.'));
    await settle();
    expect(voice.asked).toEqual(['An answer to the latest question.']);
  });

  it('says a reply that comes after the page asked for it in the middle of the turn', async () => {
    const { session } = socketOn(service(voice));
    const { answer } = session.beginTurn();
    session.setWanted(false);
    session.setWanted(true);
    answer(reply('Good morning, my dear friend!'));
    await settle();
    expect(voice.asked).toHaveLength(1);
  });

  it('says once that a reply cannot be heard, and leaves it there', async () => {
    voice.take = async () => { throw new Error('Speech server answered HTTP 400'); };
    const { events, session } = socketOn(service(voice));
    session.beginTurn().answer(reply(FOUR));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(voice.asked).toHaveLength(1);
    expect(events).toEqual([OPEN, NOTICE]);
  });

  it('lets her finish what the browser already has before it says that the rest failed', async () => {
    voice.take = async text => { if (text.includes('third')) throw new Error('Speech server answered HTTP 400'); };
    const { events, session } = socketOn(service(voice));
    session.beginTurn().answer(reply(FOUR));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(events).not.toContainEqual(NOTICE);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(events.filter(event => event.type === 'error-event')).toEqual([NOTICE]);
    expect(clips(events)).toHaveLength(2);
  });

  it('gives up on a provider that does not answer, after one more try', async () => {
    voice.take = async () => { await new Promise(() => undefined); };
    const { events, session } = socketOn(service(voice));
    session.beginTurn().answer(reply(FOUR));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(voice.asked).toHaveLength(2);
    expect(voice.cancelled).toHaveLength(2);
    expect(events).toEqual([OPEN, NOTICE]);
  });

  it('checks the authority of the socket before she begins, before every request and before every sentence, and says nothing without it', async () => {
    let allowed = 3;
    const { events, session } = socketOn(service(voice), {
      refresh: async () => { if (allowed-- <= 0) { session.close(); throw new Error('session revoked'); } },
    });
    session.beginTurn().answer(reply(FOUR));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(clips(events)).toHaveLength(1);
    expect(events).not.toContainEqual(NOTICE);
  });

  it('asks the provider for nothing more once access has ended between two sentences', async () => {
    let allowed = true;
    const { events, session } = socketOn(service(voice), {
      refresh: async () => { if (!allowed) { session.close(); throw new Error('session revoked'); } },
    });
    const turn = session.beginTurn();
    turn.write('This is the first sentence. ');
    await settle();
    expect(clips(events)).toHaveLength(1);
    allowed = false;
    turn.write('This is the second sentence. ');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(voice.asked).toEqual(['This is the first sentence.']);
  });

  it('asks for nothing where access ended while it waited for a place at the provider', async () => {
    const speech = service(voice);
    const free: (() => void)[] = [];
    voice.take = async () => { await new Promise<void>(resolve => { free.push(resolve); }); };
    for (let other = 0; other < 4; other += 1) socketOn(speech).session.beginTurn().answer(reply('Somebody else hears this one.'));
    await settle();
    let allowed = true;
    const { session } = socketOn(speech, {
      refresh: async () => { if (!allowed) { session.close(); throw new Error('session revoked'); } },
    });
    session.beginTurn().answer(reply('Good morning, my dear friend!'));
    await settle();
    allowed = false;
    free[0]!();
    await settle();
    expect(voice.asked).toHaveLength(4);
  });

  it('reads a long reply up to the last whole sentence that fits', async () => {
    voice.clip = () => Buffer.alloc(2);
    const { events, session } = socketOn(service(voice));
    session.beginTurn().answer(reply('She counts one more sheep now. '.repeat(200)));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(new Set(voice.asked)).toEqual(new Set(['She counts one more sheep now.']));
    expect(voice.asked).toHaveLength(Math.floor(3_000 / 'She counts one more sheep now.'.length));
    expect(events).not.toContainEqual(NOTICE);
  });

  it('cuts text without an end of sentence where a clip gets too long', async () => {
    const { session } = socketOn(service(voice));
    session.beginTurn().answer(reply('and then '.repeat(100)));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(voice.asked.length).toBeGreaterThan(2);
    for (const text of voice.asked) expect(text.length).toBeLessThan(260);
  });

  it('leaves out marks that stand alone, for which a provider makes no sound', async () => {
    voice.clip = text => (/\w/u.test(text) ? Buffer.alloc(RATE) : Buffer.alloc(0));
    const { events, session } = socketOn(service(voice));
    session.beginTurn().answer(reply('I was not sure what to say to that.\n\n...'));
    await settle();
    expect(voice.asked).toEqual(['I was not sure what to say to that.']);
    expect(clips(events)).toHaveLength(1);
    expect(events).not.toContainEqual(NOTICE);
  });

  it('refuses a clip that a browser would refuse, and stays below its limits', async () => {
    const { events, session } = socketOn(service(voice));
    voice.clip = () => Buffer.alloc(4 * 1024 * 1024 - 44);
    session.beginTurn().answer(reply('This is the longest clip there can be.'));
    await settle();
    const chunks = events.filter(event => event.type === 'audio');
    expect(clips(events)[0]!.byteLength).toBeLessThan(VOICE_PLAYBACK_LIMITS.maxUtteranceBytes);
    expect(chunks.length).toBeLessThan(VOICE_PLAYBACK_LIMITS.maxChunksPerUtterance);
    for (const chunk of chunks) {
      expect(JSON.stringify({ schemaVersion: 1, type: 'event', event: chunk }).length)
        .toBeLessThan(WEBSOCKET_OUTPUT_LIMITS.maxFrameBytes);
    }
    events.length = 0;
    voice.clip = () => Buffer.alloc(4 * 1024 * 1024);
    session.beginTurn().answer(reply('This one is too long by a few bytes.'));
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toEqual([PAUSE, OPEN, NOTICE]);
  });

  it('makes one clip at a time for a socket and four for all of them', async () => {
    const speech = service(voice);
    const waiting: Array<() => void> = [];
    voice.take = async () => { await new Promise<void>(resolve => { waiting.push(resolve); }); };
    const sockets = Array.from({ length: 6 }, () => socketOn(speech));
    for (const { session } of sockets) session.beginTurn().answer(reply(FOUR));
    await settle();
    expect(voice.running).toBe(4);
    // Whoever hangs up while waiting takes no place.
    sockets[4]!.session.close();
    waiting.shift()!();
    await settle();
    expect(voice.mostRunning).toBe(4);
    expect(voice.asked.filter(text => text.includes('first'))).toHaveLength(5);
    for (const { session } of sockets) session.close();
    await settle();
    expect(voice.running).toBe(0);
  });

  it('keeps two sockets of one person apart', async () => {
    const speech = service(voice);
    const first = socketOn(speech);
    const second = socketOn(speech);
    second.session.setWanted(false);
    first.session.beginTurn().answer(reply('Only the first page hears this one.'));
    second.session.beginTurn().answer(reply('Nobody asked for this one at all.'));
    await settle();
    second.session.stop();
    expect(clips(first.events)).toHaveLength(1);
    expect(second.events).toEqual([]);
  });

  it('has no voice for a companion that may not use the provider', () => {
    const speech = new GatewayCompanionUiSpeech({
      createConnector: companionId => {
        if (companionId !== COMPANION) throw new Error('not eligible');
        return voice.connector();
      },
      sentences: { minSegmentLength: 24, maxBufferLength: 240 },
    });
    expect(speech.available(COMPANION)).toBe(true);
    expect(speech.available(createCompanionId('22222222-2222-4222-8222-222222222222'))).toBe(false);
  });
});

describe('What is said of a very long reply', () => {
  it('looks no further than what may be said', () => {
    const speech = service(new FakeVoice());
    const sheep = 'She counts one more sheep now.';
    const { sentences, cut } = speech.sentences(`${sheep} `.repeat(20_000));
    expect(cut).toBe(true);
    expect(new Set(sentences)).toEqual(new Set([sheep]));
    expect(sentences).toHaveLength(Math.floor(MOST / sheep.length));
  });

  /** The gateway is one process for every companion: while it works on one reply, all of them wait. */
  it.each(['.', '!', '!?', 'a.', 'a.a.', ',', ', ', 'a ', 'a'])('holds nobody up over a row of %j', piece => {
    const speech = service(new FakeVoice());
    const text = `Well ${piece.repeat(20_000 / piece.length)}`;
    const started = performance.now();
    const { sentences } = speech.sentences(text);
    expect(performance.now() - started).toBeLessThan(300);
    // Something is always tried, so that what cannot be said is not passed over in silence.
    expect(sentences.length).toBeGreaterThan(0);
  });
});
