/* A small WebDriver client for the packaged program: what a person sees in the window, and presses there. */
import { spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';

export const sleep = ms => new Promise((done) => { setTimeout(done, ms); });

/** Asks again and again until the answer is something, and says what it waited for when it never is. */
export async function until(what, ask, ms = 30_000) {
  const end = Date.now() + ms;
  let last;
  do {
    try { const answer = await ask(); if (answer) return answer; last = answer; } catch (error) { last = error.message; }
    await sleep(100);
  } while (Date.now() < end);
  throw new Error(`Waited ${ms / 1000} s for: ${what}. The last answer was ${JSON.stringify(last)}.`);
}

const ADDRESS = 'http://127.0.0.1:4444';
/** An element is named like this in every answer of WebDriver. */
const ELEMENT = 'element-6066-11e4-a52e-4f735466cecf';

async function call(method, path, body) {
  const response = await fetch(ADDRESS + path, { method, headers: { 'content-type': 'application/json' }, ...body && { body: JSON.stringify(body) } });
  const { value } = await response.json();
  if (!response.ok) throw new Error(`${value.error}: ${value.message}`);
  return value;
}

/** Starts what stands between this test and the window. */
export async function startDriver() {
  const driver = spawn('tauri-driver', ['--native-driver', '/usr/bin/WebKitWebDriver'], { stdio: ['ignore', 'inherit', 'inherit'] });
  await until('tauri-driver', () => fetch(`${ADDRESS}/status`).then(({ ok }) => ok));
  return () => { driver.kill(); };
}

/** Starts the program and waits until its page is there. */
export async function openProgram(application) {
  const { sessionId } = await call('POST', '/session', { capabilities: { alwaysMatch: { 'tauri:options': { application } } } });
  const at = `/session/${sessionId}`;
  await call('POST', `${at}/timeouts`, { script: 60_000 });
  const program = {
    /** Runs in the page. What it returns, or resolves to, comes back. */
    async run(task, ...args) {
      const script = `const done = arguments[arguments.length - 1]; Promise.resolve().then(() => (${task})(...[...arguments].slice(0, -1))).then(value => done({ value }), error => done({ error: String(error && error.message || error) }));`;
      const { value, error } = await call('POST', `${at}/execute/async`, { script, args });
      if (error) throw new Error(error);
      return value;
    },
    find: async xpath => (await call('POST', `${at}/element`, { using: 'xpath', value: xpath }))[ELEMENT],
    /** Presses what can be pressed, as a pointer does. */
    async press(xpath) {
      await until(`something to press at ${xpath}`, async () => {
        const one = await program.find(xpath);
        // What lies in a group that is switched off counts as enabled for the driver.
        if (await program.run(element => element.matches(':disabled'), { [ELEMENT]: one })) return false;
        await call('POST', `${at}/element/${one}/click`, {});
        return true;
      });
    },
    /** Writes into a field, or gives a file to a field for files. */
    write: async (xpath, text) => { await call('POST', `${at}/element/${await program.find(xpath)}/value`, { text }); },
    text: async xpath => call('GET', `${at}/element/${await program.find(xpath)}/text`),
    sees: (xpath, ms) => until(`${xpath} in the window`, async () => call('GET', `${at}/element/${await program.find(xpath)}/displayed`), ms),
    /** Where something is in the page. */
    middle: async (xpath) => {
      const { x, y, width, height } = await call('GET', `${at}/element/${await program.find(xpath)}/rect`);
      return [x + width / 2, y + height / 2];
    },
    picture: async (file) => { await writeFile(file, Buffer.from(await call('GET', `${at}/screenshot`), 'base64')); },
    end: () => call('DELETE', at).catch(() => undefined),
  };
  await program.sees('//h1');
  return program;
}
