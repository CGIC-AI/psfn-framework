import { keepsStorage } from './host.js';

declare const __VERSIONS__: Readonly<Record<'app' | 'three' | 'vrm' | 'rapier', string>>;
/** Of the app and of what draws and moves the figure, as they were built in. */
export const versions = __VERSIONS__;

/** What this browser can do. Null where it does not tell. */
export interface Abilities {
  readonly webgl2: boolean;
  readonly headset: boolean | null;
  readonly workers: boolean;
  readonly keeps: boolean | null;
  readonly sound: boolean;
}
export async function abilitiesOf(canvas: HTMLCanvasElement): Promise<Abilities> {
  const { xr } = navigator as Navigator & { readonly xr?: { isSessionSupported: (mode: 'immersive-vr') => Promise<boolean> } };
  return {
    webgl2: glOf(canvas) !== null, workers: typeof Worker === 'function', sound: typeof AudioContext === 'function',
    headset: xr ? await xr.isSessionSupported('immersive-vr').catch(() => null) : false, keeps: await keepsStorage(),
  };
}

/** What a result belongs to, for whoever compares one with another. Only the person sees it unless they copy it. */
export interface Device {
  readonly graphics: string | null;
  readonly browser: string;
  readonly system: string;
  readonly screen: readonly [number, number];
  readonly window: readonly [number, number];
  readonly pixelRatio: number;
  readonly cores: number | null;
}

/** Of the context that draws already. A second one would be a burden for the graphics card. */
function glOf(canvas: HTMLCanvasElement): WebGL2RenderingContext | null {
  return canvas.getContext('webgl2');
}
function graphicsOf(canvas: HTMLCanvasElement): string | null {
  const gl = glOf(canvas);
  const names = gl?.getExtension('WEBGL_debug_renderer_info');
  return gl ? String(gl.getParameter(names ? names.UNMASKED_RENDERER_WEBGL : gl.RENDERER)).slice(0, 120) : null;
}

const BROWSERS: readonly (readonly [string, RegExp])[] = [
  ['Edge', /Edg\/([\d.]+)/u], ['Firefox', /Firefox\/([\d.]+)/u], ['Chrome', /Chrome\/([\d.]+)/u], ['Safari', /Version\/([\d.]+).*Safari/u], ['WebKit', /AppleWebKit\/([\d.]+)/u],
];
const SYSTEMS: readonly (readonly [string, RegExp])[] = [
  ['Android', /Android ([\d.]+)/u], ['iOS', /(?:iPhone|CPU) OS ([\d_]+)/u], ['macOS', /Mac OS X ([\d_]+)/u], ['Windows', /Windows NT ([\d.]+)/u], ['Linux', /Linux()/u],
];
function named(names: typeof BROWSERS, agent: string): string {
  for (const [name, pattern] of names) {
    const found = pattern.exec(agent);
    if (found) return `${name} ${found[1]!.replaceAll('_', '.')}`.trim();
  }
  return 'another one';
}
export const browserOf = (agent: string): string => named(BROWSERS, agent);
export const systemOf = (agent: string): string => named(SYSTEMS, agent);

export const deviceOf = (canvas: HTMLCanvasElement): Device => ({
  graphics: graphicsOf(canvas), browser: browserOf(navigator.userAgent), system: systemOf(navigator.userAgent), screen: [screen.width, screen.height], window: [innerWidth, innerHeight],
  pixelRatio: devicePixelRatio, cores: navigator.hardwareConcurrency || null,
});
