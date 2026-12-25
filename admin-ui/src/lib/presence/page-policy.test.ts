import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { checkPagePolicy, loadDocumentAcrossPresence, mayCompileWasm } from './page-policy';

function memory() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
}
const at = (id: string) => ({ route: { id }, url: new URL(id, 'https://garden.example.test') });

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
    const go = (from: string, to: string | null, willUnload = false) => {
      const cancel = vi.fn();
      const load = vi.fn<(url: URL) => void>();
      loadDocumentAcrossPresence({ from: at(from), to: to === null ? null : at(to), willUnload, cancel }, load);
      expect(cancel).toHaveBeenCalledTimes(load.mock.calls.length);
      return load.mock.calls.map(([url]) => url.pathname);
    };
    expect(go('/chat', '/presence')).toEqual(['/presence']);
    expect(go('/presence', '/')).toEqual(['/']);
    expect(go('/', '/chat')).toEqual([]);
    expect(go('/presence', '/presence')).toEqual([]);
    expect(go('/presence', null)).toEqual([]);
    expect(go('/presence', '/', true), 'a document load already').toEqual([]);
  });

  it('is kept by the layout, for whatever way leads in or out', () => {
    const layout = readFileSync(new URL('../../routes/+layout.svelte', import.meta.url), 'utf8');
    expect(layout).toMatch(/^ {2}beforeNavigate\(\(navigation\) => \{ loadDocumentAcrossPresence\(navigation\); \}\);$/mu);
  });
});
