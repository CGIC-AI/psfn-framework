/**
 * Finds where speech starts and ends in a PCM16LE mono 16 kHz stream, for
 * speech-to-text services that have to be told where a turn ends.
 *
 * The measure is loudness above the room: the level of each 20 ms frame against
 * the quietest moment of the last few seconds. It cannot tell a person from a
 * television, so the service's empty answer for noise is the second filter.
 */

export const TURN_SAMPLE_RATE_HZ = 16_000;

const FRAME_MS = 20;
const FRAME_SAMPLES = (TURN_SAMPLE_RATE_HZ * FRAME_MS) / 1_000;
const FRAME_BYTES = FRAME_SAMPLES * 2;

/** Silence after which a person has finished: 700 ms. Shorter gaps are mid-sentence. */
const PAUSE_FRAMES = 35;
/** Audio kept around speech, so soft first and last sounds are not cut: 300 ms. */
const PADDING_FRAMES = 15;
/** Less loud audio than this is a cough, a click or a knock: 160 ms. */
const SHORTEST_SPEECH_FRAMES = 8;
/** Loud audio that is likely to hold a word: 500 ms. */
const OPENING_FRAMES = 25;
/** One recording sent to the server: 30 s. */
const PIECE_FRAMES = 1_500;
/** Where to look back for a quiet point to split a long recording: 10 s. */
const SPLIT_SEARCH_FRAMES = 500;
/** Speech that never pauses still becomes a turn after this many pieces. */
const PIECES_PER_TURN = 4;
export const TURN_PIECE_BYTES = PIECE_FRAMES * FRAME_BYTES;

/** How far above the room speech must be to start, and to go on. */
const START_ABOVE_ROOM_DB = 10;
const CONTINUE_ABOVE_ROOM_DB = 7;
/**
 * Sound this far below the turn's own voice does not keep the turn open, so a
 * television in the next room cannot hold back the answer. A softer second
 * person is still heard: at the end of the turn the pause is judged again
 * without this rule, and what still goes on becomes a turn of its own.
 */
const CONTINUE_BELOW_VOICE_DB = 20;
/** Three loud frames in five: one crackle neither starts nor extends speech. */
const VOTING_FRAMES = 5;
const VOTES_NEEDED = 3;

/** A level counts once it held for 60 ms: not one lost packet, not one click. */
const SUSTAINED_FRAMES = 3;
/** Below this every room counts as equally quiet. */
const QUIETEST_ROOM_DBFS = -60;
/** Taken for the room until it has been heard for a while; speech may come first. */
const ASSUMED_ROOM_DBFS = -52;
/** The room level is remembered in blocks of 500 ms. */
const ROOM_BLOCK_FRAMES = 25;
const ROOM_BLOCKS = 6;
/** Longer while someone speaks: a held vowel must not become the room. */
const ROOM_BLOCKS_IN_SPEECH = 16;
/** One-pole high-pass near 100 Hz: hum, rumble and a DC offset are not speech. */
const HIGH_PASS = 0.96;

export interface SpeechPiece {
  /** PCM16LE mono at {@link TURN_SAMPLE_RATE_HZ}, with a short lead-in and tail. */
  pcm: Buffer;
  /** Start and end of the speech itself, from the start of the stream. */
  startMs: number;
  endMs: number;
  /** False when long speech was split here and the same turn goes on. */
  endsTurn: boolean;
}

export class SpeechTurnDetector {
  private unframed = Buffer.alloc(0);
  /** Frames not yet sent or forgotten, with their levels; [0] is frame `firstFrame`. */
  private frames: Buffer[] = [];
  private levels: number[] = [];
  private firstFrame = 0;

  private previousSample = 0;
  private highPassed = 0;
  private roomBlocks: number[] = [];
  private roomBlock = Infinity;
  private room = ASSUMED_ROOM_DBFS;

  /** The last frames as bits, 1 for loud, newest in the lowest bit. */
  private votes = 0;
  private speech: {
    startFrame: number;
    endFrame: number;
    loudFrames: number;
    voiceLevel: number;
    pieces: number;
    opened: boolean;
  } | null = null;

