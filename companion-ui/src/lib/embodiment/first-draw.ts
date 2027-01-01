import type { WebGLRenderer } from 'three';

const POINT = '#version 300 es\nvoid main() { gl_Position = vec4(0, 0, 0, 1); gl_PointSize = 2.0; }';
const COLOUR = '#version 300 es\nprecision mediump float;\nout vec4 colour;\nvoid main() { colour = vec4(0.2, 0.6, 1, 1); }';
const SEEN = [51, 153, 255, 255] as const;

/** Draws one point and looks at it. Some graphics cards take every order and show nothing. Nobody sees the point. */
export function reallyDraws(renderer: WebGLRenderer): boolean {
  const gl = renderer.getContext() as WebGL2RenderingContext;
  const program = gl.createProgram();
  for (const [kind, text] of [[gl.VERTEX_SHADER, POINT], [gl.FRAGMENT_SHADER, COLOUR]] as const) {
    const shader = gl.createShader(kind)!;
    gl.shaderSource(shader, text);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  const [left, bottom, width, height] = gl.getParameter(gl.VIEWPORT) as Int32Array;
  gl.useProgram(program);
  gl.viewport(0, 0, 1, 1);
  gl.drawArrays(gl.POINTS, 0, 1);
  const seen = new Uint8Array(4);
  gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, seen);
  // Exactly as it was: three.js remembers what it has told the card, and asks nobody.
  gl.useProgram(null);
  gl.viewport(left!, bottom!, width!, height!);
  gl.deleteProgram(program);
  renderer.clear();
  // A card that is away for the moment comes back; that is no reason to give up.
  return gl.isContextLost() || SEEN.every((value, at) => Math.abs(value - seen[at]!) < 16);
}
