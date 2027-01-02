/*
 * What a person does with the packaged program, on a screen in a container without a network. `../test.mjs` starts it:
 * node journeys.mjs <journey> <x11|wayland> <software|graphics>. Writes into $RESULTS what was checked and how it looked.
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { openProgram, sleep, startDriver, until } from './driver.mjs';
import { closeWindow, drawnWith, key, photograph, pressAt, pressClose, processes, START, startAgain, startScreen, system, type, windowBox } from './screen.mjs';

const [name, screen, drawing] = process.argv.slice(2);
const { HOME, RESULTS } = process.env;
const FIGURE = process.env.FIGURE;
const DOWNLOADS = `${HOME}/Downloads`;

const STATUS = "//*[@aria-label='Save status']";
const SAVED = `${STATUS}[text()='Saved']`;
const button = label => `//button[starts-with(normalize-space(.),'${label}') or starts-with(@aria-label,'${label}')]`;
const mode = label => `//nav[@aria-label='Modes']//button[contains(.,'${label}')]`;
const garment = label => `//aside//label[normalize-space(.)='${label}']`;
const PREVIEW = "//section[@aria-label='Preview']";
const KEEP = `${PREVIEW}//button[contains(@class,'main')]`;
const IMPORT = "//input[@type='file' and @aria-label='Import a figure']";

const checks = [];
const measured = {};
async function check(what, task) {
  const began = Date.now();
  try {
    const found = await task();
    checks.push({ name: what, result: 'pass', ms: Date.now() - began, ...found !== undefined && { found } });
    console.log(`  ok  ${what}`);
  } catch (error) {
    checks.push({ name: what, result: 'fail', ms: Date.now() - began, found: error.message });
    console.log(`  NO  ${what}: ${error.message}`);
    try { photograph(`${RESULTS}/failed-${checks.length}.png`); } catch { /* There may be no screen yet. */ }
    throw error;
  }
}
const claim = (holds, found) => { if (!holds) throw new Error(`Found ${JSON.stringify(found)}.`); return found; };

/** A picture with somebody in a room has many colours that differ much. A black or plain one has not. */
function looksDrawn(file) {
  const [colours, spread] = execFileSync('convert', [file, '-crop', '900x720+20+70', '+repage', '-format', '%k %[fx:standard_deviation]', 'info:'], { encoding: 'utf8' }).split(' ').map(Number);
  return claim(colours > 3000 && spread > 0.1, { colours, spread: Number(spread.toFixed(3)) });
}
const picture = async (program, file) => { await program.picture(`${RESULTS}/${file}.png`); return looksDrawn(`${RESULTS}/${file}.png`); };
const sum = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const notices = program => program.run(() => document.querySelector('.notices').innerText.trim());

/** What the newest save of the sample names, by digest, and what the figure wears. */
const newestSave = program => program.run(async () => {
  const done = request => new Promise((resolve, reject) => { request.onsuccess = () => { resolve(request.result); }; request.onerror = () => { reject(request.error); }; });
  const database = await done(indexedDB.open('psfn-worlds'));
  const from = database.transaction(['revisions', 'documents']);
  const all = await done(from.objectStore('revisions').getAll());
  const newest = all.filter(({ world }) => world === 'Sample').reduce((a, b) => (a.revision > b.revision ? a : b));
  const snapshot = JSON.parse(new TextDecoder().decode(await done(from.objectStore('documents').get(newest.snapshot))));
  database.close();
  return { documents: newest.documents.map(({ kind, id, sha256 }) => `${kind} ${id} ${sha256}`).sort(), files: newest.files.length, garments: snapshot.garments };
});

async function trySample(program) {
  await program.press(button('Try the sample'));
  await program.sees(SAVED, 60_000);
}
async function resume(program) {
  await program.press(button('Resume'));
  await program.sees(SAVED, 60_000);
}
/** Goes to a panel. Whoever presses the one that is open closes it. */
async function goTo(program, label) {
  if (await program.run(wanted => ![...document.querySelectorAll('nav[aria-label="Modes"] [aria-pressed="true"]')].some(one => one.innerText.trim() === wanted), label)) await program.press(mode(label));
}
async function wear(program, label) {
  await goTo(program, 'Look');
  const before = await program.run(() => document.querySelector('.toolbar [aria-label^="Undo"]').ariaLabel);
  await program.press(garment(label));
  await until(`an edit after ${label}`, async () => await program.run(() => document.querySelector('.toolbar [aria-label^="Undo"]').ariaLabel) !== before);
}
const wears = (program, label) => program.run(wanted => [...document.querySelectorAll('aside label')].some(one => one.innerText.trim() === wanted && one.querySelector('input')?.checked), label);

