import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EmbodimentActionPayload } from '../../../src/shared/contracts/embodiment-action.js';
import { AvatarSource, showAvatar } from '../lib/embodiment/avatar-source.js';
import type { EmbodimentStage, StageOptions } from '../lib/embodiment/index.js';
import { AvatarModelError } from '../lib/embodiment/model-file.js';
import { FIRST_SCENE } from '../lib/embodiment/scene.js';
import { CompanionStage } from './companion-stage.js';

const engine = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('../lib/embodiment/index.js', () => ({ createEmbodimentStage: engine.create }));
vi.mock('../lib/embodiment/avatar-source.js', async original => ({ ...await original<object>(), showAvatar: vi.fn() }));
const show = vi.mocked(showAvatar);

const stageHandle = () => ({
  deviceClass: 'phone' as const, load: vi.fn(async () => undefined), addMotions: vi.fn(async () => undefined),
  setTurn: vi.fn(), act: vi.fn(() => true), react: vi.fn(() => true), setSpeech: vi.fn(), setShot: vi.fn(),
  toggleLiveRoom: vi.fn(), closeLiveRoom: vi.fn(), centerLiveRoom: vi.fn(), toggleRoomTracking: vi.fn(), turnInRoom: vi.fn(),
  resetView: vi.fn(), togglePassthrough: vi.fn(), prepareQuickLook: vi.fn(),
  setBackdrop: vi.fn(async () => undefined), setLight: vi.fn(), setLook: vi.fn(),
  setPaused: vi.fn(), setStill: vi.fn(), dispose: vi.fn(),
}) satisfies EmbodimentStage;
/** The stage that the component builds next, and what it tells the component. */
function nextStage(stage = stageHandle()) {
  let options: StageOptions = {};
  engine.create.mockImplementationOnce((_canvas: HTMLCanvasElement, given: StageOptions) => { options = given; return stage; });
  return { stage, tell: () => options };
}
const own = () => ({ source: new AvatarSource('nova', vi.fn()), manifest: { name: 'Nova', models: [], motions: [] } });
const movement: EmbodimentActionPayload = {
  id: 'one', provenance: 'automatic', expression: 'joy', intensity: 1, holdMs: 1000, timestamp: '2026-01-01T00:00:00.000Z',
};
const props = {
  avatar: new File(['a model'], 'nova.vrm'), label: 'Nova', active: true, animated: true, scene: FIRST_SCENE, picture: null, turn: 'idle',
  movements: [], touch: null, voice: null, onScene: vi.fn(), onPicture: vi.fn(async () => undefined), onShown: vi.fn(), onFramed: vi.fn(), onTouch: vi.fn(() => true), onOtherAppearance: vi.fn(),
} as const;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  engine.create.mockReset();
  props.onShown.mockReset();
  props.onScene.mockReset();
  props.onPicture.mockReset();
  show.mockReset();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('her body on the page', () => {
  it('hands on what the conversation knows, and offers five shots of her', async () => {
    const { stage } = nextStage();
    const view = render(<CompanionStage {...props} />);
    expect(view.getByRole('status').textContent).toContain('Nova is on the way');
    const shots = await view.findByRole('group', { name: 'How much of the companion to show' });
    expect(within(shots).getAllByRole('button').map(button => [button.getAttribute('aria-label'), button.getAttribute('aria-pressed')])).toEqual([
      ['Shoulders and up', 'false'], ['Bust', 'true'], ['Half body', 'false'], ['Three-quarter body', 'false'], ['Full body', 'false'],
    ]);
    expect(stage.load).toHaveBeenCalledWith({ data: props.avatar }, expect.any(AbortSignal));
    expect(view.queryByRole('status')).toBeNull();
    // The picture may stand a moment before its effects have run.
    await waitFor(() => { expect(stage.setShot).toHaveBeenLastCalledWith('bust', { top: 0, bottom: 0 }); });
    fireEvent.click(view.getByRole('button', { name: 'Full body' }));
    expect(props.onScene).toHaveBeenCalledExactlyOnceWith({ shot: 'full' });
    view.rerender(<CompanionStage {...props} scene={{ ...FIRST_SCENE, shot: 'full' }} />);
    expect(stage.setShot).toHaveBeenLastCalledWith('full', { top: 0, bottom: 0 });
    expect(stage.resetView).not.toHaveBeenCalled();
    // The shot she is in already brings a turned camera back.
    fireEvent.click(view.getByRole('button', { name: 'Full body' }));
    expect(stage.resetView).toHaveBeenCalledOnce();
    expect(props.onScene).toHaveBeenCalledOnce();
    expect(props.onShown).toHaveBeenCalledExactlyOnceWith(true);

    const voice = {} as AnalyserNode;
    view.rerender(<CompanionStage {...props} turn="talking" voice={voice} movements={[{ action: movement, arrived: Date.now() }]} touch={{ kind: 'hug' }}
      active={false} animated={false} />);
    expect(stage.setTurn).toHaveBeenLastCalledWith('talking');
    expect(stage.setSpeech).toHaveBeenLastCalledWith(voice);
    expect(stage.act).toHaveBeenLastCalledWith(movement);
    expect(stage.react).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ expression: 'love', gaze: 'partner' }));
    expect(props.onShown).toHaveBeenLastCalledWith(false);
    expect(stage.setPaused).toHaveBeenLastCalledWith(true);
    expect(stage.setStill).toHaveBeenLastCalledWith(true);
    expect(engine.create).toHaveBeenCalledOnce();
    view.unmount();
    expect(stage.dispose).toHaveBeenCalledOnce();
  });

  it('keeps conversation and touch active alongside the live camera and turn controls', async () => {
    const { stage, tell } = nextStage();
    const onRoomActive = vi.fn();
    const view = render(<CompanionStage {...props} onRoomActive={onRoomActive} />);
    fireEvent.click(await view.findByRole('button', { name: 'Room and light' }));
    const click = (name: string) => fireEvent.click(view.getByRole('button', { name }));
    expect(view.queryByRole('button', { name: 'Overlay' })).toBeNull();
    act(() => { tell().onLiveRoom?.({ phase: 'ready' }); });
    click('Overlay');
    expect(stage.toggleLiveRoom).toHaveBeenCalledOnce();
    act(() => { tell().onLiveRoom?.({ phase: 'opening' }); });
    expect(onRoomActive).toHaveBeenLastCalledWith(true);
    act(() => { tell().onLiveRoom?.({ phase: 'ready', problem: 'Camera denied' }); });
    expect(view.getByRole('alert').textContent).toBe('Camera denied');
    expect(onRoomActive).toHaveBeenLastCalledWith(false);
    click('Overlay');
    act(() => { tell().onLiveRoom?.({ phase: 'opening' }); tell().onLiveRoom?.({ phase: 'active', tracking: 'off' }); });
    expect(view.queryByRole('dialog')).toBeNull();
    fireEvent.click(view.getByLabelText('AR settings'));
    click('Follow phone');
    click('Center');
    click('Turn left');
    click('Turn right');
    click('Face me');
    expect(stage.toggleRoomTracking).toHaveBeenCalledOnce();
    expect(stage.centerLiveRoom).toHaveBeenCalledOnce();
    expect(stage.turnInRoom.mock.calls).toEqual([[-1], [1], [0]]);
    view.rerender(<CompanionStage {...props} onRoomActive={onRoomActive} turn="talking" touch={{ kind: 'headpat' }}
      movements={[{ action: movement, arrived: Date.now() }]} />);
    expect(stage.react).toHaveBeenCalledOnce();
    expect(stage.setTurn).toHaveBeenLastCalledWith('talking');
    expect(stage.act).toHaveBeenLastCalledWith(movement);
    click('Exit overlay');
    act(() => { tell().onLiveRoom?.({ phase: 'ready' }); });
    expect(onRoomActive).toHaveBeenLastCalledWith(false);
    expect(stage.toggleLiveRoom).toHaveBeenCalledTimes(3);
    expect(view.getByRole('button', { name: 'Room and light' })).toBeTruthy();
  });

  it('lets a person replace the backdrop without leaving a camera-free scene', async () => {
    const { stage, tell } = nextStage();
    const view = render(<CompanionStage {...props} />);
    fireEvent.click(await view.findByRole('button', { name: 'Room and light' }));
    act(() => { tell().onLiveRoom?.({ phase: 'ready', cameraAvailable: false }); });
    expect(view.queryByRole('button', { name: 'Selfie' })).toBeNull();
    fireEvent.click(view.getByRole('button', { name: 'Scene' }));
    expect(stage.toggleLiveRoom).toHaveBeenCalledExactlyOnceWith('scene');
    act(() => { tell().onLiveRoom?.({ phase: 'active', mode: 'scene', cameraAvailable: false }); });
    fireEvent.click(view.getByLabelText('AR settings'));
    const input = view.getByLabelText('Picture for the background');
    const asked = vi.spyOn(input, 'click');
    fireEvent.click(view.getByRole('button', { name: 'Choose scene picture' }));
    expect(asked).toHaveBeenCalledOnce();
    const picture = new File(['the hills'], 'hills.png');
    fireEvent.change(input, { target: { files: [picture] } });
    expect(props.onPicture).toHaveBeenCalledExactlyOnceWith(picture);
    expect(stage.toggleLiveRoom).toHaveBeenCalledOnce();
  });

  it('prepares a still pose before offering a native AR link with just an image inside', async () => {
    const { stage, tell } = nextStage();
    const view = render(<CompanionStage {...props} />);
    fireEvent.click(await view.findByRole('button', { name: 'Room and light' }));
    expect(view.queryByRole('button', { name: 'Prepare AR pose' })).toBeNull();
    const choose = vi.fn();
    const choices = [{ id: '', label: 'Natural' }, { id: 'motion:wave', label: 'Wave' }];
    act(() => {
      tell().onQuickLook?.({ preparing: false });
      tell().onPhotoPoses?.({ choices, selected: '', choose });
    });
    fireEvent.click(view.getByText('Floor placement'));
    fireEvent.change(view.getByLabelText('Photo pose'), { target: { value: 'motion:wave' } });
    expect(choose).toHaveBeenCalledWith('motion:wave');
    act(() => { tell().onPhotoPoses?.({ choices, selected: 'motion:wave', moment: 0.5, choose }); });
    fireEvent.change(view.getByLabelText('Moment'), { target: { value: '73' } });
    expect(choose).toHaveBeenLastCalledWith('motion:wave', 0.73);
    fireEvent.click(view.getByRole('button', { name: 'Prepare AR pose' }));
    expect(stage.prepareQuickLook).toHaveBeenCalledOnce();
    act(() => { tell().onQuickLook?.({ preparing: true }); });
    expect(view.getByRole('button', { name: 'Preparing…' }).hasAttribute('disabled')).toBe(true);
    act(() => { tell().onQuickLook?.({ preparing: false, href: 'blob:pose#allowsContentScaling=0' }); });
    const link = view.getByRole('link', { name: 'Place on floor' });
    expect(link.getAttribute('rel')).toBe('ar');
    expect(link.getAttribute('href')).toBe('blob:pose#allowsContentScaling=0');
    expect(link.childNodes).toHaveLength(1);
    expect(link.firstChild?.nodeName).toBe('IMG');
    fireEvent.click(view.getByRole('button', { name: 'Refresh pose' }));
    expect(stage.prepareQuickLook).toHaveBeenCalledTimes(2);
    act(() => { tell().onQuickLook?.({ preparing: false, problem: 'Try again.' }); });
    expect(view.getByRole('alert').textContent).toBe('Try again.');
    expect(view.queryByRole('link')).toBeNull();
    fireEvent.click(view.getByRole('button', { name: 'Room and light' }));
    expect(choose).toHaveBeenLastCalledWith('');
  });

  it('offers passthrough after the headset check and restores the room controls on exit or denial', async () => {
    const { stage, tell } = nextStage();
    const view = render(<CompanionStage {...props} />);
    fireEvent.click(await view.findByRole('button', { name: 'Room and light' }));
    expect(view.queryByRole('button', { name: 'XR passthrough' })).toBeNull();
    act(() => { tell().onPassthrough?.({ phase: 'ready' }); });
    fireEvent.click(view.getByRole('button', { name: 'XR passthrough' }));
    expect(stage.togglePassthrough).toHaveBeenCalledOnce();
    act(() => { tell().onPassthrough?.({ phase: 'starting' }); });
    expect(view.getByRole('button', { name: 'Starting XR…' }).hasAttribute('disabled')).toBe(true);
    act(() => { tell().onPassthrough?.({ phase: 'active', visible: true }); });
    expect(props.onShown).toHaveBeenLastCalledWith(true);
    act(() => { tell().onPassthrough?.({ phase: 'active', visible: false }); });
    expect(props.onShown).toHaveBeenLastCalledWith(false);
    fireEvent.click(view.getByRole('button', { name: 'Exit XR' }));
    expect(stage.togglePassthrough).toHaveBeenCalledTimes(2);
    act(() => { tell().onPassthrough?.({ phase: 'ready', problem: 'Try again.' }); });
    expect(view.getByRole('alert').textContent).toBe('Try again.');
    expect(view.getByRole('button', { name: 'Apartment', pressed: true })).toBeTruthy();
    expect(props.onScene).not.toHaveBeenCalled();
  });

  it('puts her into the room and the light that were chosen, and offers the others', async () => {
    const { stage } = nextStage();
    const view = render(<CompanionStage {...props} />);
    fireEvent.click(await view.findByRole('button', { name: 'Room and light' }));
    expect(stage.setBackdrop).toHaveBeenCalledExactlyOnceWith('apartment', undefined);
    const panel = within(view.getByRole('dialog', { name: 'Room and light' }));
    expect(panel.getAllByRole('button', { pressed: true }).map(button => button.textContent)).toEqual(['Apartment', 'Day', 'Anime']);
    for (const name of ['Studio', 'Evening', 'Natural']) fireEvent.click(panel.getByRole('button', { name }));
    expect(props.onScene.mock.calls).toEqual([[{ backdrop: 'studio' }], [{ light: 'evening' }], [{ look: 'natural' }]]);
    view.rerender(<CompanionStage {...props} scene={{ ...FIRST_SCENE, backdrop: 'studio', light: 'evening', look: 'natural' }} />);
    expect([stage.setBackdrop.mock.lastCall, stage.setLight.mock.lastCall, stage.setLook.mock.lastCall]).toEqual([['studio', undefined], ['evening'], ['natural']]);
    fireEvent.keyDown(panel.getByRole('button', { name: 'Day' }), { key: 'Escape' });
    expect(view.queryByRole('dialog')).toBeNull();
  });

  it('puts the person’s own picture behind her, once it is known whether there is one', async () => {
    const { stage } = nextStage();
    const scene = { ...FIRST_SCENE, backdrop: 'picture' } as const;
    const view = render(<CompanionStage {...props} scene={scene} picture={undefined} />);
    await view.findByRole('button', { name: 'Room and light' });
    expect(stage.setBackdrop).not.toHaveBeenCalled();
    const picture = new Blob(['a beach']);
    view.rerender(<CompanionStage {...props} scene={scene} picture={picture} />);
    expect(stage.setBackdrop).toHaveBeenCalledExactlyOnceWith('picture', picture);
  });

  it('asks for a file when somebody wants their own picture, and says when it is none', async () => {
    nextStage();
    const view = render(<CompanionStage {...props} />);
    fireEvent.click(await view.findByRole('button', { name: 'Room and light' }));
    const input = view.getByLabelText('Picture for the background');
    const asked = vi.spyOn(input, 'click');
    fireEvent.click(view.getByRole('button', { name: 'Your picture' }));
    expect(asked).toHaveBeenCalledOnce();
    const file = new File(['not a picture'], 'beach.jpg');
    props.onPicture.mockRejectedValueOnce(new Error('no picture'));
    fireEvent.change(input, { target: { files: [file] } });
    expect(props.onPicture).toHaveBeenCalledExactlyOnceWith(file);
    expect((await view.findByRole('alert')).textContent).toBe('This file could not be read as a picture.');
    expect(props.onScene).not.toHaveBeenCalled();
    // With a picture on this device the button brings it back; pressed again, it asks for another one.
    view.rerender(<CompanionStage {...props} picture={file} />);
    fireEvent.click(view.getByRole('button', { name: 'Your picture' }));
    expect(props.onScene).toHaveBeenCalledExactlyOnceWith({ backdrop: 'picture' });
    view.rerender(<CompanionStage {...props} picture={file} scene={{ ...FIRST_SCENE, backdrop: 'picture' }} />);
    fireEvent.click(view.getByRole('button', { name: 'Your picture' }));
    expect(asked).toHaveBeenCalledTimes(2);
  });

  it('keeps showing her when a room cannot be loaded, and says so', async () => {
    const { stage } = nextStage();
    stage.setBackdrop.mockRejectedValueOnce(new Error('offline'));
    const view = render(<CompanionStage {...props} />);
    fireEvent.click(await view.findByRole('button', { name: 'Room and light' }));
    expect((await view.findByRole('alert')).textContent).toBe('Apartment could not be loaded. Try again in a moment.');
    view.rerender(<CompanionStage {...props} scene={{ ...FIRST_SCENE, backdrop: 'studio' }} />);
    await waitFor(() => { expect(view.queryByRole('alert')).toBeNull(); });
  });

  it('is seen by nobody while the page is in the background', async () => {
    nextStage();
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    const turnPage = (away: boolean) => { hidden.mockReturnValue(away); fireEvent(document, new Event('visibilitychange')); };
    const view = render(<CompanionStage {...props} />);
    await view.findByRole('button', { name: 'Bust' });
    await waitFor(() => { expect(props.onShown).toHaveBeenLastCalledWith(false); });
    expect(props.onShown).not.toHaveBeenCalledWith(true);
    turnPage(false);
    expect(props.onShown).toHaveBeenLastCalledWith(true);
    turnPage(true);
    expect(props.onShown).toHaveBeenLastCalledWith(false);
    view.rerender(<CompanionStage {...props} active={false} />);
    turnPage(false);
    expect(props.onShown).toHaveBeenLastCalledWith(false);
    hidden.mockRestore();
  });

  it('brings her own avatar, shows how far it is, and lets her act only once she stands there', async () => {
    const { stage, tell } = nextStage();
    let arrive: () => void = () => undefined;
    show.mockImplementationOnce(async (_stage, _source, _manifest, { onProgress }) => {
      onProgress?.(0.424);
      await new Promise<void>((resolve) => { arrive = resolve; });
    });
    const avatar = own();
    const view = render(<CompanionStage {...props} avatar={avatar} scene={{ ...FIRST_SCENE, quality: 'light' }} movements={[{ action: movement, arrived: Date.now() }]} />);
    await waitFor(() => { expect(view.getByRole('progressbar').getAttribute('value')).toBe('42'); });
    expect(tell().quality).toBe('light');
    expect(show).toHaveBeenCalledWith(stage, avatar.source, avatar.manifest, expect.anything());
    expect([stage.act, props.onShown].map(({ mock }) => mock.calls)).toEqual([[], []]);
    await act(async () => { arrive(); });
    expect(stage.act).toHaveBeenCalledExactlyOnceWith(movement);
    expect(props.onShown).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('offers outfits for the active model only and remembers successful swaps', async () => {
    nextStage();
    show.mockResolvedValue(undefined);
    const models = ['original', 'coat', 'shirt'].map(id => ({
      id, deviceClass: 'phone' as const, sha256: 'a'.repeat(64), bytes: 1, materialRoles: {},
      ...(id === 'original' ? {} : { variant: 'Painted', outfit: id }),
    }));
    const avatar = { ...own(), manifest: { ...own().manifest, models } };
    const onModel = vi.fn();
    const view = render(<CompanionStage {...props} avatar={avatar} onModel={onModel} />);
    fireEvent.click(await view.findByRole('button', { name: 'Wardrobe' }));
    const picker = within(view.getByRole('group', { name: 'Model' }));
    expect(view.queryByRole('group', { name: 'Outfit' })).toBeNull();
    fireEvent.click(picker.getByRole('button', { name: 'Painted' }));
    fireEvent.click(await view.findByRole('button', { name: 'shirt' }));
    await waitFor(() => expect(onModel.mock.calls).toEqual([['coat'], ['shirt']]));
    fireEvent.click(picker.getByRole('button', { name: 'Original' }));
    await waitFor(() => expect(onModel).toHaveBeenLastCalledWith('original'));
    expect(view.queryByRole('group', { name: 'Outfit' })).toBeNull();
    expect(engine.create).toHaveBeenCalledTimes(1);
  });

  it('can still open the original after a previously saved model becomes unavailable', async () => {
    nextStage();
    show.mockRejectedValueOnce(new Error('unavailable')).mockResolvedValue(undefined);
    const models = ['original', 'coat'].map(id => ({
      id, outfit: id, deviceClass: 'phone' as const, sha256: 'a'.repeat(64), bytes: 1, materialRoles: {},
    }));
    const avatar = { ...own(), manifest: { ...own().manifest, models } };
    const view = render(<CompanionStage {...props} avatar={avatar} modelId="coat" />);
    fireEvent.click(await view.findByRole('button', { name: 'Wardrobe' }));
    expect(show.mock.calls.map(call => call[3].modelId)).toEqual(['coat', undefined]);
    expect(show.mock.calls[0]![3].signal.aborted).toBe(true);
    expect(view.getByRole('alert').textContent).toMatch(/original model/);
    expect(view.getByRole('button', { name: 'original' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('keeps her on stage during a change, recovers from failure and restores her feeling on success', async () => {
    const { stage } = nextStage();
    show.mockResolvedValue(undefined);
    const models = ['Day', 'Night'].map(outfit => ({
      id: outfit.toLowerCase(), outfit, deviceClass: 'phone' as const, sha256: 'a'.repeat(64), bytes: 1, materialRoles: {},
    }));
    const avatar = { ...own(), manifest: { ...own().manifest, models } };
    const view = render(<CompanionStage {...props} avatar={avatar} movements={[{ action: movement, arrived: Date.now() }]} />);
    fireEvent.click(await view.findByRole('button', { name: 'Wardrobe' }));
    const outfits = within(view.getByRole('group', { name: 'Outfit' }));
    const day = outfits.getByRole('button', { name: 'Day' });
    const night = outfits.getByRole('button', { name: 'Night' });
    const original = show.mock.calls[0]![3].signal;
    show.mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(night);
    expect((await view.findByRole('alert')).textContent).toMatch(/change outfits/);
    expect(day.getAttribute('aria-pressed')).toBe('true');
    expect(original.aborted).toBe(false);
    expect(stage.act).toHaveBeenCalledTimes(1);
    fireEvent.click(night);
    await waitFor(() => { expect(night.getAttribute('aria-pressed')).toBe('true'); });
    expect(original.aborted).toBe(true);
    expect(show.mock.lastCall![3].modelId).toBe('night');
    expect(stage.act).toHaveBeenCalledTimes(2);
    expect(stage.dispose).not.toHaveBeenCalled();
    expect(view.queryByRole('alert')).toBeNull();
    view.unmount();
    expect(show.mock.lastCall![3].signal.aborted).toBe(true);
  });

  it('lets a stage that is built anew act out only what is left of her movements', async () => {
    const dance = { ...movement, id: 'two', provenance: 'chosen', motion: 'dance', holdMs: 30_000, keepMs: 600_000 } as const;
    const arrived = Date.now();
    const movements = [{ action: movement, arrived }, { action: dance, arrived }];
    const { stage: first } = nextStage();
    const view = render(<CompanionStage {...props} movements={movements} />);
    await waitFor(() => { expect(first.act.mock.calls).toEqual([[movement], [dance]]); });

    // Another setting for the quality builds a new stage, which knows nothing of her.
    const built = async (quality: 'light' | 'high', passed: number) => {
      vi.setSystemTime(arrived + passed);
      const { stage } = nextStage();
      view.rerender(<CompanionStage {...props} movements={movements} scene={{ ...FIRST_SCENE, quality }} />);
      await waitFor(() => { expect(stage.act).toHaveBeenCalled(); });
      return stage.act.mock.calls;
    };
    const feeling = { ...movement, holdMs: 500 };
    expect(await built('light', 540_000)).toEqual([[feeling], [{ ...dance, keepMs: 60_000 }]]);
    expect(await built('high', 600_000)).toEqual([[feeling]]);
  });

  it('gives another model a new canvas and forgets the one before', async () => {
    const first = nextStage();
    let finish: () => void = () => undefined;
    first.stage.load.mockImplementationOnce(() => new Promise((resolve) => { finish = () => { resolve(undefined); }; }));
    const view = render(<CompanionStage {...props} />);
    await waitFor(() => { expect(first.stage.load).toHaveBeenCalled(); });
    const canvas = view.getByRole('img');
    const second = nextStage();
    second.stage.load.mockImplementationOnce(() => new Promise(() => undefined));
    view.rerender(<CompanionStage {...props} avatar={new File(['another'], 'next.vrm')} />);
    await waitFor(() => { expect(second.stage.load).toHaveBeenCalled(); });
    expect(first.stage.dispose).toHaveBeenCalledOnce();
    expect(view.getAllByRole('img')).toHaveLength(1);
    expect(view.getByRole('img')).not.toBe(canvas);
    await act(async () => { finish(); });
    expect(view.getByRole('status').textContent).toContain('on the way');
  });

  it('says how the picture shows her, to whoever asks for it now', async () => {
    const { tell } = nextStage();
    const view = render(<CompanionStage {...props} />);
    await view.findByRole('button', { name: 'Bust' });
    const onFramed = vi.fn();
    view.rerender(<CompanionStage {...props} onFramed={onFramed} />);
    act(() => { tell().onFramed?.({ shot: 'face', drawn: 'still' }); });
    expect(onFramed).toHaveBeenCalledExactlyOnceWith({ shot: 'face', drawn: 'still' });
    expect(engine.create).toHaveBeenCalledOnce();
  });

  it('does not build a stage for somebody who has left', async () => {
    render(<CompanionStage {...props} />).unmount();
    await act(async () => { await import('../lib/embodiment/index.js'); });
    expect(engine.create).not.toHaveBeenCalled();
  });

  it('says what is wrong with a model and tries again on request', async () => {
    nextStage().stage.load.mockRejectedValueOnce(new AvatarModelError('Choose an embedded model.'));
    const view = render(<CompanionStage {...props} />);
    expect((await view.findByRole('alert')).textContent).toContain('Choose an embedded model.');
    fireEvent.click(view.getByRole('button', { name: 'Choose another appearance' }));
    expect(props.onOtherAppearance).toHaveBeenCalledOnce();
    nextStage();
    fireEvent.click(view.getByRole('button', { name: 'Try again' }));
    await view.findByRole('button', { name: 'Bust' });
    expect(view.queryByRole('alert')).toBeNull();
  });

  it('stays with a failure while other files are still arriving', async () => {
    nextStage();
    let more: () => void = () => undefined;
    show.mockImplementationOnce(async (_stage, _source, _manifest, { onProgress }) => {
      more = () => { onProgress?.(1); };
      throw new AvatarModelError('A part of the avatar arrived damaged.');
    });
    const view = render(<CompanionStage {...props} avatar={own()} />);
    await view.findByRole('alert');
    act(() => { more(); });
    expect(view.getByRole('alert').textContent).toContain('arrived damaged');
  });

  it('keeps details of an unexpected failure to itself, as on a device without 3D', async () => {
    engine.create.mockImplementationOnce(() => { throw new Error('GL_OUT_OF_MEMORY at 0x1234'); });
    const view = render(<CompanionStage {...props} />);
    expect((await view.findByRole('alert')).textContent).toMatch(/^Nova could not be shown in 3D\./);
  });

  it('survives an interruption of the graphics card, and says so when it does not', async () => {
    const { tell } = nextStage();
    const view = render(<CompanionStage {...props} />);
    await view.findByRole('button', { name: 'Bust' });
    act(() => { tell().onInterrupted?.(true); });
    expect(view.getByRole('status').textContent).toContain('interrupted');
    act(() => { tell().onInterrupted?.(false); });
    expect(view.getByRole('button', { name: 'Bust' })).toBeTruthy();
    expect(props.onShown.mock.calls).toEqual([[true], [false], [true]]);
    act(() => { tell().onFailed?.(new AvatarModelError('The 3D view was interrupted.')); });
    expect(view.getByRole('alert').textContent).toContain('The 3D view was interrupted.');
  });

  it('is not there yet when she arrives while the picture is interrupted', async () => {
    const { stage, tell } = nextStage();
    let arrive: () => void = () => undefined;
    stage.load.mockImplementationOnce(() => new Promise((resolve) => { arrive = () => { resolve(undefined); }; }));
    const view = render(<CompanionStage {...props} />);
    await waitFor(() => { expect(stage.load).toHaveBeenCalled(); });
    act(() => { tell().onInterrupted?.(true); });
    await act(async () => { arrive(); });
    expect(view.getByRole('status').textContent).toContain('interrupted');
    expect(props.onShown).not.toHaveBeenCalled();
    act(() => { tell().onInterrupted?.(false); });
    expect(view.getByRole('button', { name: 'Bust' })).toBeTruthy();
    expect(props.onShown).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('passes a touch on to whoever listens now', async () => {
    const { tell } = nextStage();
    const view = render(<CompanionStage {...props} />);
    await waitFor(() => { expect(engine.create).toHaveBeenCalled(); });
    const onTouch = vi.fn(() => false);
    view.rerender(<CompanionStage {...props} onTouch={onTouch} />);
    const event = new MouseEvent('pointerdown') as PointerEvent;
    expect(tell().onTouch?.('cheek', event)).toBe(false);
    expect(onTouch).toHaveBeenCalledWith('cheek', event);
  });
});
