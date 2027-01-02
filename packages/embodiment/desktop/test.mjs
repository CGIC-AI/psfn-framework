// Installs the packages that `npm run desktop:build` has made last, and uses the program as a person does: on X11 and on
// Wayland, in containers that have no network. See `tests/journeys.mjs` for what is done.
//
//   npm run desktop:test                two containers at once, drawn in software
//   npm run desktop:test -- --graphics  also with one graphics card, which CARD hands to the container in words of docker, such as
//                                       CARD="--gpus device=0 -e NVIDIA_DRIVER_CAPABILITIES=all --device /dev/dri/renderDN"
//                                       Who shares the card with others names a file in CARD_LOCK, and waits for his turn there
//   npm run desktop:test -- --fedora    also installs the .rpm on a fresh Fedora, which fetches what it needs
//   npm run desktop:test -- --only keep only the journeys with this in their name
//
// Pictures, logs and evidence lie in `artifacts/desktop/<run>/`.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { ARTIFACTS, evidenceOf, folderOf, inTurns, newRun, PACKAGE, provenance, table, worstOf, writeEvidence } from '../proof/evidence.mjs';
import { image, PERSON } from './container.mjs';

const AT_ONCE = 2;
const FEDORA = 'fedora:43';
const { values: { graphics, fedora, only } } = parseArgs({ options: { graphics: { type: 'boolean' }, fedora: { type: 'boolean' }, only: { type: 'string' } } });

const [built] = evidenceOf('desktop-build').filter(({ outcome }) => outcome === 'passed');
const ending = end => built?.packages.find(({ file }) => file.endsWith(end))?.file;
if (!ending('.deb')) throw new Error('There is no package for Linux yet. Run `npm run desktop:build` first.');
const packages = join(ARTIFACTS, 'desktop-build', built.run);
const made = { ...await provenance() };
if (made.source.sources !== built.source.sources) console.log('The sources have changed since the package was built. What is shown here counts for the sources from before.');
made.source = built.source;
const run = newRun(made);
const folder = folderOf('desktop', run);

const { CARD = '', CARD_LOCK } = process.env;
if (graphics && !CARD) throw new Error('Which graphics card? Say it in CARD, for example CARD="--device /dev/dri/renderDN".');
/** Installs as the one who may, and then goes on as somebody who may not, with a home that was never used. */
const inside = (install, program, words) => `set -e
${install}
card=$(stat -c %g /dev/dri/render* 2>/dev/null | sort -u | paste -sd,)
mkdir -m 700 /home/person && chown ${PERSON.join(':')} /home/person /results && cd /home/person
exec setpriv --reuid ${PERSON[0]} --regid ${PERSON[1]} --groups "\${card:-65534}" env HOME=/home/person PROGRAM=${program} dbus-run-session node /tests/journeys.mjs ${words}`;

const installed = (journey, screen, drawing = 'software') => ({
  name: `${journey}-${screen}-${drawing}`, drawing, options: drawing === 'graphics' ? CARD.split(' ').filter(Boolean) : [],
  script: inside(`dpkg -i "/packages/${ending('.deb')}"`, '/usr/bin/embodiment-desktop', `${journey} ${screen} ${drawing}`),
});
const legs = [
  ...['x11', 'wayland'].flatMap(screen => ['show', 'keep', 'pick'].map(journey => installed(journey, screen))),
  ...graphics ? ['x11', 'wayland'].map(screen => installed('show', screen, 'graphics')) : [],
  { name: 'start-x11-appimage', options: ['-e', 'APPIMAGE_EXTRACT_AND_RUN=1'], script: inside('true', `"/packages/${ending('.AppImage')}"`, 'start x11 software') },
].filter(({ name }) => !only || name.includes(only));