const picturesASecond = () => new Promise((done) => {
  const began = performance.now();
  let count = 0;
  const next = () => { count += 1; const ms = performance.now() - began; if (ms > 4000) done(Math.round(count * 10_000 / ms) / 10); else requestAnimationFrame(next); };
  requestAnimationFrame(next);
});
/** What WebKit tells a page, which is the same on every computer. */
const rendererName = () => {
  const gl = document.createElement('canvas').getContext('webgl2');
  const name = gl.getParameter(gl.getExtension('WEBGL_debug_renderer_info')?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER);
  gl.getExtension('WEBGL_lose_context').loseContext();
  return name;
};
/** How long one picture takes that is easy for a graphics card and hard for a processor. */
const heavyPictureMs = () => {
  const gl = Object.assign(document.createElement('canvas'), { width: 1024, height: 1024 }).getContext('webgl2');
  const program = gl.createProgram();
  for (const [kind, source] of [
    [gl.VERTEX_SHADER, '#version 300 es\nvoid main(){gl_Position=vec4(vec2(gl_VertexID%2,gl_VertexID/2)*4.-1.,0,1);}'],
    [gl.FRAGMENT_SHADER, '#version 300 es\nprecision highp float;out vec4 c;void main(){vec2 z=gl_FragCoord.xy/1024.;for(int i=0;i<400;i++)z=sin(z*1.7+z.yx);c=vec4(z,0,1);}'],
  ]) { const shader = gl.createShader(kind); gl.shaderSource(shader, source); gl.compileShader(shader); gl.attachShader(program, shader); }
  gl.linkProgram(program);
  gl.useProgram(program);
  const draw = () => { const began = performance.now(); gl.drawArrays(gl.TRIANGLES, 0, 3); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4)); return performance.now() - began; };
  draw();
  const times = Array.from({ length: 5 }, draw).sort((a, b) => a - b);
  gl.getExtension('WEBGL_lose_context').loseContext();
  return Math.round(times[2] * 10) / 10;
};

