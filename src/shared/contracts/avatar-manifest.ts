import { assertNoUnknownKeys, isBoundedString, isRecord } from '../utils/types.js';
import {
  AVATAR_LABEL,
  EMBODIMENT_EXPRESSIONS,
  EMBODIMENT_GESTURES,
  type EmbodimentExpression,
  type EmbodimentGesture,
} from './embodiment-action.js';

/**
 * The files her body is drawn from (bead psfn-framework-h4fp.19). They are
 * private. The operator puts them into the folder `avatar` of her companion
 * data and lists them in its `manifest.json`. A screen gets that list without
 * the file names and asks for each file by its hash.
 *
 * The browser imports this file too, so it must stay free of server modules.
 */

const SCHEMA = 'psfn.avatar/1';
const LARGEST_FILE_BYTES = 64 * 1024 * 1024;
/** Nobody reads a larger `manifest.json`. */
export const AVATAR_MANIFEST_BYTES = 256 * 1024;
const DEVICE_CLASSES = ['desktop', 'phone'] as const;
const MOTION_KINDS = ['idle', 'listening', 'thinking', 'talking', 'mood', 'gesture'] as const;

/** `<prefix><companion id>` is the base path of one companion. */
export const COMPANION_BASE_PREFIX = '/v1/companions/';

export function avatarManifestPath(companionId: string): string {
  return `${COMPANION_BASE_PREFIX}${companionId}/avatar/manifest.json`;
}

export function avatarFilePath(companionId: string, sha256: string): string {
  return `${COMPANION_BASE_PREFIX}${companionId}/avatar/files/${sha256}`;
}

interface AvatarFile {
  id: string;
  /** Lowercase hex. It names the file in its URL. */
  sha256: string;
  bytes: number;
}

interface AvatarModel extends AvatarFile {
  /** A dressed variant of the same rig, for this device class. */
  outfit?: string;
  deviceClass: typeof DEVICE_CLASSES[number];
  /** Name of a material in the model -> the role it plays. */
  materialRoles: Readonly<Record<string, string>>;
}

export interface AvatarMotion extends AvatarFile {
  kind: typeof MOTION_KINDS[number];
  /** Always there for `mood`. */
  expression?: EmbodimentExpression;
  /** Always there for `gesture`. */
  gesture?: EmbodimentGesture;
  loop: boolean;
}

/** What a screen receives. */
export interface AvatarManifest {
  schema: typeof SCHEMA;
  name: string;
  models: AvatarModel[];
  motions: AvatarMotion[];
}

/** The operator's manifest, split into what a screen may see and what stays in the gateway. */
export interface OperatorAvatarManifest {
  manifest: AvatarManifest;
  /** By sha256. */
  files: ReadonlyMap<string, Readonly<{ id: string; file: string; bytes: number }>>;
}

const SHA256 = /^[0-9a-f]{64}$/u;
/**
 * A plain name below the folder: no `..`, no hidden file, no backslash. The
 * endings are the binary glTF files a screen can load. Anything else, a web
 * page above all, must not come from the gateway's own origin.
 */
const FILE = /^(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*\.(?:glb|vrm|vrma)$/u;

function check(holds: boolean, field: string, rule: string): asserts holds {
  if (!holds) throw new Error(`avatar manifest: ${field} ${rule}`);
}

function label(value: unknown, field: string): string {
  check(typeof value === 'string' && AVATAR_LABEL.test(value), field, 'must be a short lowercase name');
  return value;
}

function word<const Word extends string>(value: unknown, field: string, words: readonly Word[]): Word {
  check(words.includes(value as Word), field, `must be one of ${words.join(', ')}`);
  return value as Word;
}

function materialRoles(value: unknown, field: string): Record<string, string> {
  check(isRecord(value), field, 'must be an object');
  return Object.fromEntries(Object.entries(value).map(([material, role]) => {
    check(isBoundedString(material, 200), field, 'needs a name for every material');
    return [material, label(role, `a role in ${field}`)];
  }));
}

function outfit(value: unknown, field: string): { outfit?: string } {
  if (value === undefined) return {};
  check(isBoundedString(value, 48) && value === value.trim() && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value),
    field, 'must be a single line of up to 48 characters');
  return { outfit: value };
}

