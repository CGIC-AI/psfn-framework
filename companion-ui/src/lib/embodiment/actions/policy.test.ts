// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { checkAddress, ContactLog, type Touch } from './policy.js';

describe('the address of a controller', () => {
  const LIST = ['wss://peer.example/engine', 'nonsense'];
  const HERE = 'https://stage.example';
  const DEV = 'http://127.0.0.1:18441';

  it.each<[string, string, string]>([
    ['another path', 'wss://peer.example/other', 'unlisted'],
    ['another port', 'wss://peer.example:8443/engine', 'unlisted'],
    ['a name that only ends the same', 'wss://evil-peer.example/engine', 'unlisted'],
    ['no encryption', 'ws://peer.example/engine', 'insecure'],
    ['this computer from a page elsewhere', 'ws://127.0.0.1:18455/', 'insecure'],
    ['a token in the address', 'wss://peer.example/engine?token=1', 'invalid'],
    ['an empty question', 'wss://peer.example/engine?', 'invalid'],
    ['a name and a password', 'wss://a:b@peer.example/engine', 'invalid'],
    ['a page', 'https://peer.example/engine', 'invalid'],
    ['a script', 'javascript:alert(1)', 'invalid'],
    ['nothing', '', 'invalid'],
  ])('refuses %s', (_, address, why) => { expect(checkAddress(address, HERE, LIST)).toBe(why); });

  it('takes an address from the list, and this computer from this computer', () => {
    expect(checkAddress('WSS://Peer.example:443/engine', HERE, LIST)).toMatchObject({ href: 'wss://peer.example/engine' });
    for (const host of ['127.0.0.1', 'localhost', '[::1]']) expect(checkAddress(`ws://${host}:18455/`, DEV, [])).toBeInstanceOf(URL);
    for (const host of ['127.0.0.1.peer.example', 'localhost.example', '192.168.1.2', '0.0.0.0']) expect(checkAddress(`ws://${host}/`, DEV, LIST)).toBe('insecure');
    expect(checkAddress('wss://127.0.0.1/', DEV, LIST)).toBe('unlisted');
  });

  it.each(['null', '', 'file://', 'app://stage', 'http://stage.example', 'http://127.0.0.1.stage.example'])('connects nowhere from a page at "%s"', (page) => {
    expect(checkAddress('wss://peer.example/engine', page, LIST)).toBe('page');
  });
});

describe('touches', () => {
  /** What is told when each letter of the line is one step: a digit for how firm, a space for no touch. */
  function follow(line: string) {
    const log = new ContactLog();
    return [...line].flatMap((mark, tick) => log.advance(mark === ' ' ? [] : [{ source: 'user', region: 'head', intensity: Number(mark) / 10 }], () => tick)
      .map(({ phase, tick: at, intensity, ...rest }) => [phase, at, intensity, 'durationMs' in rest ? rest.durationMs : null]));
  }

  it('begins after two steps and ends after three without, and a gap of two changes nothing', () => {
    expect(follow('3 3 3   ')).toEqual([]);
    expect(follow('359  49   ')).toEqual([['begin', 1, 0.3, null], ['end', 9, 0.9, 117]]);
    expect(follow('22   22   ')).toEqual([['begin', 1, 0.2, null], ['end', 4, 0.2, 33], ['begin', 6, 0.2, null], ['end', 9, 0.2, 33]]);
  });

  it('makes one of several at the same place, keeps to 16, and ends each it has told of', () => {
    const log = new ContactLog();
    const many = (count: number): Touch[] => Array.from({ length: count }, (_, at) => ({ source: 'user', region: `r${at}`, intensity: 2 }));
    log.advance([...many(20), ...many(20), { source: 'a b', region: 'head', intensity: 1 }], () => 0);
    const begun = log.advance(many(20), () => 1);
    expect(begun).toHaveLength(16);
    expect(begun[0]).toMatchObject({ phase: 'begin', region: 'r0', intensity: 1 });
    const ended = [1, 2, 3, 4].flatMap(tick => log.advance([], () => tick));
    expect(ended.map(({ region }) => region)).toEqual(begun.map(({ region }) => region));
    expect(log.advance([], () => 9)).toEqual([]);
  });

  it('ends at once what it has told of when nothing can touch her any more', () => {
    const log = new ContactLog();
    const touch = (region: string): Touch => ({ source: 'user', region, intensity: 0.5 });
    log.advance([touch('head')], () => 1);
    log.advance([touch('head'), touch('hand')], () => 2);
    expect(log.flush(() => 3)).toEqual([{ phase: 'end', source: 'user', region: 'head', tick: 3, intensity: 0.5, durationMs: 33 }]);
    expect(log.flush(() => 4)).toEqual([]);
    expect(log.advance([touch('head')], () => 5)).toEqual([]);
  });

  it('forgets on request', () => {
    const log = new ContactLog();
    const touch: Touch[] = [{ source: 'user', region: 'head', intensity: Number.NaN }];
    log.advance(touch, () => 1);
    expect(log.advance(touch, () => 2)).toMatchObject([{ intensity: 0 }]);
    log.forget();
    expect([1, 2, 3, 4].flatMap(tick => log.advance([], () => tick))).toEqual([]);
  });
});