const journeys = {
  /** Only whether it starts and draws, for a package that brings the same program in another way. */
  async start(program) {
    await check('the sample comes without a network', () => trySample(program));
    await sleep(2000);
    await check('the figure stands in the furnished room', () => picture(program, 'room'));
    measured.drawnWith = drawnWith();
    return program;
  },

  /** Starts, draws, takes files in and gives them out, and survives the loss of the graphics card. */
  async show(program) {
    await check('the page comes out of the program and is a safe place', () => program.run(() => [location.href, isSecureContext, innerWidth]).then(found => claim(found[0] === 'tauri://localhost/' && found[1], found)));
    await check('the page can call nothing of the computer', async () => {
      const answers = await program.run(async () => Promise.all([
        'plugin:fs|read_file', 'plugin:fs|write_file', 'plugin:shell|open', 'plugin:dialog|open', 'plugin:window|close', 'plugin:event|listen', 'plugin:webview|create_webview', 'plugin:app|version', 'save',
      ].map(async (command) => {
        const answer = await Promise.race([
          window.__TAURI_INTERNALS__.invoke(command, {}).then(() => 'answered', String), new Promise((done) => { setTimeout(() => { done('silent'); }, 3000); }),
        ]);
        return [command, answer];
      })));
      return claim(answers.every(([, answer]) => /not allowed|not found/u.test(answer)), answers.length);
    });
    await check('the page cannot leave the program', async () => {
      await program.run(() => { location.href = 'https://example.org/'; });
      await sleep(500);
      return claim(await program.run(() => location.href) === 'tauri://localhost/');
    });
    await check('the sample comes without a network', () => trySample(program));
    await sleep(2000);
    await check('the figure stands in the furnished room', () => picture(program, 'room'));
    measured.drawnWith = drawnWith();
    Object.assign(measured, { namedToThePage: await program.run(rendererName), picturesASecond: await program.run(picturesASecond), heavyPictureMs: await program.run(heavyPictureMs) });
    if (drawing === 'graphics') await check('a graphics card draws, and not the processor', () => {
      const { softwareThreads, devices } = measured.drawnWith;
      // Each card has one device of each kind. Who has lent one card has not lent the others.
      const ofAKind = kind => devices.filter(one => kind.test(one)).length;
      return claim(softwareThreads === 0 && devices.length > 0 && ofAKind(/\/renderD\d+$/u) <= 1 && ofAKind(/\/nvidia\d+$/u) <= 1, measured.drawnWith);
    });
    await check('a file that is chosen becomes a preview, and goes again', async () => {
      await program.press(button('Worlds'));
      await program.write(`//dialog${IMPORT}`, FIGURE);
      await program.sees(KEEP, 60_000);
      await program.press(`${PREVIEW}//button[normalize-space(.)='Take back']`);
      await program.sees(SAVED, 60_000);
    });
    await check('two exports land in the folder for downloads, beside each other', async () => {
      const exported = async () => {
        await program.press(button('Worlds'));
        await program.press("//button[@aria-label='Export Sample']");
        await until('the message about the export', async () => (await notices(program)).includes('in your downloads'));
      };
      const first = `${DOWNLOADS}/Sample.zip`;
      await exported();
      await until('the first file', () => existsSync(first) && readdirSync(DOWNLOADS).length === 1);
      await sleep(1000);
      const before = sum(first);
      await exported();
      await until('the second file', () => existsSync(`${DOWNLOADS}/Sample (2).zip`));
      await sleep(1000);
      return claim(sum(first) === before && readdirSync(DOWNLOADS).length === 2, readdirSync(DOWNLOADS));
    });
    await check('an exported world can be read again', async () => {
      await program.press(button('Worlds'));
      await program.write("//dialog//input[@type='file' and @aria-label='Import a world']", `${DOWNLOADS}/Sample.zip`);
      await program.sees("//section[@aria-label='What is in this world']", 30_000);
      await program.press(button('Discard'));
      await program.press("//dialog//button[@aria-label='Close']");
    });
    await check('the picture comes back when the graphics card does', async () => {
      const during = await program.run(async () => {
        const card = document.querySelector('canvas').getContext('webgl2').getExtension('WEBGL_lose_context');
        card.loseContext();
        await new Promise((done) => { setTimeout(done, 800); });
        const text = document.querySelector('.notices').innerText;
        card.restoreContext();
        return text;
      });
      claim(during.includes('graphics card'), during);
      await until('the message to go', async () => await notices(program) === '');
      await sleep(1500);
      return picture(program, 'after-loss');
    });
    await check('a picture that is gone for good is started again with a button', async () => {
      await program.run(() => { document.querySelector('canvas').getContext('webgl2').getExtension('WEBGL_lose_context').loseContext(); });
      await program.press(button('Start the picture again'));
      await until('the message to go', async () => !(await notices(program)).includes('Start the picture again'));
      await until('the wait to end', () => program.run(() => document.querySelector('.waiting[data-on]') === null));
      await sleep(1500);
      return picture(program, 'after-restart');
    });
    return program;
  },

  /** Edits, closes, starts again. */
  async keep(first) {
    let program = first;
    await trySample(program);
    await check('clothes and furniture are changed and saved', async () => {
      await wear(program, 'Jacket');
      await goTo(program, 'Room');
      await program.press("//aside//button[normalize-space(.)='Seat']");
      await program.sees(`${button('Undo Add seat')}[not(@disabled)]`);
      await program.sees(SAVED);
      await picture(program, 'edited');
      return newestSave(program);
    });
    await check('whoever starts it again gets the window that is there', async () => {
      const again = startAgain();
      const code = await new Promise((done) => { again.on('exit', done); setTimeout(() => { done('still running'); }, 15_000); });
      return claim(code === 0 && processes('embodiment-desktop').length === 1, code);
    });
    await check('a second one on a system without a message bus harms no save', async () => {
      const before = await newestSave(program);
      const other = startAgain({ DBUS_SESSION_BUS_ADDRESS: 'unix:path=/nowhere' });
      await until('two of them', () => processes('WebKitWebProcess').length === 2);
      await sleep(3000);
      other.kill();
      await until('one of them', () => processes('WebKitWebProcess').length === 1);
      claim(JSON.stringify(await newestSave(program)) === JSON.stringify(before));
      await wear(program, 'Dungarees');
      await program.sees(SAVED);
    });
    await check('what was changed a moment before the window closes is saved', async () => {
      await wear(program, 'Nothing');
      claim(await program.text(STATUS) !== 'Saved', 'It was saved already.');
      return claim(await closeWindow(screen).then(end => end.code === 0 && end));
    });
    await program.end();
    let before;
    await check('the world is as it was left', async () => {
      program = await openProgram(START);
      await resume(program);
      await goTo(program, 'Look');
      await until('the dungarees', () => wears(program, 'Dungarees'));
      claim(!await wears(program, 'Jacket'), 'The jacket is back.');
      await goTo(program, 'Room');
      await program.sees("//*[@aria-label='Things']//button[starts-with(normalize-space(.),'Seat')]");
      before = await newestSave(program);
      await goTo(program, 'Interact');
      await sleep(1500);
      await picture(program, 'again');
      return before;
    });
    await check('closing without a change keeps it the same', async () => {
      await closeWindow(screen);
      await program.end();
      program = await openProgram(START);
      await program.sees(button('Resume'));
      const after = await newestSave(program);
      return claim(JSON.stringify(after) === JSON.stringify(before), after);
    });
    return program;
  },

  /** Chooses a file in the window that the system has for that, which WebDriver cannot reach: with pointer and keyboard. */
  async pick(program) {
    const at = {};
    // Where things are is asked first. Afterwards nobody but the person looks at the window.
    at.import = await program.middle("//label[.//input[@aria-label='Import a figure']]");
    await program.write(IMPORT, FIGURE);
    await program.sees(KEEP, 60_000);
    at.keep = await program.middle(KEEP);
    await program.press(`${PREVIEW}//button[normalize-space(.)='Take back']`);
    await program.sees(button('Try the sample'), 60_000);
    await check('a window without a world closes', () => closeWindow(screen));
    await program.end();
    await check('the window of the system for files opens', async () => {
      startAgain();
      await until('the page', () => processes('WebKitWebProcess').length === 1);
      await sleep(5000);
      photograph(`${RESULTS}/before-dialog.png`);
      await pressAt(at.import);
      await sleep(2000);
      photograph(`${RESULTS}/dialog.png`);
      const difference = execFileSync('sh', ['-c', `compare -metric AE "${RESULTS}/before-dialog.png" "${RESULTS}/dialog.png" null: 2>&1 || true`], { encoding: 'utf8' });
      // A screen that is gone has changed as well.
      await windowBox();
      return claim(Number.parseFloat(difference) > 100_000, { changedPixels: Number.parseFloat(difference) });
    });
    await check('the file that is chosen there is kept as a world', async () => {
      // A slash opens the field for a path.
      type(FIGURE.slice(0, 1));
      await sleep(1000);
      type(FIGURE.slice(1));
      await sleep(1000);
      key('Return');
      await sleep(8000);
      photograph(`${RESULTS}/picked.png`);
      await pressAt(at.keep);
      await sleep(5000);
      photograph(`${RESULTS}/kept.png`);
      // This one was started without the file that notes how it ended.
      const [id] = processes('embodiment-desktop');
      await pressClose(screen);
      await until('the end of the program', () => !existsSync(`/proc/${id}`), 15_000);
      const next = await openProgram(START);
      const label = await until('the world', () => next.run(() => [...document.querySelectorAll('button')].map(one => one.innerText).find(text => text.startsWith('Resume'))));
      await next.end();
      return claim(/sparse/iu.test(label), label.split('\n')[0]);
    });
    return null;
  },
};

const began = Date.now();
let failed = false;
let stop = () => undefined;
try {
  await startScreen(screen, drawing === 'graphics');
  stop = await startDriver();
  let program;
  await check('the program starts', async () => { program = await openProgram(START); });
  await (await journeys[name](program))?.end();
} catch (error) { failed = true; if (!checks.some(({ result }) => result === 'fail')) checks.push({ name, result: 'fail', found: error.message }); console.error(error); }
writeFileSync(`${RESULTS}/result.json`, `${JSON.stringify({ journey: name, screen, drawing, seconds: Math.round((Date.now() - began) / 1000), system: system(), ...measured, checks }, null, 2)}\n`);
stop();
process.exit(failed ? 1 : 0);
