/* A screen in memory, as X11 or as Wayland, with a pointer and a keyboard, and the program in a window on it. */
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readlinkSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { sleep, until } from './driver.mjs';

const PROGRAM = process.env.PROGRAM;
const HOME = process.env.HOME;
const ENDED = `${HOME}/ended`;
/** Notes how the program has ended, which the driver in between does not tell. */
export const START = `${HOME}/start`;
/** The size of the page in the window, and so much of the frame is beside it. */
const PAGE = [1280, 820];

const run = (command, ...args) => execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const background = (command, args, env = process.env) => spawn(command, args, { stdio: ['ignore', 'ignore', 'ignore'], env });

/** Starts the screen and says in the environment where it is. */
export async function startScreen(kind, graphics) {
  writeFileSync(START, `#!/bin/sh\n"${PROGRAM}" "$@"\necho $? > "${ENDED}"\n`, { mode: 0o755 });
  background('Xvfb', [':7', '-screen', '0', '1600x1000x24']);
  process.env.DISPLAY = ':7';
  await until('the screen', () => existsSync('/tmp/.X11-unix/X7'));
  await sleep(300);
  if (kind === 'x11') {
    background('openbox', []);
    // Only who looks after the windows says which desktop is shown.
    await until('somebody who looks after the windows', () => run('xdotool', 'get_desktop') !== '');
    return;
  }
  const runtime = process.env.XDG_RUNTIME_DIR = `${HOME}/runtime`;
  mkdirSync(runtime, { mode: 0o700 });
  const socket = graphics ? 'test' : 'wayland-0';
  const args = graphics ? ['--backend=headless', '--renderer=gl', '--width=1600', '--height=1000', `--socket=${socket}`, '--idle-time=0', `--log=${process.env.RESULTS}/weston.log`] : [];
  // In software it is a window on the screen from before, which has a pointer. That screen knows no graphics card, so with
  // one the picture is only in memory, and nobody can press anything. Weston 13 does not do for the first, because it
  // crashes at times when a program opens a dialog.
  const compositor = background(graphics ? 'weston' : 'labwc', args, { ...process.env, WLR_BACKENDS: 'x11', WLR_RENDERER: 'pixman', WLR_X11_OUTPUTS: '1' });
  compositor.once('exit', (code, signal) => { console.error(`The Wayland screen itself has ended: ${signal ?? code}.`); });
  await until('the Wayland screen', () => existsSync(`${runtime}/${socket}`));
  await sleep(1000);
  Object.assign(process.env, { WAYLAND_DISPLAY: socket, GDK_BACKEND: 'wayland' });
  if (!graphics) { run('wlr-randr', '--output', 'X11-1', '--custom-mode', '1600x1000'); await sleep(500); }
}

/** Where the window is: everything that is not the plain background. Its shadow does not count. */
export async function windowBox() {
  return until('a window on the screen', () => {
    photograph(`${HOME}/screen.png`);
    const [, width, height, left, top] = /(\d+)x(\d+)\+(\d+)\+(\d+)/u.exec(run('convert', `${HOME}/screen.png`, '-fuzz', '20%', '-trim', '-format', '%wx%h%O', 'info:')).map(Number);
    return width >= PAGE[0] && height > PAGE[1] && { left, top, width, height };
  });
}
export const photograph = file => run('import', '-window', 'root', file);

/** Presses at a place of the page with the pointer of the screen. */
export async function pressAt([x, y]) {
  const { left, top, width, height } = await windowBox();
  const border = (width - PAGE[0]) / 2;
  run('xdotool', 'mousemove', String(Math.round(left + border + x)), String(Math.round(top + height - border - PAGE[1] + y)), 'click', '1');
}
export const type = text => run('xdotool', 'type', '--delay', '20', text);
export const key = name => run('xdotool', 'key', name);

/** Presses what closes a window on this screen. */
export async function pressClose(kind) {
  if (kind === 'x11') { run('xdotool', 'search', '--onlyvisible', '--name', '^Embodiment$', 'windowactivate', '--sync'); key('alt+F4'); return; }
  const { left, top, width } = await windowBox();
  run('xdotool', 'mousemove', String(left + width - 14), String(top + 12), 'click', '1');
}
/** Closes the window as a person does, and waits until the program is gone. Returns what it ended with, and after how long. */
export async function closeWindow(kind) {
  const began = Date.now();
  await pressClose(kind);
  await until('the end of the program', () => existsSync(ENDED), 15_000);
  const code = Number(readFileSync(ENDED, 'utf8'));
  rmSync(ENDED);
  const tookMs = Date.now() - began;
  await until('the end of all that belongs to it', () => processes('WebKitWebProcess').length === 0, 5000);
  return { code, tookMs };
}

/** The processes whose program has this name. */
export function processes(name) {
  return readdirSync('/proc').filter(id => /^\d+$/u.test(id)).filter((id) => {
    try { return readFileSync(`/proc/${id}/cmdline`, 'utf8').split('\0')[0].endsWith(`/${name}`); } catch { return false; }
  });
}
/** Starts the program once more, beside the one that is there. */
export const startAgain = env => spawn(PROGRAM, [], { stdio: 'ignore', env: { ...process.env, ...env } });

/**
 * What the page is really drawn with. WebKit never tells a page, so the libraries and devices that its process has open say it.
 */
export function drawnWith() {
  const [id] = processes('WebKitWebProcess');
  const libraries = [...new Set([...readFileSync(`/proc/${id}/maps`, 'utf8').matchAll(/\/(lib(?:nvidia-(?:egl|gl)core|gallium|EGL_nvidia|GLX_nvidia|vulkan_\w+)[^/\s]*)$/gmu)].map(([, name]) => name))];
  const devices = new Set();
  for (const one of readdirSync(`/proc/${id}/fd`)) { try { const to = readlinkSync(`/proc/${id}/fd/${one}`); if (/^\/dev\/(?:dri|nvidia)/u.test(to)) devices.add(to); } catch { /* It has just been closed. */ } }
  // Mesa draws in software with threads of its own, which it names.
  const softwareThreads = readdirSync(`/proc/${id}/task`).filter((one) => { try { return readFileSync(`/proc/${id}/task/${one}/comm`, 'utf8').startsWith('llvmpipe'); } catch { return false; } }).length;
  return { libraries, devices: [...devices], softwareThreads };
}

/** What a list of packages and the graphics interface say about this system. */
export function system() {
  const version = (name) => { try { return run('dpkg-query', '-W', '-f', '${Version}', name); } catch { return null; } };
  const egl = (() => { try { return execFileSync('eglinfo', ['-B'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch (error) { return String(error.stdout ?? ''); } })();
  return {
    os: /PRETTY_NAME="(.+)"/u.exec(readFileSync('/etc/os-release', 'utf8'))[1], kernel: run('uname', '-r'),
    webkitgtk: version('libwebkit2gtk-4.1-0'), gtk: version('libgtk-3-0t64'), mesa: version('libgl1-mesa-dri'), weston: version('weston'), labwc: version('labwc'),
    // One line for every way to reach a graphics card. Which of them the page uses is said by `drawnWith`.
    renderers: [...new Set([...egl.matchAll(/renderer(?: string)?: *(.+)/giu)].map(([, name]) => name.trim()))],
    drivers: [...new Set([...egl.matchAll(/OpenGL (?:core profile |compatibility profile )?version(?: string)?: *(.+)/giu)].map(([, name]) => name.trim()))],
  };
}
