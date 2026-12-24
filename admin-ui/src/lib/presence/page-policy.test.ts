import { describe, expect, it } from 'vitest';
import { checkPagePolicy, crossesPresenceBoundary, mayCompileWasm } from './page-policy';

function memory() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
}
const at = (id: string) => ({ route: { id } });

describe('the page policy of Presence', () => {
  it('reloads once when the policy is missing, and then says so', () => {
    const storage = memory();
    expect([1, 2, 3].map(() => checkPagePolicy(false, storage))).toEqual(['reload', 'refused', 'refused']);
  });

  it('may reload again after it has worked', () => {
    const storage = memory();
    expect(checkPagePolicy(false, storage)).toBe('reload');
    expect(checkPagePolicy(true, storage)).toBe('ready');
    expect(checkPagePolicy(false, storage)).toBe('reload');
  });

  it('never reloads where it cannot remember that it did', () => {
    const blocked = () => { throw new Error('storage is blocked'); };
    const storage = { getItem: blocked, setItem: blocked, removeItem: blocked };
    expect(checkPagePolicy(false, storage)).toBe('refused');
    expect(checkPagePolicy(true, storage)).toBe('ready');
  });

  it('asks the browser with a module that is valid', () => {
    expect(mayCompileWasm()).toBe(true);
  });

  it('loads a document on the way in and on the way out, and nowhere else', () => {
    expect(crossesPresenceBoundary(at('/chat'), at('/presence'))).toBe(true);
    expect(crossesPresenceBoundary(at('/presence'), at('/'))).toBe(true);
    expect(crossesPresenceBoundary(at('/'), at('/chat'))).toBe(false);
    expect(crossesPresenceBoundary(at('/presence'), at('/presence'))).toBe(false);
    expect(crossesPresenceBoundary(at('/presence'), null)).toBe(false);
  });
});