  /** True from the first sound of a turn until the pause after it is long enough. */
  get speaking(): boolean {
    return this.speech !== null;
  }

  /** Takes whole samples in any amount and returns the recordings they complete. */
  push(pcm: Buffer): SpeechPiece[] {
    const bytes = Buffer.concat([this.unframed, pcm]);
    const pieces: SpeechPiece[] = [];
    let offset = 0;
    for (; offset + FRAME_BYTES <= bytes.byteLength; offset += FRAME_BYTES) {
      const piece = this.acceptFrame(bytes.subarray(offset, offset + FRAME_BYTES));
      if (piece) pieces.push(piece);
    }
    this.unframed = bytes.subarray(offset);
    return pieces;
  }

  /** What a turn has said so far, once per turn, as soon as that is likely to be words. */
  opening(): Buffer | null {
    const { speech } = this;
    if (!speech || speech.opened || speech.loudFrames < OPENING_FRAMES) return null;
    speech.opened = true;
    return this.recording(speech.startFrame, this.firstFrame + this.frames.length);
  }

  /** The stream has ended: whatever is being said ends with it. */
  flush(): SpeechPiece[] {
    const pieces: SpeechPiece[] = [];
    while (this.speech) {
      const piece = this.finishTurn(this.speech);
      if (piece) pieces.push(piece);
    }
    return pieces;
  }

  private acceptFrame(frame: Buffer): SpeechPiece | null {
    this.frames.push(frame);
    this.levels.push(this.measure(frame));
    const now = this.firstFrame + this.frames.length - 1;
    this.room = this.hearRoom(now);
    this.judge(now);

    const { speech } = this;
    if (!speech) {
      this.forget(this.frames.length - PADDING_FRAMES - VOTING_FRAMES);
      return null;
    }
    if (now - speech.endFrame >= PAUSE_FRAMES) return this.finishTurn(speech);
    return this.frames.length >= PIECE_FRAMES ? this.splitTurn(speech) : null;
  }

  /** Decides whether speech starts or goes on in this frame. */
  private judge(frame: number): void {
    const heard = frame + 1 - this.firstFrame;
    const sustained = this.levels.slice(Math.max(0, heard - SUSTAINED_FRAMES), heard);
    const loud = sustained.at(-1)! > (this.speech
      ? Math.max(this.room + CONTINUE_ABOVE_ROOM_DB, this.speech.voiceLevel - CONTINUE_BELOW_VOICE_DB)
      : this.room + START_ABOVE_ROOM_DB);
    this.votes = ((this.votes << 1) | Number(loud)) & ((1 << VOTING_FRAMES) - 1);
    let votes = 0;
    for (let bits = this.votes; bits > 0; bits >>= 1) votes += bits & 1;
    const speaking = votes >= VOTES_NEEDED;

    const { speech } = this;
    if (speech) {
      speech.voiceLevel = Math.max(speech.voiceLevel, Math.min(...sustained));
      if (speaking && loud) speech.endFrame = frame;
      if (loud) speech.loudFrames += 1;
    } else if (speaking) {
      // The oldest loud frame of the vote is where the sound began.
      const startFrame = frame - (31 - Math.clz32(this.votes));
      this.speech = {
        startFrame, endFrame: frame, loudFrames: votes, voiceLevel: -Infinity, pieces: 0, opened: false,
      };
    }
  }

  private finishTurn(speech: NonNullable<SpeechTurnDetector['speech']>): SpeechPiece | null {
    // The rest of a split turn is always sent: something has to end that turn.
    const send = speech.loudFrames >= SHORTEST_SPEECH_FRAMES || speech.pieces > 0;
    const softer = this.judgeAgain(speech.endFrame + 1);
    if (send && softer && softer.endFrame - speech.endFrame <= PAUSE_FRAMES - VOTING_FRAMES) {
      // It was over before the pause was: this voice fading, not somebody else.
      speech.endFrame = softer.endFrame;
      this.speech = null;
    }

    const end = speech.endFrame + 1;
    const pcm = this.recording(speech.startFrame, end + PADDING_FRAMES);
    this.forget(end - this.firstFrame);
    return send ? {
      pcm,
      startMs: speech.startFrame * FRAME_MS,
      endMs: end * FRAME_MS,
      endsTurn: true,
    } : null;
  }

