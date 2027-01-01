import {
  advertise, advertiseAnchors, CLAIMS, claimsOf, deadlineOf, isTargetThere, parseCommand, refusalOf,
  type Abilities, type ActionName, type ActionResult, type Anchor, type CancelReason, type Claim, type Command, type RefusalReason,
} from './catalog.js';
import type { HeldObjects, Performer, Posture } from './performer.js';
import { begin, type Progress, type Run } from './run.js';

/** Ids a session may use. After that it has to begin anew. */
const MOST_COMMANDS = 4096;

/** What the person moves while they pose her or change the room. Her face and her voice go on. */
const EDITED: readonly Claim[] = ['base', 'gaze', 'leftArm', 'rightArm'];

/** What anybody may know about her right now. */
export interface SceneState {
  readonly tick: number;
  readonly posture: Posture;
  /** What she carries. */
  readonly held: HeldObjects;
  /** Commands of the session that asks. */
  readonly active: readonly string[];
  /** Everything in use, no matter by whom. */
  readonly claimed: readonly Claim[];
  /** True after a hard stop, until the person resumes, and while she is suspended. */
  readonly stopped: boolean;
  readonly anchors: readonly Anchor[];
}

/** One controller's line to her. Its ids and its results are its own. */
export interface ActionSession {
  /**
   * True when results will follow: `accepted` and then exactly one end, or `rejected`. False for something that is no
   * command, and for an id that was used before; nothing happens then and nothing is reported.
   */
  submit: (command: unknown) => boolean;
  /** It ends as `cancelled` with `interrupted`, as when somebody else takes over. False when no such command is under way. */
  cancel: (id: string) => boolean;
  state: () => SceneState;
  /** Ends everything this session has under way. Its results still arrive. */
  close: () => void;
}

/** How often an action has run out of time so far: `waiting` when it had not even begun, such as a line whose sound never came. */
export interface Timeouts { readonly action: ActionName; readonly phase: 'waiting' | 'running'; readonly count: number }

interface Job {
  readonly command: Command;
  readonly claims: readonly Claim[];
  readonly expires: number;
  readonly owner: symbol;
  /** It belongs to a controller outside the page. */
  readonly outside: boolean;
  readonly tell: (result: ActionResult) => void;
  run: Run | null;
  announced: boolean;
}

/**
 * Takes commands, sees to it that no two want the same part of her, and tells each caller once how it ended. Time is
 * the number of steps. Starting, stopping and refusing happen inside the call; results are delivered only after a step.
 */
export class ActionScheduler {
  private tick = 0;
  private stopped = false;
  private suspended = false;
  private editing = false;
  private stepping = false;
  private readonly jobs = new Set<Job>();
  /** What the person has taken into their own hands, or pinned. */
  private readonly grabbed = new Set<Claim>();
  private late: readonly Timeouts[] = [];
  private outbox: { readonly tell: Job['tell']; readonly result: ActionResult }[] = [];

  /** `report` hears of errors inside the body and the listeners. None of them keeps a command from ending. */
  constructor(private readonly body: Performer, private readonly report: (error: unknown) => void = (error) => { console.error('An action met an error.', error); }) {}

  get abilities(): Abilities { return advertise(this.body.abilities); }

  /** What ran out of time, for whoever looks for the reason. No text and no id is kept. */
  get timeouts(): readonly Timeouts[] { return this.late; }

  /** What the person holds or has pinned. No command gets it. */
  get kept(): readonly Claim[] { return [...this.grabbed]; }

  /** `outside` is a controller that is not part of the page. It has to wait while the person edits. */
  connect(tell: (result: ActionResult) => void, { outside = false }: { readonly outside?: boolean } = {}): ActionSession {
    const owner = Symbol('session');
    const used = new Set<string>();
    let open = true;
    const own = (): Job[] => [...this.jobs].filter(job => job.owner === owner);
    return {
      submit: (value) => {
        const parsed = parseCommand(value);
        if (!open || parsed.kind === 'malformed') return false;
        const id = parsed.kind === 'command' ? parsed.command.id : parsed.id;
        if (used.has(id)) return false;
        const refuse = (reason: RefusalReason): true => { this.post(tell, { id, tick: this.tick, status: 'rejected', reason }); return true; };
        if (used.size >= MOST_COMMANDS) return refuse('busy');
        used.add(id);
        if (parsed.kind === 'unknown') return refuse('unsupported');
        const reason = this.attempt(() => this.refusal(parsed.command, outside));
        // Undefined when the body could not even say what it can do.
        if (reason !== null) return refuse(reason ?? 'unsupported');
        this.admit(parsed.command, { owner, outside, tell });
        return true;
      },
      cancel: (id) => {
        const job = own().find(({ command }) => command.id === id);
        if (job) this.cancel(job, 'interrupted');
        return job !== undefined;
      },
      state: () => ({
        tick: this.tick,
        posture: this.body.posture,
        held: this.body.held,
        active: own().map(({ command }) => command.id),
        claimed: CLAIMS.filter(claim => this.taken(claim)),
        stopped: this.stopped || this.suspended,
        anchors: advertiseAnchors(this.body.anchors),
      }),
      close: () => {
        open = false;
        for (const job of own()) this.cancel(job, 'disconnected');
      },
    };
  }

  /** The person takes hold of these parts. Whatever used them is interrupted, and they are refused until `letGo`. */
  grab(claims: readonly Claim[] = CLAIMS): void {
    for (const claim of claims) this.grabbed.add(claim);
    for (const job of this.jobs) if (job.claims.some(claim => claims.includes(claim))) this.cancel(job, 'interrupted');
  }

  letGo(claims: readonly Claim[] = CLAIMS): void { for (const claim of claims) this.grabbed.delete(claim); }