/** Starts a container, keeps what it says, and gives back how it ended. */
const start = (at, args, lock) => new Promise((done) => {
  const said = [];
  const [command, ...words] = [...lock ? ['flock', lock] : [], 'docker', 'run', '--rm', '--init', ...args];
  const child = spawn(command, words, { stdio: ['ignore', 'pipe', 'pipe'] });
  for (const stream of [child.stdout, child.stderr]) stream.on('data', part => said.push(part));
  child.once('close', (code) => { writeFileSync(join(at, 'run.log'), Buffer.concat(said)); done(code); });
});
const results = new Map();
const where = image();
const walk = ({ name, drawing, options, script }) => async () => {
  const at = join(folder, name);
  mkdirSync(at);
  const code = await start(at, [
    '--network', 'none', '--shm-size', '1g', ...options, '-e', 'RESULTS=/results', '-e', 'FIGURE=/figure/figure.vrm', '-v', `${at}:/results`, '-v', `${packages}:/packages:ro`,
    '-v', `${join(import.meta.dirname, 'tests')}:/tests:ro`, '-v', `${join(PACKAGE, 'sample/sparse')}:/figure:ro`, where, 'timeout', '240', 'bash', '-c', script,
  ], drawing === 'graphics' && CARD_LOCK);
  const file = join(at, 'result.json');
  const result = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { checks: [{ name: 'it starts', result: 'fail', found: 'See run.log.' }] };
  results.set(name, { code, ...result });
  console.log(`${code === 0 ? 'ok' : 'NO'}  ${name}  ${result.seconds ?? 0} s`);
};
await inTurns(legs.filter(({ drawing }) => drawing !== 'graphics').map(walk), AT_ONCE);
// One after the other, because a card has only so much room.
await inTurns(legs.filter(({ drawing }) => drawing === 'graphics').map(walk), 1);
if (fedora) {
  const at = join(folder, 'install-fedora');
  mkdirSync(at);
  const began = Date.now();
  const code = await start(at, ['-v', `${packages}:/packages:ro`, FEDORA, 'bash', '-c', `dnf install -y "/packages/${ending('.rpm')}" && ! ldd /usr/bin/embodiment-desktop | grep 'not found' && rpm -q "$(rpm -qp /packages/*.rpm)" webkit2gtk4.1 && cat /etc/fedora-release`]);
  results.set('install-fedora', { code, screen: 'none', drawing: 'none', seconds: Math.round((Date.now() - began) / 1000), checks: [{ name: 'the .rpm installs on Fedora, and finds all of its libraries', result: code === 0 ? 'pass' : 'fail', ms: Date.now() - began }] });
  console.log(`${code === 0 ? 'ok' : 'NO'}  install-fedora`);
}

const checks = [...results].flatMap(([leg, { checks: done, code }]) => [
  ...done.map(({ name, result, ...rest }) => ({ name, leg, outcome: result === 'pass' ? 'passed' : 'failed', ...rest })),
  ...code !== 0 && done.every(({ result }) => result === 'pass') ? [{ name: 'it ends in time', leg, outcome: 'failed' }] : [],
]);
const outcome = worstOf(checks.map(one => one.outcome));
const systems = Object.fromEntries([...results].map(([leg, { system, drawnWith, namedToThePage, picturesASecond, heavyPictureMs, seconds }]) => [leg, { seconds, namedToThePage, picturesASecond, heavyPictureMs, drawnWith, system }]));
writeEvidence('desktop', run, made, {
  title: 'The packed program on Linux', outcome, partial: only !== undefined, packages: built.packages, packagedBy: `../../desktop-build/${built.run}/evidence.json`, checks, systems,
  open: [
    ...graphics ? [] : ['skipped: with a graphics card. Run it with --graphics'], ...fedora ? [] : ['skipped: the .rpm on Fedora. Run it with --fedora'],
    'pending-device: a screen with a person before it', 'pending-device: Windows with WebView2', 'pending-device: macOS with WKWebView',
  ],
});
console.log(table([['where', 'pictures a second', 'drawn by'], ...[...results].filter(([, { drawnWith }]) => drawnWith).map(([leg, { picturesASecond, drawnWith, system }]) => [leg, picturesASecond ?? '-', drawnWith.softwareThreads > 0 ? system.renderers.at(-1) : system.renderers[0]])]));
console.log(`${outcome}: artifacts/desktop/${run}`);
process.exitCode = outcome === 'passed' ? 0 : 1;
