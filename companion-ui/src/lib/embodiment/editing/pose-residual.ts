import { CanvasTexture, CylinderGeometry, Group, Mesh, MeshBasicMaterial, RingGeometry, Sprite, SpriteMaterial, SRGBColorSpace, Vector3, type PerspectiveCamera } from 'three';
import { EFFECTORS, type Effector } from '../reach/effectors.js';

/** Less than this is not worth a word, in metres. */
const SEEN = 0.01;
/** In CSS pixels: the line, the mark at the target, and the words with their place above it. */
const WIDE = { line: 2, rim: 4.5, target: 9 } as const;
const LABEL = { width: 64, height: 24, above: 24 } as const;
const PIXELS = 3;
const ORDER = { rim: 998, line: 999, words: 1003 } as const;
const UP = new Vector3(0, 1, 0);

/** Where a part is, and where it shall be, as its handle sees both. */
export interface Gap { readonly from: Vector3; readonly to: Vector3; /** In metres. */ readonly missing: number }

interface Mark { readonly group: Group; readonly lines: readonly Mesh[]; readonly target: Mesh; readonly label: Sprite; readonly texture: CanvasTexture; words: string }

/** Says how much is missing to a target she cannot reach: a line from her to it, and a number in centimetres. */
export class Residuals {
  readonly group = new Group();
  private readonly rod = new CylinderGeometry(1, 1, 1, 6);
  private readonly ring = new RingGeometry(0.6, 1, 32);
  private readonly dark = new MeshBasicMaterial({ color: 0x18142c, transparent: true, depthTest: false, depthWrite: false, toneMapped: false });
  private readonly light = new MeshBasicMaterial({ color: 0xffffff, transparent: true, depthTest: false, depthWrite: false, toneMapped: false });
  private readonly marks = new Map<Effector, Mark>();

  update(camera: PerspectiveCamera, height: number, gaps: ReadonlyMap<Effector, Gap>): void {
    for (const effector of EFFECTORS) {
      const gap = gaps.get(effector);
      const shown = gap !== undefined && gap.missing >= SEEN;
      if (!shown) {
        const known = this.marks.get(effector);
        if (known) known.group.visible = false;
        continue;
      }
      const mark = this.marks.get(effector) ?? this.make(effector);
      mark.group.visible = true;
      this.place(mark, gap, camera, height);
    }
  }

  dispose(): void {
    this.group.removeFromParent();
    for (const { label, texture } of this.marks.values()) { label.material.dispose(); texture.dispose(); }
    for (const one of [this.rod, this.ring, this.dark, this.light]) one.dispose();
  }

  private place(mark: Mark, { from, to, missing }: Gap, camera: PerspectiveCamera, height: number): void {
    /** A length of one CSS pixel at that place, in metres. */
    const unit = (at: Vector3): number => 2 * Math.max(1e-3, -at.clone().applyMatrix4(camera.matrixWorldInverse).z) / (camera.projectionMatrix.elements[5]! * Math.max(1, height));
    const { lines, target, label } = mark;
    const way = to.clone().sub(from);
    const middle = from.clone().lerp(to, 0.5);
    lines.forEach((line, at) => {
      const thick = (at === 0 ? WIDE.rim : WIDE.line) / 2 * unit(middle);
      line.position.copy(middle);
      line.quaternion.setFromUnitVectors(UP, way.clone().normalize());
      line.scale.set(thick, way.length(), thick);
    });
    target.position.copy(to);
    target.quaternion.copy(camera.quaternion);
    target.scale.setScalar(WIDE.target * unit(to));
    label.position.copy(to).addScaledVector(new Vector3(0, 1, 0).applyQuaternion(camera.quaternion), LABEL.above * unit(to));
    label.scale.set(LABEL.width * unit(to), LABEL.height * unit(to), 1);
    this.write(mark, `${Math.round(missing * 100)} cm`);
  }

  private make(effector: Effector): Mark {
    const group = new Group();
    const lines = [this.dark, this.light].map((paint, at) => {
      const line = new Mesh(this.rod, paint);
      line.renderOrder = at === 0 ? ORDER.rim : ORDER.line;
      return line;
    });
    const target = new Mesh(this.ring, this.light);
    target.renderOrder = ORDER.line;
    const canvas = document.createElement('canvas');
    canvas.width = LABEL.width * PIXELS;
    canvas.height = LABEL.height * PIXELS;
    const texture = new CanvasTexture(canvas);
    texture.colorSpace = SRGBColorSpace;
    const label = new Sprite(new SpriteMaterial({ map: texture, depthTest: false, depthWrite: false, toneMapped: false }));
    label.renderOrder = ORDER.words;
    group.add(...lines, target, label);
    this.group.add(group);
    const mark: Mark = { group, lines, target, label, texture, words: '' };
    this.marks.set(effector, mark);
    return mark;
  }

  private write(mark: Mark, words: string): void {
    if (words === mark.words) return;
    mark.words = words;
    const canvas = mark.texture.image as HTMLCanvasElement;
    const context = canvas.getContext('2d');
    if (!context) return;
    const { width, height } = canvas;
    context.clearRect(0, 0, width, height);
    context.fillStyle = 'rgba(24, 20, 44, 0.85)';
    context.beginPath();
    context.roundRect(0, 0, width, height, height / 2);
    context.fill();
    context.fillStyle = '#ffffff';
    context.font = `600 ${height * 0.58}px system-ui, sans-serif`;
    context.textAlign = 'center';
    context.textBaseline = 'middle';
    context.fillText(words, width / 2, height / 2);
    mark.texture.needsUpdate = true;
  }
}