  /** Looks for speech from `start` on that was too soft to belong to the turn before it. */
  private judgeAgain(start: number): SpeechTurnDetector['speech'] {
    this.speech = null;
    this.votes = 0;
    const end = this.firstFrame + this.frames.length;
    for (let frame = start; frame < end; frame += 1) this.judge(frame);
    return this.speech;
  }

  /** Cuts at the quietest 100 ms of the last seconds, which is rarely inside a word. */
  private splitTurn(speech: NonNullable<SpeechTurnDetector['speech']>): SpeechPiece {
    let cut = this.frames.length;
    let quietest = Infinity;
    const search = this.levels.length - SPLIT_SEARCH_FRAMES;
    for (let start = search; start + VOTING_FRAMES <= this.levels.length; start += 1) {
      const loudest = Math.max(...this.levels.slice(start, start + VOTING_FRAMES));
      if (loudest < quietest) {
        quietest = loudest;
        cut = start + (VOTING_FRAMES >> 1);
      }
    }

    const cutFrame = this.firstFrame + cut;
    const startMs = speech.startFrame * FRAME_MS;
    const pcm = this.recording(speech.startFrame, cutFrame);
    this.forget(cut);
    speech.pieces += 1;
    const endsTurn = speech.pieces === PIECES_PER_TURN;
    if (endsTurn) speech.pieces = 0;
    speech.startFrame = cutFrame;
    speech.endFrame = Math.max(speech.endFrame, cutFrame);
    return { pcm, startMs, endMs: cutFrame * FRAME_MS, endsTurn };
  }

  /** The frames before `endFrame`, from the lead-in onwards. */
  private recording(startFrame: number, endFrame: number): Buffer {
    const start = Math.max(0, startFrame - PADDING_FRAMES - this.firstFrame);
    return Buffer.concat(this.frames.slice(start, endFrame - this.firstFrame));
  }

  private forget(count: number): void {
    if (count <= 0) return;
    this.firstFrame += Math.min(count, this.frames.length);
    this.frames.splice(0, count);
    this.levels.splice(0, count);
  }

  /** Level of one frame in dBFS, without the lowest frequencies. */
  private measure(frame: Buffer): number {
    let energy = 0;
    for (let offset = 0; offset < FRAME_BYTES; offset += 2) {
      const sample = frame.readInt16LE(offset) / 32_768;
      this.highPassed = HIGH_PASS * (this.highPassed + sample - this.previousSample);
      this.previousSample = sample;
      energy += this.highPassed * this.highPassed;
    }
    return 10 * Math.log10(energy / FRAME_SAMPLES + 1e-10);
  }

  /** Level of the room: the quietest sustained sound of the last seconds. */
  private hearRoom(now: number): number {
    this.roomBlock = Math.min(this.roomBlock, Math.max(...this.levels.slice(-SUSTAINED_FRAMES)));
    const room = Math.max(QUIETEST_ROOM_DBFS, Math.min(
      this.roomBlock,
      ...this.roomBlocks,
      now < ROOM_BLOCKS * ROOM_BLOCK_FRAMES ? ASSUMED_ROOM_DBFS : Infinity,
    ));
    if (now % ROOM_BLOCK_FRAMES === ROOM_BLOCK_FRAMES - 1) {
      this.roomBlocks.push(this.roomBlock);
      this.roomBlock = Infinity;
      const remembered = this.speech ? ROOM_BLOCKS_IN_SPEECH : ROOM_BLOCKS;
      this.roomBlocks.splice(0, this.roomBlocks.length - remembered);
    }
    return room;
  }
}
