// What a run stands for: which sources, packages, files and machine, and what came of it. Everything that is written lies in
// `artifacts/` of the repository, which git ignores, or where ARTIFACTS says. Nothing in it names a person, a computer or a folder.
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { cpus, homedir, loadavg, release, totalmem } from 'node:os';
import { createRequire } from 'node:module';
import { join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';

export const PACKAGE = resolve(import.meta.dirname, '..');
export const REPOSITORY = resolve(PACKAGE, '../..');
export const INTERFACE = join(REPOSITORY, 'companion-ui');
export const ARTIFACTS = resolve(process.env.ARTIFACTS ?? join(REPOSITORY, 'artifacts'));
export const requireThere = createRequire(join(INTERFACE, 'package.json'));
const SCHEMA = 'psfn.evidence/1';
/** Sources that decide how the engine behaves. */
const SOURCES = ['packages/embodiment', 'companion-ui'];
const LOCKS = ['package-lock.json', 'companion-ui/package-lock.json', 'packages/embodiment/desktop/Cargo.lock'];
const FIXTURES = ['sample/avatar.json', 'sample/figure.vrm', 'sample/sparse/avatar.json', 'sample/sparse/figure.vrm', 'peer/line.wav', 'peer/line.spoken.wav'];

/** What may become of a check or of everything together, the worst first. Only the last one is a success. */
export const STATES = ['failed', 'blocked', 'skipped', 'unsupported', 'pending-device', 'passed'];
/** A whole is only as good as its worst part. Nothing at all has not passed. */
export const worstOf = states => STATES.find(state => states.includes(state)) ?? 'skipped';

const run = promisify(execFile);
// Reading the state of a checkout must not write into it, because others may be at work there.
const git = async (...args) => (await run('git', ['--no-optional-locks', ...args], { cwd: REPOSITORY, maxBuffer: 1 << 28 })).stdout;
export const digestOf = file => new Promise((done, failed) => { const sum = createHash('sha256'); createReadStream(file).on('error', failed).on('data', part => sum.update(part)).on('end', () => { done(sum.digest('hex')); }); });
const digests = async (folder, files) => Object.fromEntries(await Promise.all(files.filter(file => existsSync(join(folder, file))).map(async file => [file, await digestOf(join(folder, file))])));

async function source() {
  const [commit, tree, status] = await Promise.all([git('rev-parse', 'HEAD'), git('rev-parse', 'HEAD^{tree}'), git('status', '--porcelain=v1', '--untracked-files=all')]);
  const changed = status.split('\n').filter(Boolean);
  const files = (await git('ls-files', '-co', '-z', '--exclude-standard', '--', ...SOURCES)).split('\0').filter(Boolean);
  const sum = createHash('sha256');
  for (const file of [...new Set(files)].sort()) if (statSync(join(REPOSITORY, file), { throwIfNoEntry: false })?.isFile()) sum.update(file).update(await digestOf(join(REPOSITORY, file)));
  // The commit says nothing about files that are not in it, so what was really there has a digest of its own.
  return { commit: commit.trim(), tree: tree.trim(), dirty: changed.length > 0, changedFiles: changed.length, sources: sum.digest('hex') };
}

/** What a result depends on. Called once at the start of a run: others may change the files while it goes on. */
export async function provenance() {
  const version = name => JSON.parse(readFileSync(join(INTERFACE, 'node_modules', name, 'package.json'), 'utf8')).version;
  return {
    began: new Date().toISOString(),
    source: await source(), locks: await digests(REPOSITORY, LOCKS), fixtures: await digests(PACKAGE, FIXTURES),
    device: { processor: cpus()[0]?.model ?? 'unknown', threads: cpus().length, memoryGiB: Math.round(totalmem() / 2 ** 30), system: `${process.platform} ${release()}`, load: Math.round(loadavg()[0] * 10) / 10 },
    runtime: { node: process.versions.node, ...Object.fromEntries(['three', '@pixiv/three-vrm', '@dimforge/rapier3d-compat', 'vitest', '@playwright/test'].map(name => [name, version(name)])) },
  };
}

/** A name for a run that sorts by time and that nobody else has. */
export const newRun = ({ began, source: { commit } }) => `${began.replaceAll(/[-:]|\.\d+/gu, '')}-${commit.slice(0, 8)}-${randomBytes(2).toString('hex')}`;
export const folderOf = (id, run) => { const folder = join(ARTIFACTS, id, run); mkdirSync(folder, { recursive: true }); return folder; };
/** How evidence speaks of a file: as seen from the evidence. */
export const from = (folder, file) => relative(folder, file).replaceAll('\\', '/');

export function writeEvidence(id, run, made, result) {
  const folder = folderOf(id, run);
  const text = JSON.stringify({ schema: SCHEMA, id, run, ended: new Date().toISOString(), ...made, ...result }, null, 1);
  // Messages of errors name files, and where these lie on this computer is nobody's business.
  writeFileSync(join(folder, 'evidence.json'), `${text.replaceAll(REPOSITORY, '<repository>').replaceAll(homedir(), '<home>')}\n`);
  return folder;
}
/** Every piece of evidence about something, the newest first. */
export function evidenceOf(id, root = ARTIFACTS) {
  const folder = join(root, id);
  if (!existsSync(folder)) return [];
  return readdirSync(folder).sort().reverse().map(run => join(folder, run, 'evidence.json')).filter(existsSync).map(file => JSON.parse(readFileSync(file, 'utf8'))).filter(({ schema }) => schema === SCHEMA);
}

const free = port => new Promise((done) => { const socket = createServer().once('error', () => { done(false); }).once('listening', () => { socket.close(() => { done(true); }); }).listen(port, '127.0.0.1'); });
/** Somebody else's page or service keeps its port. */
export async function freePort(first = 18470, last = 18499) {
  for (let port = first; port <= last; port += 1) if (await free(port)) return port;
  throw new Error(`No port from ${first} to ${last} is free.`);
}

/** Does all of it, and only so much at once. */
export async function inTurns(tasks, most) {
  const waiting = [...tasks];
  await Promise.all(Array.from({ length: Math.max(1, most) }, async () => { for (let task = waiting.shift(); task; task = waiting.shift()) await task(); }));
}

/** Rows as columns of even width. */
export function table(rows) {
  const widths = rows[0].map((_, column) => Math.max(...rows.map(row => String(row[column]).length)));
  return rows.map(row => row.map((cell, column) => String(cell).padEnd(widths[column])).join('  ').trimEnd()).join('\n');
}
