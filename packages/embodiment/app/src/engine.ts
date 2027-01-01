import { createEmbodimentStage, type EmbodimentStage, type RoomReport, type StageAbilities } from '@cgic/psfn-embodiment';
import { LocalController, StageActions, type ControllerLink, type Shortcut } from '@cgic/psfn-embodiment/actions';
import { called, idling, resume, WorldStore, type Arrival, type Assets, type Opened, type SavedWorld, type World } from '@cgic/psfn-embodiment/worlds';
import { nameFrom, type Candidate } from './candidate.js';
import { looksOf } from './editors/kept-looks.js';
import { takeSaved } from './editors/pose-steps.js';
import { warningOf } from './editors/room-steps.js';
import { lacks } from './figure.js';
import { listenIn } from './listen-in.js';
import { OneAtATime, unlessAborted } from './one-at-a-time.js';
import { createProject, type Keeper, type OpenProject } from './open-project.js';
import type { Mode } from './project.js';
import { readSample } from './sample.js';
import { GREETING, readSampleLine } from './sample-line.js';
import { readSettings, writeSettings, type Settings } from './settings.js';
import { showChange, showWorld } from './show-world.js';
import { NO_ADDRESS, NOT_SAVED, outcome, said, title } from './words.js';

export type Panel = Mode | 'look';
/** Somebody new who stands on the stage for now. The world from before is still open. */
export interface Preview {
  readonly candidate: Candidate;
  readonly lacks: readonly string[];
  readonly abilities: StageAbilities | null;
}
export interface Progress { readonly label: string; readonly done?: number; readonly of?: number }
export interface Notice { readonly kind: 'info' | 'problem'; readonly text: string }
/** What the person wants to do about changes that could not be saved, before something else is opened. */
export type Answer = 'again' | 'leave' | 'stay';
/** What can be resumed at the start: the world that was open last. */
export type Resumable = { readonly id: string; readonly found: Exclude<Opened, { state: 'absent' }> } | null;

/** Somebody for the stage, in her room: an open world, a saved one or a candidate. */
type Shown = Pick<OpenProject, 'world' | 'assets'>;

/** How often the page looks at how she is, in milliseconds. */
const LOOK_MS = 250;
const MOST_OUTCOMES = 2;
/** So long after a save she still goes on with the idle motion that she was in, in milliseconds. */
const IDLE_MS = 3_600_000;
/** The person has decided to stay with what is open. */
class Stays extends Error {}
const NO_NAME = 'This cannot be a name. It has 1 to 64 letters, digits or signs.';
const INTERRUPTED = 'The graphics card has taken the picture away. It should be back in a moment.';
/** So much of the picture the buttons on it cover, in CSS pixels. */
const TOOLBAR = 76;
/** And so much of it, as a share, stays free above and below her while her room is arranged. */
const ROOM_AROUND = 0.2;

/**
 * Everything of the app that is no panel: the stage, her actions, the open world and what is saved of it. It lives as
 * long as the page. React hears through `subscribe` that something a panel shows is different, and never in which
 * place she is.
 */
export class Engine {
  canvas!: HTMLCanvasElement;
  stage: EmbodimentStage | null = null;
  actions: StageActions | null = null;
  settings: Settings = readSettings();
  /** Why there is no picture. */
  noPicture: string | null = null;
  store: WorldStore | null = null;
  project: OpenProject | null = null;
  preview: Preview | null = null;
  progress: Progress | null = null;
  notice: Notice | null = null;
  /** Takes the answer of the person, while somebody else waits for it to be opened. */
  leaving: ((answer: Answer) => void) | null = null;
  resumable: Resumable = null;
  /** Nobody knows yet what can be resumed. */
  starting = true;
  panel: Panel = 'interact';
  /** The person wants to look around a world that cannot be saved here, without being reminded all the time. */
  lookingOnly = false;
  caption: string | null = null;
  outcomes: readonly string[] = [];
  paused = false;
  stopped = false;
  muted = true;
  link: ControllerLink['phase'] = 'off';
  lastError: string | null = null;
  /** Why the stage has given up. Only `restart` brings a picture back then. */
  broken: string | null = null;
  /** What the engine works with is drawn as well, such as the solid shapes of things. */
  drawing = false;
  private local: LocalController | null = null;
  private resizing: ResizeObserver | null = null;
  private readonly listeners = new Set<() => void>();
  private version = 0;
  private readonly turns = new OneAtATime();
  /** Whom the stage shows. Null while that is changing. */
  private onStage: Shown | null = null;
  /** What could not be saved of this one may be lost. */
  private givenUp: OpenProject | null = null;
  private readonly approved: string[] = [...this.settings.approved];

