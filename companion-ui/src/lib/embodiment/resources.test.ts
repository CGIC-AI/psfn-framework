import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Texture } from 'three';
import { describe, expect, it, vi } from 'vitest';
import { disposeScenes } from './resources.js';

describe('avatar resource disposal', () => {
  it('releases shared geometry, material and texture once across all scenes', () => {
    const geometry = new BoxGeometry();
    const texture = new Texture();
    const material = new MeshStandardMaterial({ map: texture, emissiveMap: texture });
    const root = new Group();
    const second = new Group();
    root.add(new Mesh(geometry, material));
    second.add(new Mesh(geometry, material));
    const parent = new Group();
    parent.add(root, second);
    const freeGeometry = vi.spyOn(geometry, 'dispose');
    const freeMaterial = vi.spyOn(material, 'dispose');
    const freeTexture = vi.spyOn(texture, 'dispose');
    disposeScenes([root, second]);
    expect(freeGeometry).toHaveBeenCalledOnce();
    expect(freeMaterial).toHaveBeenCalledOnce();
    expect(freeTexture).toHaveBeenCalledOnce();
    expect(parent.children).toHaveLength(0);
  });

  it('closes a decoded picture once although two textures show it, and leaves other pictures alone', () => {
    class Decoded { close = vi.fn(); }
    vi.stubGlobal('ImageBitmap', Decoded);
    const [shared, other, elsewhere] = [new Decoded(), new Decoded(), new Decoded()];
    const show = (image: Decoded): Texture => new Texture(image as unknown as HTMLImageElement);
    const root = new Group();
    root.add(new Mesh(new BoxGeometry(), new MeshStandardMaterial({ map: show(shared), normalMap: show(other) })));
    root.add(new Mesh(new BoxGeometry(), new MeshStandardMaterial({ map: show(shared) })));
    disposeScenes([root]);
    expect([shared, other, elsewhere].map(({ close }) => close.mock.calls.length)).toEqual([1, 1, 0]);
    vi.unstubAllGlobals();
  });
});