/**
 * Reads the operator's `manifest.json`. What a screen receives has no `file`
 * names and is refused here; the gateway has checked it already. Throws on
 * anything outside the contract. The message names the field, never its value.
 */
export function parseAvatarManifest(value: unknown): OperatorAvatarManifest {
  const files = new Map<string, { id: string; file: string; bytes: number }>();

  /** What models and motions have in common. */
  const entriesOf = (list: unknown, field: string, ownKeys: readonly string[]) => {
    check(Array.isArray(list), field, 'must be a list');
    const ids = new Set<string>();
    return list.map((entry: unknown, index) => {
      const at = `${field}[${index}]`;
      check(isRecord(entry), at, 'must be an object');
      assertNoUnknownKeys(entry, ['id', 'file', 'sha256', 'bytes', ...ownKeys], at, { errorPrefix: 'avatar manifest' });
      const id = label(entry.id, `${at}.id`);
      check(!ids.has(id), `${at}.id`, 'is used twice');
      ids.add(id);
      const { file, sha256, bytes } = entry;
      check(isBoundedString(file, 200) && FILE.test(file), `${at}.file`,
        'must be a plain relative name that ends in .glb, .vrm or .vrma');
      check(typeof sha256 === 'string' && SHA256.test(sha256), `${at}.sha256`, 'must be 64 lowercase hex digits');
      check(typeof bytes === 'number' && Number.isInteger(bytes) && bytes > 0 && bytes <= LARGEST_FILE_BYTES,
        `${at}.bytes`, 'must be a whole number from 1 to 64 MiB');
      const known = files.get(sha256);
      check(!known || (known.file === file && known.bytes === bytes), at, 'gives one hash to two files');
      if (!known) files.set(sha256, { id, file, bytes });
      return { entry, at, shared: { id, sha256, bytes } };
    });
  };

  check(isRecord(value), 'manifest.json', 'must hold an object');
  check(value.schema === SCHEMA, 'schema', `must be ${SCHEMA}`);
  assertNoUnknownKeys(value, ['schema', 'name', 'models', 'motions'], 'manifest.json', { errorPrefix: 'avatar manifest' });
  check(isBoundedString(value.name, 200), 'name', 'must be a text of up to 200 characters');
  const manifest: AvatarManifest = {
    schema: SCHEMA,
    name: value.name,
    models: entriesOf(value.models, 'models', ['deviceClass', 'materialRoles', 'outfit']).map(({ entry, at, shared }) => ({
      ...shared,
      ...outfit(entry.outfit, `${at}.outfit`),
      deviceClass: word(entry.deviceClass, `${at}.deviceClass`, DEVICE_CLASSES),
      materialRoles: materialRoles(entry.materialRoles, `${at}.materialRoles`),
    })),
    motions: entriesOf(value.motions, 'motions', ['kind', 'expression', 'gesture', 'loop']).map(({ entry, at, shared }) => {
      const kind = word(entry.kind, `${at}.kind`, MOTION_KINDS);
      check(typeof entry.loop === 'boolean', `${at}.loop`, 'must be true or false');
      return {
        ...shared,
        kind,
        ...(kind === 'mood' || entry.expression !== undefined
          ? { expression: word(entry.expression, `${at}.expression`, EMBODIMENT_EXPRESSIONS) }
          : {}),
        ...(kind === 'gesture' || entry.gesture !== undefined
          ? { gesture: word(entry.gesture, `${at}.gesture`, EMBODIMENT_GESTURES) }
          : {}),
        loop: entry.loop,
      };
    }),
  };
  return { manifest, files };
}