  constructor() {
    this.start();
    setInterval(() => { this.look(); }, LOOK_MS);
    void this.begin();
  }

  /** Makes the stage, on a canvas of its own: one that has lost the graphics card for good never draws again. */
  private start(): void {
    const canvas = this.canvas = document.createElement('canvas');
    canvas.tabIndex = 0;
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', 'The figure in her room. Arrow keys turn the view, plus and minus zoom.');
    try {
      const stage = this.stage = createEmbodimentStage(canvas, {
        quality: this.settings.quality,
        onFailed: (error) => { console.error(error); this.lastError = nameOf(error); this.broken = said(error); this.say(null); },
        onInterrupted: (gone) => { if (gone) this.say(INTERRUPTED); else if (this.notice?.text === INTERRUPTED) this.say(null); },
        onRoomReport: (report) => { this.hearOfRoom(report); },
      });
      const actions = this.actions = new StageActions(stage, {
        caption: (text) => { this.caption = text; this.tell(); },
        addresses: this.approved,
        onResult: (result) => { this.hear(outcome(result, undefined)); },
      });
      this.local = new LocalController(listenIn(actions.scheduler, (result, command) => {
        // What did not work the controller itself says.
        if (result.status !== 'rejected' && result.status !== 'failed') this.hear(outcome(result, command));
      }), (line) => { this.hear(line); }, GREETING, undefined, () => actions.speech);
      this.resizing?.disconnect();
      this.resizing = new ResizeObserver(() => { this.applyView(); });
      this.resizing.observe(canvas);
    } catch (error) {
      this.noPicture = said(error);
      this.lastError = nameOf(error);
    }
  }
  /** A new stage in the place of one that has given up, with whom it has shown. */
  restart(): Promise<void> {
    return this.during('Starting the picture again', async () => {
      if (!this.broken) return;
      const { actions, stage, stopped } = this;
      this.onStage = null;
      actions?.dispose();
      stage?.dispose();
      Object.assign(this, { broken: null, drawing: false, paused: false, muted: true, caption: null, stage: null, actions: null, local: null });
      this.start();
      // The card may still be away. Then the same can be tried once more.
      if (!this.stage) { this.broken = this.noPicture; this.noPicture = null; return; }
      if (stopped) this.setStopped(true);
      this.applyView();
      this.actions?.edit(this.panel !== 'interact' && this.panel !== 'look', { keeps: this.panel === 'room' });
    });
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  readonly getVersion = (): number => this.version;
  private tell(): void {
    this.version += 1;
    for (const listener of this.listeners) listener();
  }

  /* What a person does with her. */

  get shortcuts(): readonly Shortcut[] { return this.local?.choices ?? []; }
  enter(text: string): void {
    const words = this.shortcuts.find(one => one.toLowerCase() === text.trim().toLowerCase());
    if (words === 'Stop' || words === 'Resume') this.setStopped(words === 'Stop');
    // A controller hears only what is none of our own words, and only when the person has agreed to that.
    else if (!words && this.actions?.link.tell(text.trim())) this.hear('Sent to the controller.');
    else {
      if (words && this.leavesFor(words)) this.giveUpPose();
      this.local?.enter(text);
    }
    this.look();
  }
  /** Whether she has to leave her place for this. */
  private leavesFor(words: Shortcut): boolean {
    if (this.stopped || this.paused) return false;
    const { objects } = this.stage ?? {};
    const carries = Boolean(objects?.holds('left') ?? objects?.holds('right'));
    return words === 'Sit' || words === 'Stand' || (words === 'Pick up cup' && !carries) || (words === 'Set it down' && carries);
  }
  /** Whoever holds a pose cannot go anywhere, so she gives it up. It can be taken back like any edit. */
  private giveUpPose(): void {
    const { project, stage } = this;
    if (!project || !stage || project.world.snapshot.pose === undefined) return;
    stage.takePose(null);
    project.commit('Give up the pose', world => takeSaved(world, null));
  }
  /** One request of a button. */
  ask(command: object): void {
    if (this.actions) listenIn(this.actions.scheduler, (result, asked) => { this.hear(outcome(result, asked)); }).connect(() => undefined).submit({ id: 'press', ...command });
  }
  setStopped(on: boolean): void {
    const { scheduler } = this.actions ?? {};
    if (on) scheduler?.stop(); else scheduler?.resume();
    this.stopped = on;
    this.tell();
  }
  setPaused(on: boolean): void { this.stage?.setPaused(on); this.paused = on; this.tell(); }
  async setMuted(on: boolean): Promise<void> {
    try { if (on) this.actions?.mute(); else await this.actions?.unmute(); } catch (error) { this.fail(error, 'This browser plays no sound here.'); }
    if (!on) {
      // Without its sound she greets in writing.
      try { GREETING.spoken = await readSampleLine(); } catch (error) { console.error('The spoken line could not be read.', error); }
    }
    this.muted = !this.actions?.speech;
    this.tell();
  }
  /** Out of a place from which she finds no way. */
  async setFree(): Promise<void> {
    try { this.hear(await this.stage?.setFree() ? 'She stands where she can go on.' : 'There is no free place for her in this room.'); } catch (error) { this.fail(error); }
  }
  async setDrawing(on: boolean): Promise<void> {
    this.drawing = on;
    this.tell();
    try { await this.stage?.debug(on); } catch (error) { this.drawing = false; this.fail(error); }
  }
  choose(panel: Panel): void {
    // Edits count from where she is now.
    this.project?.settle();
    this.panel = panel;
    this.notice = null;
    this.applyView();
    this.actions?.edit(panel !== 'interact' && panel !== 'look', { keeps: panel === 'room' });
    this.tell();
  }

  /* A controller outside the page. */

  get needsApproval(): (address: string) => boolean {
    return address => address.startsWith('wss:') && URL.canParse(address) && !this.approved.includes(new URL(address).href);
  }
  approve(address: string): void {
    this.approved.push(new URL(address).href);
    this.change({ approved: [...this.approved] });
  }
  withdraw(address: string): void {
    this.approved.splice(this.approved.indexOf(address), 1);
    if (this.actions?.link.destination === address) this.disconnect();
    this.change({ approved: [...this.approved] });
  }
  connect(choice: Parameters<ControllerLink['connect']>[0]): string | null {
    const why = this.actions?.link.connect(choice) ?? null;
    this.look();
    return why && NO_ADDRESS[why];
  }
  disconnect(): void { this.actions?.link.disconnect(); this.look(); }

  /* Settings. */

  change(next: Partial<Settings>): void {
    this.settings = { ...this.settings, ...next };
    writeSettings(this.settings);
    this.applyView();
    this.tell();
  }
  private applyView(): void {
    const { theme, shot, light, look, still } = this.settings;
    document.documentElement.dataset.theme = theme;
    const covered = Math.min(0.4, TOOLBAR / Math.max(1, this.canvas.clientHeight));
    const around = this.panel === 'room' ? ROOM_AROUND : 0;
    // Her feet are seen above the buttons at the lower edge. Whoever arranges her room wants to see more of it than of her.
    this.stage?.setShot(this.panel === 'room' ? 'full' : shot, { top: around, bottom: covered + around });
    this.stage?.setLight(light);
    this.stage?.setLook(look);
    this.stage?.setStill(still);
  }

  /* Worlds. */

  private async begin(): Promise<void> {
    try { this.store = await WorldStore.open(); } catch (error) {
      this.fail(error, 'This browser keeps no worlds. Everything works, but it is gone when the page is closed.');
    }
    await this.findResumable();
    this.starting = false;
    this.tell();
  }

  /** The world that was open last, or any other. */
  async findResumable(): Promise<void> {
    const saved = (await this.store?.worlds())?.saved ?? [];
    const id = (saved.find(one => one.id === this.settings.last) ?? saved.at(-1))?.id;
    const found = id === undefined ? undefined : await this.store!.load(id);
    this.resumable = found && found.state !== 'absent' ? { id: id!, found } : null;
  }

  /** The open world, for whoever takes back an edit. Null while the stage shows somebody else. */
  get edits(): OpenProject | null { return this.onStage === this.project ? this.project : null; }

  trySample(): Promise<void> {
    return this.during('Fetching the sample', async (signal) => {
      const candidate = await unlessAborted(signal, readSample(this.advance('Reading the sample', signal)));
      await this.mayLeave(signal);
      await this.show(candidate, signal);
      await this.take(candidate, 'Sample', signal);
    });
  }

  /** Shows somebody new for now. `accept` keeps her and `takeBack` does not. */
  tryOut(read: (progress: (done: number, of: number) => void) => Promise<Candidate>): Promise<void> {
    return this.during('Reading the figure', async (signal) => {
      const candidate = await unlessAborted(signal, read(this.advance('Checking her files', signal)));
      const missing = await unlessAborted(signal, lacks(candidate.world, candidate.assets));
      await this.show(candidate, signal);
      this.preview = { candidate, lacks: missing, abilities: this.stage?.abilities ?? null };
    });
  }
  accept(mayShare: boolean): Promise<void> {
    const { preview } = this;
    return this.during('Saving her', async (signal) => {
      // A second press comes when she is kept already.
      if (!preview || this.preview !== preview) return;
      const { candidate } = preview;
      const files = candidate.world.files.map(file => ({ ...file, mayShare }));
      await this.take({ ...candidate, world: { ...candidate.world, files } }, candidate.title, signal);
    });
  }
  takeBack(): Promise<void> {
    return this.during('Bringing back who was here', async () => { this.preview = null; });
  }

  open(id: string): Promise<void> {
    return this.during('Opening', async (signal) => {
      const found = await unlessAborted(signal, this.store!.load(id));
      if (found.state === 'ready') await this.enterWorld(found.saved, signal);
      else throw new Error(found.state === 'newer' ? 'A later version of this app has written this world. It can only be exported here.'
        : found.state === 'absent' ? 'This world is not here any more.' : 'The last save of this world is damaged. Choose it at the start to get the one before.');
    });
  }
  /** Goes back to the save before a damaged one. */
  recover(id: string, found: Extract<Opened, { state: 'damaged' }>): Promise<void> {
    return this.during('Bringing back the save before', async (signal) => {
      const result = await this.store!.restore(id, found);
      if (!result.ok) throw new Error(NOT_SAVED[result.reason]);
      const again = await this.store!.load(id);
      if (again.state !== 'ready') throw new Error('It could not be brought back.');
      await this.enterWorld(again.saved, signal);
    });
  }

  receive(archive: Blob): Promise<Arrival> { return this.store ? this.store.receive(archive) : Promise.reject(new Error('This browser keeps no worlds, so none can be imported.')); }
  async activate(id: string): Promise<void> {
    const result = await this.store!.activate(id);
    if (!result.ok) { this.fail(new Error(NOT_SAVED[result.reason])); return; }
    await this.open(id);
  }

  async exportWorld(id: string): Promise<void> {
    if (this.project?.id === id) await this.project.saveNow();
    await this.during('Packing the world', async () => {
      const { archive, missing } = await this.store!.export(id);
      download(archive, `${id}.zip`);
      const late = this.project?.id === id && this.project.status !== 'saved' ? ' It holds the last save, without what could not be saved since.' : '';
      this.say((missing.length === 0 ? 'The world is in your downloads, with everything in it.'
        : `The world is in your downloads. ${missing.length} of its files are only named in it, because nobody has said that they may be passed on.`) + late);
    });
  }
  rename(id: string, wanted: string): Promise<void> {
    return this.during('Renaming', async () => {
      const name = wanted.trim();
      const { project } = this;
      if (project?.id === id) {
        if (!called(project.world, name)) throw new Error(NO_NAME);
        project.commit('Rename the world', world => called(world, name)!);
        await project.saveNow();
        if (project.status !== 'saved') throw new Error(NOT_SAVED[project.failure ?? 'failed']);
        return;
      }
      const result = await this.store!.rename(id, name);
      if (!result.ok) throw new Error(result.reason === 'invalid' ? NO_NAME : result.reason === 'missing' ? 'Only a world that can be read can get a new name.' : NOT_SAVED[result.reason]);
      await this.findResumable();
    });
  }
  async remove(id: string): Promise<void> {
    await this.store!.remove(id);
    await this.findResumable();
    this.tell();
  }
  /** Loads what another tab has saved. What only this tab has is lost. */
  reload(): Promise<void> { return this.open(this.project!.id); }

  private hearOfRoom(report: RoomReport): void {
    if (report.kind === 'movedAside') this.say('She stood where that is now, so she has made way.');
    else if (report.kind === 'noPlace') this.fail(new Error('There is no free place left for her in this room.'));
    else this.fail(report.error, `The model of ${title(report.id).toLowerCase()} could not be read, so its plain shape stands there.`);
  }

  lookOnly(on: boolean): void { this.lookingOnly = on; this.tell(); }
  say(text: string | null): void { this.notice = text === null ? null : { kind: 'info', text }; this.tell(); }
  fail(error: unknown, text = said(error)): void {
    console.error(error);
    this.lastError = nameOf(error);
    this.notice = { kind: 'problem', text };
    this.tell();
  }

  /** One thing at a time. What was open stays so when it does not work. */
  private during(label: string, task: (signal: AbortSignal) => Promise<void>): Promise<void> {
    this.progress = { label };
    this.notice = null;
    this.tell();
    return this.turns.run(async (signal) => {
      this.givenUp = null;
      try { await task(signal); } catch (error) { if (!signal.aborted && !(error instanceof Stays)) this.fail(error); }
      // Somebody else may have been on the stage meanwhile.
      try { await this.showRight(signal); } catch (error) { if (!signal.aborted) this.fail(error, this.notice?.text); }
      if (!signal.aborted) { this.progress = null; this.tell(); }
    });
  }
  /** Says how far something is, and ends it when nobody waits for it any more. */
  private advance(label: string, signal: AbortSignal): (done: number, of: number) => void {
    return (done, of) => { signal.throwIfAborted(); this.progress = { label, done, of }; this.tell(); };
  }

  private async show(who: Shown, signal: AbortSignal): Promise<void> {
    const { stage } = this;
    signal.throwIfAborted();
    if (!stage) return;
    this.onStage = null;
    this.actions!.scheduler.grab();
    try {
      // Things that are added later belong to the world that is open by then.
      const now = (): Shown => this.edits ?? who;
      await showWorld(stage, who.world, () => now().assets, () => now().world.files, signal);
      this.tune(who.world);
      this.onStage = who;
      const warning = warningOf(who.world.scene);
      if (warning) this.say(warning);
    } finally { this.actions!.scheduler.letGo(); }
  }
  /** Sees to it that the stage shows whom the page is about, whatever was tried. */
  private async showRight(signal: AbortSignal): Promise<void> {
    const wanted = this.preview?.candidate ?? this.project;
    if (!signal.aborted && wanted && this.onStage !== wanted) await this.show(wanted, signal);
  }

  /** Nothing that could not be saved is thrown away before the person says so. */
  private async mayLeave(signal: AbortSignal): Promise<void> {
    const { project } = this;
    // Whoever works on a world that another tab saves has been told that nothing is kept.
    if (!project || project.status === 'readOnly') return;
    while (this.givenUp !== project) {
      await unlessAborted(signal, project.saveNow());
      if (project.status === 'saved') return;
      if (project.status === 'dirty') continue;
      // Where nothing can ever be saved only edits are worth a question.
      if (!this.store && project.undoable === null) return;
      const answer = await this.askToLeave(project, signal);
      if (answer === 'stay') throw new Stays();
      if (answer === 'leave') this.givenUp = project;
    }
  }
  private async askToLeave(project: OpenProject, signal: AbortSignal): Promise<Answer> {
    let end = (): void => undefined;
    try {
      return await unlessAborted(signal, new Promise((answer) => {
        // It is tried again all the time, and may have worked before anybody answers.
        end = project.subscribe(() => { if (project.status === 'saved') answer('again'); });
        this.leaving = answer;
        this.tell();
      }));
    } finally { end(); this.leaving = null; this.tell(); }
  }

  /** How her hair and clothes swing. */
  private tune(world: World): void {
    try { this.stage?.wardrobe?.tune(looksOf(world).springs); } catch (error) { this.fail(error, 'What you have set for her hair and clothes does not fit her any more.'); }
  }

  /** Somebody new, who is on the stage already, gets a world of her own, which is saved at once. */
  private async take({ world, assets }: Candidate, near: string, signal: AbortSignal): Promise<void> {
    await this.mayLeave(signal);
    const keeper = await this.keeperNear(near);
    if (signal.aborted) { await keeper.release(); signal.throwIfAborted(); }
    // From here on nothing ends it, or no world would be open.
    await this.project?.close();
    this.preview = null;
    await this.use(world, assets, keeper, true, true);
  }
  private async enterWorld(saved: SavedWorld, signal: AbortSignal): Promise<void> {
    const { snapshot, expired, clockWrong } = resume(saved.world.snapshot, saved.savedAt, Date.now());
    const world = { ...saved.world, snapshot };
    await this.mayLeave(signal);
    // It has to let go of the world before anybody can have it, this tab included.
    const before = this.project;
    if (before?.id === saved.id) await before.close();
    const keeper = await this.store!.write(saved);
    try {
      await this.show({ world, assets: saved.assets }, signal);
      // She may have been changed while the other one was on her way.
      if (before?.id !== saved.id) await this.mayLeave(signal);
    } catch (error) { await keeper.release(); throw error; }
    if (before && before.id !== saved.id) await before.close();
    this.preview = null;
    // What she does by herself is noted again with the next save, and an old note is no reason for one.
    const { activity, ...rest } = snapshot;
    const own = activity?.of ? { ...world, snapshot: rest } : world;
    await this.use(own, saved.assets, keeper, saved.migrated || (expired && !saved.world.snapshot.activity!.of), true);
    if (clockWrong) this.say('The clock of this device is not where it was when this world was saved.');
  }

  /** `shown`: this world is on the stage. */
  private async use(world: World, assets: Assets, keeper: Keeper, fresh: boolean, shown: boolean): Promise<void> {
    const project: OpenProject = this.project = createProject(world, assets, {
      keeper,
      copy: async (now, files, near) => this.saveAs(now, files, `${near}-copy`),
      // While a motion is played she is nowhere that anybody would want to come back to.
      live: () => (this.panel === 'motion' || !this.isShown(project) ? null : this.stage!.snapshot()),
      show: (from, to) => { if (this.stage) showChange(this.stage, from, to).catch((error: unknown) => { this.fail(error); }); },
      noting: now => this.withIdle(project, now),
      onSaved: () => { void this.askToKeep(); },
    }, fresh);
    project.subscribe(() => { this.tell(); });
    if (shown) this.onStage = project;
    this.outcomes = [];
    this.lookingOnly = false;
    this.choose('interact');
    this.change({ last: project.id });
    if (fresh) await project.saveNow();
  }

  /** Whether the stage has this world on it, and not somebody new, or a room that is just being changed. */
  private isShown({ world: { scene } }: OpenProject): boolean {
    const shown = this.stage?.room?.scene;
    return this.edits !== null && shown !== undefined && (shown === scene || JSON.stringify(shown) === JSON.stringify(scene));
  }

  /** What she does by herself. A motion of the world that somebody has noted there stays. */
  private withIdle(project: OpenProject, now: World): World {
    if (!this.stage || !this.isShown(project) || (now.snapshot.activity && !now.snapshot.activity.of)) return now;
    return idling(now, this.stage.idle, Date.now() + IDLE_MS);
  }
  private async saveAs(world: World, assets: Assets, near: string): Promise<Keeper> {
    const result = await this.store!.fork(world, assets, near);
    if (!result.ok) throw new Error(NOT_SAVED[result.reason]);
    return this.store!.write(result);
  }
  /** Who saves a new world. Two tabs may look for a name at the same moment. */
  private async keeperNear(near: string): Promise<Keeper> {
    const { store } = this;
    if (!store) return forgetful(near);
    const { saved, arrived } = await store.worlds();
    const taken = new Set([...saved.map(({ id }) => id), ...arrived]);
    const base = nameFrom(near);
    for (let number = 1; ; number += 1) {
      const id = number === 1 ? base : `${base}-${number}`;
      if (taken.has(id)) continue;
      const keeper = await store.write({ id, revision: 0 });
      if (keeper.canWrite) return keeper;
    }
  }

  /** Once, after something worth keeping was saved. */
  private async askToKeep(): Promise<void> {
    if (this.settings.persistAsked || !navigator.storage?.persist) return;
    this.change({ persistAsked: true });
    await navigator.storage.persist();
  }

  /** One line on what became of something. */
  report(line: string): void { this.hear(line); }
  private hear(line: string | null): void {
    if (line === null) return;
    this.outcomes = [line, ...this.outcomes].slice(0, MOST_OUTCOMES);
    this.tell();
  }

  /** What changes by itself. Tells the page only when something is different. */
  private look(): void {
    const { actions, stage, project } = this;
    if (!actions || !stage) return;
    const [link, muted] = [actions.link.phase, !actions.speech];
    if (link !== this.link && link === 'off' && actions.link.ending) this.hear(`The controller is disconnected: ${actions.link.ending}.`);
    if (link !== this.link || muted !== this.muted) { this.link = link; this.muted = muted; this.tell(); }
    if (project && stage.going !== 'going' && (this.panel === 'interact' || this.panel === 'look')) project.settle();
  }
}

/** Only the kind of an error, never what it says: that may name a file of the person. */
const nameOf = (error: unknown): string => (error instanceof Error ? error.name : 'Error');

/** Where nothing can be kept. */
const forgetful = (id: string): Keeper => ({
  id, revision: 0, canWrite: true, save: async () => ({ ok: false, reason: 'failed' }), release: async () => undefined,
});

function download(bytes: Blob, name: string): void {
  const address = URL.createObjectURL(bytes);
  Object.assign(document.createElement('a'), { href: address, download: name }).click();
  // The browser begins to read it after the press is over.
  setTimeout(() => { URL.revokeObjectURL(address); }, 60_000);
}

