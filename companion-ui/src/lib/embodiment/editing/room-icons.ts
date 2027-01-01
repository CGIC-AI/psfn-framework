import { CanvasTexture, SRGBColorSpace } from 'three';
import type { AnchorKind } from '../world/scene.js';

/** What can be told apart by its picture alone. */
export type Icon = AnchorKind | 'height' | 'turn' | 'focused';

const PIXELS = 128;
const COLORS: Readonly<Record<Icon, string>> = {
  approach: '#2f6fd0', seat: '#a14a86', surface: '#2c8062', grip: '#b2591f', focus: '#6a52c4', height: '#3a3357', turn: '#3a3357', focused: '#ffffff',
};

/** Lines and dots on a badge that goes from -1 to 1 in both directions, y down. */
const DRAWINGS: Readonly<Record<Exclude<Icon, 'focused'>, (pen: CanvasRenderingContext2D) => void>> = {
  // Two soles.
  approach(pen) {
    for (const side of [-1, 1]) {
      pen.beginPath(); pen.ellipse(side * 0.22, -0.14, 0.15, 0.27, 0, 0, Math.PI * 2); pen.fill();
      pen.beginPath(); pen.arc(side * 0.2, 0.36, 0.12, 0, Math.PI * 2); pen.fill();
    }
  },
  // A chair from the side.
  seat(pen) { line(pen, [[-0.26, -0.5], [-0.26, 0.5]], [[-0.26, 0.08], [0.3, 0.08], [0.3, 0.5]]); },
  // Something comes down on a board.
  surface(pen) { line(pen, [[-0.5, 0.42], [0.5, 0.42]], [[0, -0.5], [0, 0.14]], [[-0.22, -0.08], [0, 0.14], [0.22, -0.08]]); },
  // Fingers around something.
  grip(pen) {
    pen.beginPath(); pen.arc(0, 0, 0.42, Math.PI * 0.3, Math.PI * 1.7); pen.stroke();
    pen.beginPath(); pen.arc(0.05, 0, 0.15, 0, Math.PI * 2); pen.fill();
  },
  // An eye.
  focus(pen) {
    pen.beginPath(); pen.moveTo(-0.56, 0); pen.quadraticCurveTo(0, -0.6, 0.56, 0); pen.quadraticCurveTo(0, 0.6, -0.56, 0); pen.closePath(); pen.stroke();
    pen.beginPath(); pen.arc(0, 0, 0.16, 0, Math.PI * 2); pen.fill();
  },
  height(pen) { line(pen, [[0, -0.52], [0, 0.52]], [[-0.24, -0.28], [0, -0.52], [0.24, -0.28]], [[-0.24, 0.28], [0, 0.52], [0.24, 0.28]]); },
  turn(pen) {
    pen.beginPath(); pen.ellipse(0, 0, 0.5, 0.32, 0, -Math.PI * 0.35, Math.PI * 1.25); pen.stroke();
    line(pen, [[0.02, -0.48], [0.26, -0.27], [0, -0.08]]);
  },
};

function line(pen: CanvasRenderingContext2D, ...lines: readonly (readonly (readonly [x: number, y: number])[])[]): void {
  for (const points of lines) {
    pen.beginPath();
    for (const [x, y] of points) pen.lineTo(x, y);
    pen.stroke();
  }
}

/** A white drawing on a dark badge with a light rim, which shows in front of anything. Where nothing can be drawn it stays empty. */
export function drawIcon(icon: Icon): CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = PIXELS;
  const pen = canvas.getContext('2d');
  if (pen) {
    pen.setTransform(PIXELS / 2, 0, 0, PIXELS / 2, PIXELS / 2, PIXELS / 2);
    pen.lineCap = pen.lineJoin = 'round';
    pen.beginPath();
    // What can be dragged is square, and what marks a place is round.
    if (icon === 'height' || icon === 'turn') pen.roundRect(-0.84, -0.84, 1.68, 1.68, 0.36); else pen.arc(0, 0, 0.88, 0, Math.PI * 2);
    if (icon !== 'focused') { pen.fillStyle = COLORS[icon]; pen.fill(); }
    pen.strokeStyle = '#ffffff';
    pen.lineWidth = 0.1;
    pen.stroke();
    if (icon !== 'focused') {
      pen.fillStyle = '#ffffff';
      pen.lineWidth = 0.15;
      DRAWINGS[icon](pen);
    }
  }
  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  return texture;
}
