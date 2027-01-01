import { AdditiveBlending, BackSide, Color, Mesh, MeshBasicMaterial, PlaneGeometry, Scene, ShaderMaterial, SphereGeometry, Vector3 } from 'three';
import type { LightRig } from '../light.js';

/**
 * The room around the dark wall. The backdrop of the studio is only a picture of a wall, so there is nothing
 * to look around in. This is what stands outside of the picture: a pale floor, and a soft box for every lamp.
 */

/** Width and height of the box in front of each lamp, in metres, and how bright its cloth is. */
const BOXES = [
  { width: 1.5, height: 1.9, power: 5 },
  { width: 2.4, height: 1.5, power: 1.7 },
  { width: 0.5, height: 2.4, power: 5 },
  { width: 0.5, height: 2.4, power: 5 },
] as const;
const DISTANCE = 3.2;

export class PhotoStudio {
  readonly scene = new Scene();
  private readonly room = new Mesh(new SphereGeometry(8, 32, 16), new ShaderMaterial({
    side: BackSide, depthWrite: false,
    uniforms: { above: { value: new Color() }, below: { value: new Color() } },
    vertexShader: /* glsl */`
varying vec3 vWay;
void main() { vWay = position; gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 ); }`,
    fragmentShader: /* glsl */`
uniform vec3 above;
uniform vec3 below;
varying vec3 vWay;
void main() {
  float up = normalize( vWay ).y;
  gl_FragColor = vec4( mix( below * ( 0.35 + 0.65 * smoothstep( - 0.1, - 0.7, up ) ), above * 0.8, smoothstep( - 0.25, 0.3, up ) ), 1.0 );
}`,
  }));
  private readonly sheet = new PlaneGeometry(1, 1);
  private readonly boxes = BOXES.map(({ width, height }) => {
    const box = new Mesh(this.sheet, new MeshBasicMaterial({ blending: AdditiveBlending, transparent: true, depthWrite: false, toneMapped: false }));
    box.scale.set(width, height, 1);
    return box;
  });

  constructor() { this.scene.add(this.room, ...this.boxes); }

  /** Sets up the lamps around the place she looks out from. */
  light({ key, fill, rims, above, below }: LightRig, eye: Vector3): void {
    this.room.position.copy(eye);
    (this.room.material.uniforms.above!.value as Color).setRGB(...above);
    (this.room.material.uniforms.below!.value as Color).setRGB(...below);
    [key, fill, ...rims].forEach(({ from, color, intensity }, index) => {
      const box = this.boxes[index]!;
      box.position.set(...from).setLength(DISTANCE).add(eye);
      box.lookAt(eye);
      box.material.color.setRGB(...color).multiplyScalar(intensity * BOXES[index]!.power);
    });
  }

  dispose(): void {
    this.room.geometry.dispose();
    this.room.material.dispose();
    this.sheet.dispose();
    for (const { material } of this.boxes) material.dispose();
  }
}