  /** Ends everything at once, whoever asked for it, and refuses everything until `resume`. */
  stop(): void {
    this.stopped = true;
    this.cancelAll();
  }

  resume(): void { this.stopped = false; }

  /** The same while she takes no steps, because the page is paused or hidden. It is apart from `stop`: what the person has stopped stays so when she goes on. */
  suspend(on: boolean): void {
    if (on === this.suspended) return;
    this.suspended = on;
    if (on) this.cancelAll();
  }

  /**
   * The person poses her or changes the room. What needs her body ends, and everything a controller outside has under way;
   * both are `busy` until this is over. Stopping, suspending and disconnecting work as ever.
   */
  edit(on: boolean): void {
    if (on === this.editing) return;
    this.editing = on;
    if (on) for (const job of this.jobs) if (job.outside || job.claims.some(claim => EDITED.includes(claim))) this.cancel(job, 'interrupted');
  }

  private cancelAll(): void { for (const job of this.jobs) this.cancel(job, 'localStop'); }

  /**
   * One sixtieth of a second. More `ticks` at once are for time that nobody was there for: everything is asked once, holds and
   * deadlines count all of it, and each command still has its one end.
   */
  step(ticks = 1): void {
    if (this.stepping) throw new Error('A step cannot begin inside another one.');
    this.stepping = true;
    this.tick += ticks;
    try {
      // Only what was there at the start: the body may call back while it is asked.
      if (this.jobs.size > 0) for (const job of [...this.jobs]) if (this.jobs.has(job)) this.advance(job, ticks);
      if (this.outbox.length > 0) this.deliver();
    } finally { this.stepping = false; }
  }

  private deliver(): void {
    const letters = this.outbox;
    this.outbox = [];
    for (const { tell, result } of letters) this.attempt(() => { tell(result); });
  }

  private refusal(command: Command, outside: boolean): RefusalReason | null {
    if (this.stopped || this.suspended) return 'localStop';
    return refusalOf(command, this.abilities, advertiseAnchors(this.body.anchors))
      ?? ((outside && this.editing) || claimsOf(command).some(claim => this.taken(claim)) || this.hindered(command) ? 'busy' : null);
  }

  /** What she sits on or carries speaks against it. Somebody has to ask her to stand, or to put the thing down, first. */
  private hindered(command: Command): boolean {
    const { action } = command;
    const { posture, seat, held } = this.body;
    const seated = posture === 'seated';
    if (action === 'moveTo' || action === 'sit' || action === 'stand') {
      if (held.left ?? held.right) return true;
      return seated && (action === 'moveTo' || (action === 'sit' && command.target !== seat));
    }
    const arms = { left: claimsOf(command).includes('leftArm'), right: claimsOf(command).includes('rightArm') };
    return action !== 'place' && ((arms.left && held.left !== undefined) || (arms.right && held.right !== undefined));
  }

  private taken(claim: Claim): boolean {
    if (this.grabbed.has(claim) || (this.editing && EDITED.includes(claim))) return true;
    for (const job of this.jobs) if (job.claims.includes(claim)) return true;
    return false;
  }

  private admit(command: Command, from: Pick<Job, 'owner' | 'outside' | 'tell'>): void {
    this.jobs.add({ command, ...from, claims: claimsOf(command), expires: this.tick + deadlineOf(command), run: null, announced: false });
    this.post(from.tell, { id: command.id, tick: this.tick, status: 'accepted' });
  }

  private advance(job: Job, ticks: number): void {
    const progress = this.attempt(() => this.progress(job, ticks)) ?? 'unsupported';
    // The body may have stopped everything in answer to being asked.
    if (!this.jobs.has(job)) return;
    const { id } = job.command;
    if (!job.announced && (progress === 'running' || progress === 'succeeded')) {
      job.announced = true;
      this.post(job.tell, { id, tick: this.tick, status: 'running' });
    }
    if (progress === 'succeeded') this.end(job, { id, tick: this.tick, status: 'succeeded' });
    else if (progress !== 'running' && progress !== 'waiting') this.end(job, { id, tick: this.tick, status: 'failed', reason: progress });
    else if (this.tick >= job.expires) {
      this.record(job.command.action, job.announced ? 'running' : 'waiting');
      this.end(job, { id, tick: this.tick, status: 'failed', reason: 'timeout' });
    }
  }

  private record(action: ActionName, phase: Timeouts['phase']): void {
    const known = this.late.find(one => one.action === action && one.phase === phase);
    this.late = [...this.late.filter(one => one !== known), { action, phase, count: (known?.count ?? 0) + 1 }];
  }

  private progress(job: Job, ticks: number): Progress {
    if (!job.run) {
      // Either may have changed since the command was accepted.
      if (!isTargetThere(job.command, advertiseAnchors(this.body.anchors))) return 'missingTarget';
      if (this.hindered(job.command)) return 'blocked';
      const run = begin(job.command, this.body);
      if (!this.jobs.has(job)) { run.stop(); return 'waiting'; }
      job.run = run;
    }
    return job.run.advance(ticks);
  }

  private cancel(job: Job, reason: CancelReason): void {
    this.end(job, { id: job.command.id, tick: this.tick, status: 'cancelled', reason });
  }

  /** The only way out of `jobs`, so nothing can end twice. */
  private end(job: Job, result: ActionResult): void {
    if (!this.jobs.delete(job)) return;
    this.post(job.tell, result);
    const { run } = job;
    if (run) this.attempt(() => { run.stop(); });
  }

  private post(tell: Job['tell'], result: ActionResult): void { this.outbox.push({ tell, result }); }

  private attempt<Value>(task: () => Value): Value | undefined {
    try { return task(); } catch (error) { this.report(error); return undefined; }
  }
}
