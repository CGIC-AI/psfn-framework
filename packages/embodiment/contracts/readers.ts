import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseCommand } from '../../../companion-ui/src/lib/embodiment/actions/catalog.js';
import { CueTrack } from '../../../companion-ui/src/lib/embodiment/actions/cues.js';
import { parseRuntimeFrame } from '../../../companion-ui/src/lib/embodiment/actions/from-runtime.js';
import { parseFrame, type SpeechChunk } from '../../../companion-ui/src/lib/embodiment/actions/messages.js';
import { parseAvatar } from '../../../companion-ui/src/lib/embodiment/documents/avatar.js';
import { readJson } from '../../../companion-ui/src/lib/embodiment/documents/read.js';
import { parseTransfer } from '../../../companion-ui/src/lib/embodiment/documents/transfer.js';
import { readDocument, type Documents } from '../../../companion-ui/src/lib/embodiment/documents/versions.js';
import { brokenReferences, type World, type WorldFile } from '../../../companion-ui/src/lib/embodiment/documents/world.js';
import { readLook, SIDECARS, type SidecarRole } from '../../../companion-ui/src/lib/embodiment/sidecars/formats.js';
import { clash } from '../../../companion-ui/src/lib/embodiment/sidecars/package.js';
import { bytesOf, opened, sampleFiles, sealed } from '../../../companion-ui/src/lib/embodiment/sidecars/sample-fixture.js';
import { SPEECH, StreamedSpeech } from '../../../companion-ui/src/lib/embodiment/speech/speech.js';

/*
 * What the engine itself makes of a file or a message. Nothing is rebuilt here: each text goes through the reader that
 * the engine uses for it.
 */

const SAMPLE = join(import.meta.dirname, '../sample');
const EXAMPLES = join(import.meta.dirname, 'examples');
/** The side that a frame is read on knows the session and how many came before. */
export interface Place { readonly session: string; readonly seq: number }

const worked = async (run: () => unknown): Promise<boolean> => { try { return await run() !== null; } catch { return false; } };
const bytes = (text: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(text);

/** Whether a line that waits for this piece goes on with it. Silence comes before it, if it is not the first. */
function isHeard(chunk: SpeechChunk): boolean {
  const clock = { now: 0 };
  const speech = new StreamedSpeech({ get now() { return clock.now; }, get heard() { return clock.now; }, running: true, open: () => ({ play: () => undefined, stop: () => undefined }) });
  speech.start('A line', new CueTrack());
  for (let offset = 0; offset < Number(chunk.offset); offset += SPEECH.chunk) {
    const count = Math.min(SPEECH.chunk, Number(chunk.offset) - offset);
    speech.receive({ offset, pcm: btoa('\0'.repeat(count * 2)), final: false, cues: [] });
    // Nobody may be further ahead than a second.
    if (offset >= SPEECH.rate / 2) clock.now += count / SPEECH.rate;
  }
  return speech.receive(chunk) && speech.state().phase !== 'failed';
}

function fromController(text: string, { session, seq }: Place): boolean {
  const frame = parseFrame(text, session, seq);
  if (!frame.ok || frame.message.kind === 'malformed') return false;
  const { message } = frame;
  if (message.kind === 'command') return parseCommand(message.body).kind === 'command';
  return message.kind !== 'audio' || isHeard(message.chunk);
}

const document = (kind: keyof Documents) => (text: string): boolean => readDocument(kind, bytes(text)).state === 'read';
const json = (text: string): unknown => { const value = readJson(bytes(text)); if (value === undefined) throw new Error('This is no JSON.'); return value; };
const sidecar = (role: SidecarRole) => (text: string): Promise<boolean> => worked(() => SIDECARS[role](json(text), role));

/** By the name of the schema. True when the engine takes this text. */
export const READERS: Readonly<Record<string, (text: string, place: Place) => boolean | Promise<boolean>>> = {
  'to-runtime': fromController,
  // `hello` comes before anybody knows the session.
  'from-runtime': (text, { session, seq }) => parseRuntimeFrame(text, seq === 1 ? null : session, seq) !== null,
  avatar: text => worked(() => parseAvatar(json(text))),
  scene: document('scene'), pose: document('pose'), clip: document('clip'), snapshot: document('snapshot'),
  transfer: text => worked(() => parseTransfer(json(text))),
  look: text => worked(() => readLook(json(text), 'look')),
  ...Object.fromEntries((Object.keys(SIDECARS) as SidecarRole[]).map(role => [`sidecar-${role}`, sidecar(role)])),
};

const whole = sampleFiles(name => readFileSync(join(SAMPLE, name)));

/** True when the package of the sample figure opens with this file in the place of its own, or when she can wear this look. */
export function inPackage(contract: string, text: string): Promise<boolean> {
  return worked(async () => {
    const files = new Map(whole);
    if (contract === 'look') {
      const { manifest, sidecars: { body, outfits, physics } } = await opened(await sealed(files));
      const look = readLook(json(text), 'look');
      const chains = new Set(physics?.chains.map(({ id }) => id));
      const why = clash(look.garments, look.shape, new Map(outfits?.garments.map(one => [one.id, one])), body?.shapes ?? []);
      return why === null && look.rigId === manifest.rigId && Object.keys(look.springs).every(chain => chains.has(chain)) ? true : null;
    }
    files.set(contract === 'avatar' ? 'avatar.json' : `sidecars/${contract.replace('sidecar-', '')}.json`, bytesOf(json(text)));
    return opened(await sealed(files));
  });
}

interface Listed {
  readonly snapshot: string; readonly avatar: string; readonly scene: string;
  readonly poses: Readonly<Record<string, string>>; readonly clips: readonly string[]; readonly files: readonly WorldFile[];
}
/** True when nothing in the example world leads nowhere with this file in the place of its own. */
export function inWorld(contract: string, text: string): boolean {
  const open = (name: string): string => readFileSync(join(EXAMPLES, name), 'utf8');
  const read = <Kind extends keyof Documents>(kind: Kind, name: string): Documents[Kind] => {
    const found = readDocument(kind, bytes(kind === contract ? text : open(name)));
    if (found.state !== 'read') throw new Error(`${name} cannot be read.`);
    return found.value;
  };
  const { snapshot, avatar, scene, poses, clips, files } = JSON.parse(open('world.json')) as Listed;
  const world: World = {
    snapshot: read('snapshot', snapshot), avatar: read('avatar', avatar), scene: read('scene', scene), files,
    poses: new Map(Object.entries(poses).map(([id, name]) => [id, read('pose', name)])), clips: clips.map(name => read('clip', name)),
  };
  return brokenReferences(world).length === 0;
}
