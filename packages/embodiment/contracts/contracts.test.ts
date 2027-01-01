import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { ControllerBridge } from '../../../companion-ui/src/lib/embodiment/actions/bridge.js';
import { FakePerformer } from '../../../companion-ui/src/lib/embodiment/actions/performer-fixture.js';
import { ActionScheduler } from '../../../companion-ui/src/lib/embodiment/actions/scheduler.js';
import { POSED } from '../../../companion-ui/src/lib/embodiment/reach/saved-pose.js';
import { CONTRACTS, textOf, type Contract } from './cases.js';
import { readSchemas, typesOf, type Schemas } from './generate.mjs';
import { inPackage, inWorld, READERS, type Place } from './readers.js';

const HERE = import.meta.dirname;
const SCHEMAS = readSchemas();
// Strict: a word that means nothing in a schema is an error. Nothing is ever loaded from elsewhere.
const ajv = new Ajv2020({ strict: true, allErrors: false });
for (const schema of Object.values(SCHEMAS)) ajv.addSchema(schema);
const schemaOf = ({ schema }: Contract): ValidateFunction => ajv.getSchema(schema)!;
const all = CONTRACTS.map(contract => [contract.name, contract] as const);

describe('the schemas', () => {
  it('are valid, closed, and need nothing from elsewhere', () => {
    expect(CONTRACTS.map(({ schema }) => schema).sort()).toEqual(Object.keys(SCHEMAS).filter(file => file !== 'common.schema.json').sort());
    const look = (file: string, at: unknown): void => {
      if (typeof at !== 'object' || at === null) return;
      const schema = at as Record<string, unknown>;
      if (typeof schema.$ref === 'string') expect(Object.keys(SCHEMAS)).toContain(schema.$ref.split('#')[0] || file);
      if (schema.type === 'object' && 'properties' in schema) expect(schema.additionalProperties, file).toBe(false);
      if (schema.type === 'object') expect(schema, file).toHaveProperty('additionalProperties');
      if (schema.type === 'array') expect(schema, file).toHaveProperty('maxItems');
      for (const one of Object.values(schema)) look(file, one);
    };
    for (const [file, schema] of Object.entries(SCHEMAS)) {
      expect(schema).toMatchObject({ $schema: 'https://json-schema.org/draft/2020-12/schema', $id: file });
      expect(ajv.validateSchema(schema), file).toBe(true);
      expect(ajv.getSchema(file), file).toBeTypeOf('function');
      look(file, schema);
    }
  });

  it('name every bone that a pose may turn', () => {
    expect((SCHEMAS['pose.schema.json']!.$defs as { bone: { enum: string[] } }).bone.enum).toEqual(POSED);
  });

  it('stay in the tests: nothing that runs in a page reads one', () => {
    const root = resolve(HERE, '../../..');
    const files = ['companion-ui/src', 'packages/embodiment/src', 'packages/embodiment/app/src'].flatMap(folder =>
      readdirSync(join(root, folder), { recursive: true, encoding: 'utf8' }).filter(file => /\.tsx?$/u.test(file)).map(file => join(root, folder, file)));
    expect(files.length).toBeGreaterThan(200);
    const loads = (file: string): string[] => ts.preProcessFile(readFileSync(file, 'utf8'), true, true).importedFiles.map(({ fileName }) => fileName);
    expect(files.filter(file => loads(file).some(name => /^ajv|\.schema\.json$|\/contracts\//u.test(name) && !name.includes('shared/contracts')))).toEqual([]);
    const { dependencies, devDependencies } = JSON.parse(readFileSync(join(root, 'companion-ui/package.json'), 'utf8')) as Record<string, Record<string, string>>;
    expect([dependencies!.ajv, devDependencies!.ajv]).toEqual([undefined, expect.stringMatching(/^\d+\.\d+\.\d+$/u)]);
  });
});

describe.each(all)('%s', (name, contract) => {
  const validate = schemaOf(contract);
  const reads = READERS[name]!;

  it('takes every example, by the schema and by the engine', async () => {
    expect(contract.examples.length).toBeGreaterThan(0);
    for (const { value, place } of contract.examples) {
      expect(validate(value), JSON.stringify(validate.errors)).toBe(true);
      expect(await reads(JSON.stringify(value), place), JSON.stringify(value).slice(0, 200)).toBe(true);
    }
  });

  it('has at least two cases that only who understands them can refuse', () => {
    expect(contract.refused.filter(({ by }) => by === 'meaning').length).toBeGreaterThanOrEqual(2);
    expect(contract.refused.filter(({ by }) => by === 'schema').length).toBeGreaterThanOrEqual(2);
  });

  it.each(contract.refused.map(one => [one.name, one] as const))('refuses %s', async (_, one) => {
    const { text, value, place } = textOf(contract, one);
    if (one.by !== 'text') expect(validate(value), `the schema: ${JSON.stringify(validate.errors)}`).toBe(one.by === 'meaning');
    // Alone it is right, so it has to be the company that is wrong; and with the example instead of it all is well.
    expect(await reads(text, place), 'the engine').toBe(one.within !== undefined);
    if (one.within === undefined) return;
    const among = one.within === 'package' ? inPackage : inWorld;
    expect(await among(name, text), one.within).toBe(false);
    const { text: right } = textOf(contract, { name: '', by: 'text', patch: [] });
    if (one.within === 'world' || name === 'look' || name.startsWith('sidecar-')) expect(await among(name, right), 'the example').toBe(true);
  });
});

/** Everything that is one step away from this: a field less or more, and each value in the place of every other. */
function* changed(value: unknown): Generator<unknown> {
  for (const wrong of [null, true, 0, -1, 0.5, 1e9, '', 'other', 'viewer', '__proto__', 'x\n', [], {}]) if (JSON.stringify(wrong) !== JSON.stringify(value)) yield wrong;
  if (Array.isArray(value)) {
    yield [...value as unknown[], value[0] ?? null];
    for (const [index, one] of (value as unknown[]).entries()) {
      yield value.filter((_, at) => at !== index);
      for (const next of changed(one)) yield value.map((other: unknown, at) => (at === index ? next : other));
    }
  } else if (typeof value === 'object' && value !== null) {
    yield { ...value, more: 1 };
    yield Object.fromEntries([...Object.entries(value), ['__proto__', {}]]);
    for (const [key, one] of Object.entries(value)) {
      const { [key]: _gone, ...rest } = value as Record<string, unknown>;
      yield rest;
      yield { ...rest, [`${key} `]: one };
      for (const next of changed(one)) yield { ...value, [key]: next };
    }
  }
}

type Schema = Readonly<Record<string, unknown>>;
/** The part of a schema that this stands for, and the file it is in. */
function meant(file: string, schema: Schema): readonly [string, Schema] {
  if (typeof schema.$ref !== 'string') return [file, schema];
  const [other, pointer = ''] = schema.$ref.split('#');
  const { $ref: _ref, ...beside } = schema;
  const [found, target] = meant(other || file, pointer.split('/').slice(1).reduce<unknown>((at, key) => (at as Record<string, unknown>)[key], SCHEMAS[other || file]) as Schema);
  return [found, { ...target, ...beside }];
}
/** Another one like it, as far as names and times tell them apart. */
function another(one: unknown, number: number): unknown {
  if (typeof one === 'string') return `x${number}`;
  if (typeof one !== 'object' || one === null || Array.isArray(one)) return one;
  const names: Record<string, unknown> = { id: `x${number}`, name: `x${number}`, path: `x${number}.glb`, tick: number, at: number, anchors: [] };
  return Object.fromEntries(Object.entries(one).map(([key, value]) => [key, typeof names[key] === typeof value && !(key === 'path' && !/glb$/u.test(String(value))) ? names[key] : value]));
}
const WIDTHS = [16, 17, 62, 63, 64, 65, 128, 129, 200, 201, 256, 257, 300, 301, 500, 501, 1000, 1001];
/** This with every number, text, list and table of names once as large and once as small as the schema allows, and one step beyond. */
function* stretched(file: string, schema: Schema, value: unknown): Generator<unknown> {
  const [here, rule] = meant(file, schema);
  if (Array.isArray(rule.oneOf)) {
    for (const one of rule.oneOf as Schema[]) if (ajv.compile(rebased(here, one))(value)) yield* stretched(here, one, value);
    return;
  }
  if (typeof value === 'number') {
    const step = rule.type === 'integer' ? 1 : 1e-3;
    if (typeof rule.maximum === 'number') yield* [rule.maximum, rule.maximum + step];
    if (typeof rule.minimum === 'number') yield* [rule.minimum, rule.minimum - step];
  } else if (typeof value === 'string' && !('const' in rule) && !('enum' in rule)) {
    // A sign beyond the first 65,536 is one letter to a person and to a schema, and two to JavaScript.
    const end = /(?:\/.*|\.\w+)$/u.exec(value)?.[0] ?? '';
    for (const width of WIDTHS) yield* ['a'.repeat(width), '\u{1F33F}'.repeat(width), 'a'.repeat(Math.max(1, width - end.length)) + end, 'a'.repeat(width) + end];
    yield* ['a/12345', `a${'/1'.repeat(16)}`, `a${'/1'.repeat(17)}`, 'A'.repeat(6400), 'A'.repeat(6404)];
    yield* [' a', 'a ', 'a b', 'a\u0085b', 'a\u2028b', '\ud800', '\u00a0', '\ufeff', '\u3000', '\u001c'];
  } else if (Array.isArray(value)) {
    for (const count of [rule.minItems, Number(rule.minItems) - 1, rule.maxItems, Number(rule.maxItems) + 1]) {
      if (typeof count === 'number' && count >= 0 && count <= 4097) yield Array.from({ length: count }, (_, at) => (at < value.length ? value[at] as unknown : another(value.at(-1) ?? 'x', at)));
    }
    for (const [at, one] of (value as unknown[]).entries()) {
      const inner = (rule.prefixItems as Schema[] | undefined)?.[at] ?? rule.items;
      for (const next of stretched(here, inner as Schema, one)) yield value.map((other: unknown, index) => (index === at ? next : other));
    }
  } else if (typeof value === 'object' && value !== null) {
    const { properties = {}, additionalProperties: others, maxProperties: most } = rule as { properties?: Record<string, Schema>; additionalProperties?: Schema | false; maxProperties?: number };
    const entries = Object.entries(value);
    if (most !== undefined) for (const count of [most, most + 1]) yield Object.fromEntries(Array.from({ length: count }, (_, at) => entries[at] ?? [`x${at}`, entries[0]?.[1] ?? 0.5]));
    for (const [key, one] of entries) {
      if (others && !(key in properties)) for (const width of WIDTHS) yield { ...value, ['a'.repeat(width)]: one };
      for (const next of stretched(here, properties[key] ?? (others as Schema), one)) yield { ...value, [key]: next };
    }
  }
}
/** One way out of several can be asked for alone when its references say which file they mean. */
function rebased(file: string, schema: Schema): Schema {
  return JSON.parse(JSON.stringify(schema, (key, one: unknown) => (key === '$ref' && typeof one === 'string' && one.startsWith('#') ? file + one : one))) as Schema;
}

interface Verdict { readonly schema: boolean; readonly meaning: string | null }
/** What the checker in Python says of each text. It shares nothing with the engine but the schemas. */
function independent(asked: readonly { readonly contract: string; readonly text: string; readonly place: Place }[]): readonly Verdict[] {
  return JSON.parse(execFileSync('python3', ['-I', join(HERE, 'check.py'), '--verdicts'], { input: JSON.stringify(asked), encoding: 'utf8', maxBuffer: 1 << 28 })) as Verdict[];
}

describe('three that read the same', () => {
  it('the schemas, the engine and the checker in Python agree about everything one step away from an example', async () => {
    let counted = 0;
    const rules = new Set<string>();
    for (const contract of CONTRACTS) {
      const validate = schemaOf(contract);
      const wrong = contract.examples.flatMap(({ value, place }) => [...changed(value)].map(one => ({ contract: contract.name, text: JSON.stringify(one), place })));
      // The lists of files of the sample are long and all alike.
      const few = <One>(all: readonly One[]): One[] => all.filter((_, index) => all.length < 12_000 || index % Math.ceil(all.length / 12_000) === 0);
      const ends = contract.examples.flatMap(({ value, place }) => [...stretched(contract.schema, SCHEMAS[contract.schema]!, value)].map(one => ({ contract: contract.name, text: JSON.stringify(one), place })));
      const asked = [...few(wrong), ...few(ends)];
      const verdicts = independent(asked);
      expect(verdicts.length).toBe(asked.length);
      for (const [index, { text, place }] of asked.entries()) {
        const { schema, meaning } = verdicts[index]!;
        const said = `${contract.name}: ${text.slice(0, 1500)}`;
        expect(validate(JSON.parse(text)), `schema, ${said}`).toBe(schema);
        // What the engine refuses and the schema does not is refused by a rule that the checker has a name for.
        expect(await READERS[contract.name]!(text, place), `engine, ${meaning ?? 'no rule'}, ${said}`).toBe(schema && meaning === null);
        if (schema && meaning !== null) rules.add(meaning);
      }
      counted += asked.length;
    }
    expect(counted).toBeGreaterThan(15_000);
    expect(rules.size).toBeGreaterThan(20);
  }, 240_000);

  it('the checker in Python comes to the same end about every example and every case', () => {
    expect(execFileSync('python3', ['-I', join(HERE, 'check.py')], { encoding: 'utf8' })).toMatch(/^\d+ examples and \d+ cases are as they should be\.\n$/u);
  });
});

it('hears from the engine only what the contract has', () => {
  const body = new FakePerformer();
  const scheduler = new ActionScheduler(body);
  const sent: string[] = [];
  let hear: (data: unknown) => void = () => undefined;
  let heard = 0;
  const bridge = new ControllerBridge(scheduler, { send: (text) => { sent.push(text); }, onMessage: (listener) => { hear = listener; }, onClose: () => undefined, close: () => undefined }, {
    token: 'one-use-only', now: () => 0, allows: { commands: true, text: true, contact: true }, speech: () => ({ receive: () => true }),
    touches: () => (heard > 3 ? [] : [{ source: 'userRight', region: 'hand', intensity: 0.5 }]),
  });
  const session = (JSON.parse(sent[0]!) as { session: string }).session;
  const say = (kind: string, given: object): void => { hear(JSON.stringify({ v: 1, session, seq: heard += 1, kind, body: given })); scheduler.step(); bridge.tend(); };
  for (const [kind, given] of [
    ['welcome', {}], ['command', { id: 'a', action: 'express', name: 'joy', weight: 1, durationMs: 50 }], ['command', { id: 'b', action: 'gesture', name: 'fly', hand: 'left' }],
    ['command', { id: 'c', action: 'say', text: 'Hello', mode: 'sound' }], ['command', { id: 'c' }], ['cancel', { id: 'c' }], ['command', { id: 'd', action: 'sit', target: 'stool' }], ['getState', {}],
  ] as const) say(kind, given);
  bridge.tell('Would you sit down?');
  bridge.allow('commands', false);
  say('command', { id: 'e', action: 'stand' });
  for (let step = 0; step < 300; step += 1) { scheduler.step(); bridge.tend(); }
  const validate = ajv.getSchema('from-runtime.schema.json')!;
  const kinds = new Set<string>();
  for (const [index, text] of sent.entries()) {
    const frame = JSON.parse(text) as { kind: string; body: { status?: string } };
    expect(validate(frame), text).toBe(true);
    expect(READERS['from-runtime']!(text, { session, seq: index + 1 }), text).toBe(true);
    kinds.add(frame.kind);
  }
  expect([...kinds].sort()).toEqual(['contact', 'hello', 'input', 'problem', 'ready', 'result', 'state']);
});

describe('the types', () => {
  const settings = ts.getParsedCommandLineOfConfigFile(resolve(HERE, '../tsconfig.json'), {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => undefined })!.options;
  const proof = join(HERE, 'same.ts');
  let before: ts.Program | undefined;
  /** What the compiler says about the proof when these files read differently. */
  function complaints(instead: Readonly<Record<string, string>> = {}): readonly string[] {
    const host = ts.createCompilerHost(settings);
    const open = host.getSourceFile.bind(host);
    host.getSourceFile = (file, options, ...rest) => (Object.hasOwn(instead, resolve(file)) ? ts.createSourceFile(file, instead[resolve(file)]!, options) : before?.getSourceFile(file) ?? open(file, options, ...rest));
    const program = ts.createProgram([proof], settings, host, before);
    before ??= program;
    return program.getSemanticDiagnostics(program.getSourceFile(proof)).map(({ messageText }) => ts.flattenDiagnosticMessageText(messageText, ' '));
  }
  const ENGINE = resolve(HERE, '../../../companion-ui/src/lib/embodiment');
  const fromSchemas = (schemas: Schemas): Record<string, string> => ({ [join(HERE, 'types.ts')]: typesOf(schemas) });

  it('follow from the schemas, and are those that the engine is written with', () => {
    expect(readFileSync(join(HERE, 'types.ts'), 'utf8')).toBe(typesOf(SCHEMAS));
    expect(complaints()).toEqual([]);
  });

  it('stop fitting when any list of words in a schema loses one', () => {
    const lists: string[] = [];
    const visit = (at: unknown, path: string): void => {
      if (typeof at !== 'object' || at === null) return;
      if (Array.isArray((at as { enum?: unknown }).enum)) lists.push(path);
      for (const [key, one] of Object.entries(at)) visit(one, `${path}/${key}`);
    };
    for (const [file, schema] of Object.entries(SCHEMAS)) visit(schema, file);
    expect(lists.length).toBeGreaterThan(25);
    for (const path of lists) {
      const less = structuredClone(SCHEMAS);
      const list = path.split('/').reduce<unknown>((at, key) => (at as Record<string, unknown>)[key], less) as { enum: string[] };
      list.enum.pop();
      expect(complaints(fromSchemas(less)).length, path).toBeGreaterThan(0);
    }
  }, 240_000);

  it('stop fitting when the schemas get a field that the engine does not know, even one that may be missing', () => {
    const more = structuredClone(SCHEMAS);
    (more['scene.schema.json']!.properties as Record<string, unknown>).weather = { type: 'string' };
    expect(complaints(fromSchemas(more))).toHaveLength(1);
  });

  it.each([
    ['sidecars/formats.ts', "'outer', 'top'", "'outer', 'belt', 'top'"],
    ['actions/catalog.ts', "'base', 'gaze'", "'base', 'tail', 'gaze'"],
    ['actions/catalog.ts', "'timeout' | ", ''],
    ['world/scene.ts', "'grip', 'focus'", "'grip'"],
    ['documents/snapshot.ts', "['standing', 'seated']", "['standing', 'seated', 'lying']"],
    ['documents/clip.ts', 'readonly focus?: string;', 'readonly focus: string;'],
    ['actions/messages.ts', "reason: 'invalid' | 'denied'", "reason: 'invalid'"],
  ])('stop fitting when %s has other words: %s', (file, words, others) => {
    const path = join(ENGINE, file);
    const source = readFileSync(path, 'utf8');
    expect(source).toContain(words);
    expect(complaints({ [path]: source.replace(words, others) }).length).toBeGreaterThan(0);
  });
});

it('the checker in Python sees when an example or a case is not what it says', () => {
  const folder = mkdtempSync(join(tmpdir(), 'contracts-'));
  const run = (file: string, change: (value: Record<string, unknown>) => void): string => {
    const value = JSON.parse(readFileSync(join(HERE, file), 'utf8')) as Record<string, unknown>;
    change(value);
    const path = join(folder, 'changed.json');
    writeFileSync(path, JSON.stringify(value));
    try { return execFileSync('python3', ['-I', join(HERE, 'check.py'), '--instead', file, path], { encoding: 'utf8', stdio: 'pipe' }); } catch (error) { return (error as { stdout: string }).stdout; }
  };
  expect(run('examples/scene.json', (scene) => { scene.size = [6, 0]; })).toContain('examples/scene.json');
  expect(run('cases/scene.json', (cases) => { (cases.refused as { patch: unknown }[])[0]!.patch = []; })).toContain('a field that nobody knows');
  expect(run('schemas/scene.schema.json', (schema) => { schema.maxPropertys = 3; })).toContain('maxPropertys');
});
