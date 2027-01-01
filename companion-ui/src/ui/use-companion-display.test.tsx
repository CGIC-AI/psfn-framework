import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FIRST_SCENE, type ScenePicks } from '../lib/embodiment/scene.js';
import { findPicture, forgetPicture, keepPicture, redraw } from '../lib/own-picture.js';
import { buildSpriteManifest } from '../lib/sprites/manifest.js';
import { useCompanionDisplay } from './use-companion-display.js';

// What the browser does with pictures is tested in a browser.
vi.mock('../lib/own-picture.js', () => ({
  redraw: vi.fn(async (file: Blob) => file), keepPicture: vi.fn(async () => undefined),
  findPicture: vi.fn(async () => null), forgetPicture: vi.fn(async () => undefined),
}));

describe('companion appearance ownership', () => {
  it('restores a chosen outfit only for its companion and account, and clears it at sign-out', () => {
    localStorage.clear();
    const open = () => renderHook(({ id, person }: { id: string; person: string | null }) =>
      useCompanionDisplay(id, true, person), { initialProps: { id: 'one', person: 'a' as string | null } });
    const first = open();
    act(() => first.result.current.rememberModel('coat'));
    first.unmount();
    const next = open();
    expect(next.result.current.modelId).toBe('coat');
    next.rerender({ id: 'two', person: 'a' });
    expect(next.result.current.modelId).toBeUndefined();
    next.rerender({ id: 'one', person: 'b' });
    expect(next.result.current.modelId).toBeUndefined();
    next.rerender({ id: 'one', person: null });
    next.unmount();
    expect(open().result.current.modelId).toBeUndefined();
  });

  it('keeps models and display choices with their companion across switches', () => {
    const { result, rerender } = renderHook(({ id }) => useCompanionDisplay(id), {
      initialProps: { id: 'companion-one' },
    });
    const file = new File(['model'], 'one.vrm');
    act(() => result.current.selectFile(file));
    expect(result.current.file).toBe(file);
    rerender({ id: 'companion-two' });
    expect(result.current.mode).toBe('none');
    expect(result.current.file).toBeNull();
    act(() => result.current.choose('sprite'));
    rerender({ id: 'companion-one' });
    expect(result.current.mode).toBe('model');
    expect(result.current.file).toBe(file);
  });

  it('clears all files on logout and never assigns an asset without a companion', () => {
    const initialProps: { id: string | null } = { id: 'companion-one' };
    const { result, rerender } = renderHook(({ id }: { id: string | null }) => useCompanionDisplay(id), {
      initialProps,
    });
    act(() => result.current.selectFile(new File(['model'], 'one.vrm')));
    act(() => result.current.clear());
    expect(result.current.file).toBeNull();
    rerender({ id: null });
    act(() => result.current.selectFile(new File(['model'], 'unowned.vrm')));
    expect(result.current.available).toBe(false);
    expect(result.current.file).toBeNull();
  });

  it('releases the selected file when the model is removed', () => {
    const { result } = renderHook(() => useCompanionDisplay('companion-one'));
    act(() => result.current.selectFile(new File(['model'], 'one.glb')));
    act(() => result.current.removeFile());
    expect(result.current.file).toBeNull();
    expect(result.current.mode).toBe('none');
  });

  it('shows her own avatar without a choice, and again when a local model is taken away', () => {
    const { result, rerender } = renderHook(({ own }) => useCompanionDisplay('companion-one', own), { initialProps: { own: false } });
    expect(result.current.mode).toBe('none');
    rerender({ own: true });
    expect(result.current.mode).toBe('model');
    act(() => result.current.selectFile(new File(['model'], 'other.vrm')));
    act(() => result.current.removeFile());
    expect(result.current.mode).toBe('model');
    expect(result.current.file).toBeNull();
    act(() => result.current.choose('none'));
    expect(result.current.mode).toBe('none');
  });

  it('retains each companion’s sprite pack until replacement, logout or unmount', () => {
    const first = { manifest: buildSpriteManifest(), dispose: vi.fn() };
    const second = { manifest: buildSpriteManifest(), dispose: vi.fn() };
    const replacement = { manifest: buildSpriteManifest(), dispose: vi.fn() };
    const { result, rerender, unmount } = renderHook(({ id }) => useCompanionDisplay(id), {
      initialProps: { id: 'one' },
    });
    act(() => result.current.selectSpritePack(first));
    act(() => result.current.selectFile(new File(['model'], 'one.glb')));
    act(() => result.current.choose('sprite'));
    expect(result.current.spritePack).toBe(first);
    rerender({ id: 'two' });
    expect(result.current.spritePack).toBeNull();
    act(() => result.current.selectSpritePack(second));
    rerender({ id: 'one' });
    expect(result.current.spritePack).toBe(first);
    act(() => result.current.selectSpritePack(replacement));
    expect(first.dispose).toHaveBeenCalledTimes(1);
    expect(second.dispose).not.toHaveBeenCalled();
    act(() => result.current.clear());
    expect(second.dispose).toHaveBeenCalledTimes(1);
    expect(replacement.dispose).toHaveBeenCalledTimes(1);
    act(() => result.current.selectSpritePack(first));
    unmount();
    expect(first.dispose).toHaveBeenCalledTimes(2);
  });

  it('disposes removed and unowned packs without affecting another companion', () => {
    const pack = { manifest: buildSpriteManifest(), dispose: vi.fn() };
    const initialProps: { id: string | null } = { id: 'one' };
    const { result, rerender } = renderHook(({ id }) => useCompanionDisplay(id), { initialProps });
    act(() => result.current.selectSpritePack(pack));
    act(() => result.current.removeSpritePack());
    expect(pack.dispose).toHaveBeenCalledTimes(1);
    expect(result.current.mode).toBe('sprite');
    expect(result.current.spritePack).toBeNull();
    rerender({ id: null });
    act(() => result.current.selectSpritePack(pack));
    expect(pack.dispose).toHaveBeenCalledTimes(2);
    expect(result.current.spritePack).toBeNull();
  });
});

describe('reading replies aloud', () => {
  beforeEach(() => { localStorage.clear(); });
  const device = (person: string | null | undefined) => renderHook(
    ({ who }: { who: string | null | undefined }) => useCompanionDisplay('companion-one', false, who),
    { initialProps: { who: person } },
  );

  it('is off until somebody wants it, and then remembered on this device', () => {
    const first = device('person-one');
    expect(first.result.current.readAloud).toBe(false);
    act(() => first.result.current.setReadAloud(true));
    expect(first.result.current.readAloud).toBe(true);
    first.unmount();
    const { result, rerender } = device(undefined);
    expect(result.current.readAloud).toBe(false);
    rerender({ who: 'person-one' });
    expect(result.current.readAloud).toBe(true);
    act(() => result.current.setReadAloud(false));
    expect(device('person-one').result.current.readAloud).toBe(false);
  });

  it('works until the page is closed in a browser that keeps nothing', () => {
    vi.stubGlobal('localStorage', new Proxy({}, { get: () => { throw new DOMException('denied', 'SecurityError'); } }));
    try {
      const { result } = device('person-one');
      expect(result.current.readAloud).toBe(false);
      act(() => result.current.setReadAloud(true));
      expect(result.current.readAloud).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('is nothing the next person inherits', () => {
    const { result, rerender } = device('person-one');
    act(() => { result.current.setReadAloud(true); result.current.setScene({ shot: 'full' }); });
    // Another login in the same browser, without this page having seen the first one end.
    expect(device('person-two').result.current).toMatchObject({ readAloud: false, scene: { shot: 'bust' } });
    rerender({ who: null });
    rerender({ who: 'person-one' });
    expect(result.current).toMatchObject({ readAloud: false, scene: { shot: 'bust' } });
    expect(localStorage).toHaveLength(0);
  });
});

describe('how somebody likes to see her', () => {
  beforeEach(() => { localStorage.clear(); });
  const device = (person: string | null | undefined, companion = 'companion-one') => renderHook(
    ({ who }: { who: string | null | undefined }) => useCompanionDisplay(companion, true, who),
    { initialProps: { who: person } },
  );

  it('is remembered on this device, for every companion', () => {
    const first = device('person-one');
    expect(first.result.current.scene).toEqual(FIRST_SCENE);
    act(() => { first.result.current.setScene({ shot: 'knees' }); first.result.current.setScene({ quality: 'high', light: 'night' }); });
    first.unmount();
    const { result, rerender } = device(undefined, 'companion-two');
    expect(result.current.scene).toEqual(FIRST_SCENE);
    rerender({ who: 'person-one' });
    expect(result.current.scene).toEqual({ ...FIRST_SCENE, shot: 'knees', quality: 'high', light: 'night' });
  });

  it('lasts until the page is closed while nobody is signed in', () => {
    const { result } = device(null);
    act(() => { result.current.setScene({ shot: 'full' }); });
    expect(result.current.scene.shot).toBe('full');
    expect(localStorage).toHaveLength(0);
  });

  it.each([
    '{', '7', '{"owner":"person-one","shot":"moon","quality":["high"],"followed":7}', '{"shot":"full"}',
    '{"owner":"person-one","followed":{"companion-one":null}}', '{"owner":"person-one","followed":{"companion-one":{"light":["one"]}}}',
  ])('starts afresh where %s was kept', (kept) => {
    localStorage.setItem('companion-ui.scene', kept);
    const { result } = device('person-one');
    expect(result.current.scene).toEqual(FIRST_SCENE);
    act(() => { result.current.follow({ backdrop: null, light: { id: 'one', word: 'night' } }); });
    expect(result.current.scene).toEqual({ ...FIRST_SCENE, light: 'night' });
  });

  describe('when she chooses the room or the light herself', () => {
    const evening: ScenePicks = { backdrop: null, light: { id: 'one', word: 'evening' } };

    it('follows her until the person picks something else, also when the gateway repeats her choice later', () => {
      const first = device('person-one');
      act(() => { first.result.current.follow(evening); });
      expect(first.result.current.scene).toEqual({ ...FIRST_SCENE, light: 'evening' });
      act(() => { first.result.current.setScene({ light: 'day' }); });
      act(() => { first.result.current.follow(evening); });
      expect(first.result.current.scene.light).toBe('day');
      first.unmount();
      const { result } = device('person-one');
      act(() => { result.current.follow(evening); });
      expect(result.current.scene.light).toBe('day');
      act(() => { result.current.follow({ ...evening, backdrop: { id: 'two', word: 'studio' } }); });
      expect(result.current.scene).toEqual({ ...FIRST_SCENE, backdrop: 'studio' });
    });

    it('leaves the room that the person has picked instead, however much she and others pick after that', () => {
      const studio = { id: 'studio', word: 'studio' } as const;
      const { result, rerender } = renderHook(({ companion }) => useCompanionDisplay(companion, true, 'person-one'), {
        initialProps: { companion: 'companion-one' },
      });
      const picks = (next: ScenePicks) => { act(() => { result.current.follow(next); }); };
      picks({ backdrop: studio, light: null });
      expect(result.current.scene.backdrop).toBe('studio');
      act(() => { result.current.setScene({ backdrop: 'apartment' }); });
      for (let round = 0; round < 20; round += 1) {
        rerender({ companion: 'companion-two' });
        picks({ backdrop: null, light: { id: `two ${round}`, word: 'night' } });
        expect(result.current.scene).toMatchObject({ backdrop: 'apartment', light: 'night' });
        rerender({ companion: 'companion-one' });
        // The gateway brings her old room with every new connection.
        picks({ backdrop: studio, light: { id: `one ${round}`, word: 'evening' } });
        expect(result.current.scene).toMatchObject({ backdrop: 'apartment', light: 'evening' });
      }
    });

    it('changes nothing while she has picked nothing', () => {
      const { result } = device('person-one');
      const before = result.current.scene;
      act(() => { result.current.follow({ backdrop: null, light: null }); });
      expect(result.current.scene).toBe(before);
    });
  });
});

describe('a picture of one’s own behind her', () => {
  const beach = new File(['a beach'], 'beach.jpg');
  beforeEach(() => {
    localStorage.clear();
    for (const mock of [redraw, keepPicture, findPicture, forgetPicture]) vi.mocked(mock).mockClear();
  });
  const device = (person: string | null | undefined) => renderHook(
    ({ who }: { who: string | null | undefined }) => useCompanionDisplay('companion-one', true, who),
    { initialProps: { who: person } },
  );

  it('is kept on this device for this person, and put behind her at once', async () => {
    const { result } = device('person-one');
    await waitFor(() => { expect(result.current.picture).toBeNull(); });
    await act(async () => { await result.current.choosePicture(beach); });
    expect(result.current).toMatchObject({ picture: beach, scene: { backdrop: 'picture' } });
    expect(keepPicture).toHaveBeenCalledExactlyOnceWith('person-one', beach);
  });

  it('comes back with them, and gives way to the apartment when the browser has lost it', async () => {
    const first = device('person-one');
    act(() => { first.result.current.setScene({ backdrop: 'picture' }); });
    first.unmount();
    vi.mocked(findPicture).mockResolvedValueOnce(beach);
    const second = device('person-one');
    expect(second.result.current).toMatchObject({ picture: undefined, scene: { backdrop: 'picture' } });
    await waitFor(() => { expect(second.result.current.picture).toBe(beach); });
    second.unmount();
    vi.mocked(findPicture).mockRejectedValueOnce(new Error('no storage'));
    const third = device('person-one');
    await waitFor(() => { expect(third.result.current).toMatchObject({ picture: null, scene: { backdrop: 'apartment' } }); });
  });

  it('is forgotten when they sign out, and nothing changes for a file that is no picture', async () => {
    const { result, rerender } = device('person-one');
    await act(async () => { await result.current.choosePicture(beach); });
    expect(forgetPicture).not.toHaveBeenCalled();
    rerender({ who: null });
    expect(forgetPicture).toHaveBeenCalledOnce();
    await waitFor(() => { expect(result.current).toMatchObject({ picture: null, scene: { backdrop: 'apartment' } }); });
    vi.mocked(redraw).mockRejectedValueOnce(new Error('no picture'));
    await act(async () => { await expect(result.current.choosePicture(new File(['?'], 'notes.txt'))).rejects.toThrow('no picture'); });
    expect(result.current.scene.backdrop).toBe('apartment');
  });
});
