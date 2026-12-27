import {
  BackSide, Box3, BufferGeometry, DoubleSide, Float32BufferAttribute, FrontSide, Group,
  Mesh, MeshStandardMaterial, Vector3, type Material, type Object3D,
} from 'three';
import { USDZExporter } from 'three/addons/exporters/USDZExporter.js';
import { strFromU8, strToU8, unzipSync, zipSync, type Zippable } from 'three/addons/libs/fflate.module.js';

/** Carry the surface colour and cutouts of unlit and VRM toon materials into Quick Look. */
function surface(source: Material): MeshStandardMaterial {
  if (source instanceof MeshStandardMaterial) {
    const material = source.clone();
    material.side = FrontSide;
    return material;
  }
  const material = new MeshStandardMaterial({
    transparent: source.transparent, alphaTest: source.alphaTest, opacity: source.opacity,
  });
  const painted = source as Partial<MeshStandardMaterial>;
  if (painted.color) material.color.copy(painted.color);
  if (painted.emissive) material.emissive.copy(painted.emissive);
  material.map = painted.map ?? null;
  material.emissiveMap = painted.emissiveMap ?? null;
  material.normalMap = painted.normalMap ?? null;
  return material;
}

/**
 * USDZExporter sees rest vertices and one surface per mesh. Bake each visible
 * primitive into metres, including the current skeleton and facial morphs.
 * Unused vertices must not lower the measured floor.
 */
function capture(mesh: Mesh, pose: Group, bounds: Box3): void {
  const { geometry, matrixWorld, material } = mesh;
  const { index, drawRange } = geometry;
  const total = index?.count ?? geometry.getAttribute('position').count;
  const parts = Array.isArray(material) ? geometry.groups : [{ start: 0, count: total, materialIndex: 0 }];
  const vertex = new Vector3();
  for (const part of parts) {
    const source: Material | undefined = Array.isArray(material) ? material[part.materialIndex ?? 0] : material;
    if (!source?.visible || source.opacity === 0 || ('isOutline' in source && source.isOutline)) continue;
    const start = Math.max(part.start, drawRange.start);
    const end = Math.min(total, part.start + part.count, drawRange.start + drawRange.count);
    if (end - start < 3) continue;

    const ids = new Map<number, number>();
    const points: number[] = [];
    const triangles: number[] = [];
    const mirrored = (matrixWorld.determinant() < 0) !== (source.side === BackSide);
    const point = (at: number): number => {
      const id = index ? index.getX(at) : at;
      const seen = ids.get(id);
      if (seen !== undefined) return seen;
      mesh.getVertexPosition(id, vertex).applyMatrix4(matrixWorld);
      bounds.expandByPoint(vertex);
      points.push(vertex.x, vertex.y, vertex.z);
      const next = ids.size;
      ids.set(id, next);
      return next;
    };
    for (let i = start; i + 2 < end; i += 3) {
      const a = point(i), b = point(i + 1), c = point(i + 2);
      triangles.push(a, mirrored ? c : b, mirrored ? b : c);
    }
    const baked = new BufferGeometry();
    baked.setAttribute('position', new Float32BufferAttribute(points, 3));
    for (const key of ['uv', 'uv1', 'uv2', 'uv3', 'color']) {
      const attribute = geometry.getAttribute(key);
      if (!attribute) continue;
      const values: number[] = [];
      for (const id of ids.keys()) {
        values.push(attribute.getX(id), attribute.getY(id));
        if (key === 'color') values.push(attribute.getZ(id));
      }
      baked.setAttribute(key, new Float32BufferAttribute(values, key === 'color' ? 3 : 2));
    }
    baked.setIndex(triangles);
    baked.computeVertexNormals();
    // USDZExporter omits double-sided drawing. Keep the backs of cloth and
    // hair cards, adding them after computing normals so they don't cancel.
    if (source.side === DoubleSide) {
      for (let i = triangles.length - 1; i >= 0; i -= 1) triangles.push(triangles[i]!);
      baked.setIndex(triangles);
    }
    pose.add(new Mesh(baked, surface(source)));
  }
}

/**
 * Three r180 writes token-valued UV inputs and leaves PNG normals in [0, 1].
 * Correct only the shader declarations in our own export. Geometry and images
 * have already been baked for this frame.
 */
function quickLookMaterials(archive: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
  const root = 'model.usda';
  const scene = unzipSync(archive, { filter: entry => entry.name === root })[root];
  if (!scene) return archive;
  const original = strFromU8(scene);
  const corrected = original
    .replaceAll('token inputs:varname =', 'string inputs:varname =')
    .replaceAll('token inputs:in.connect =', 'float2 inputs:in.connect =')
    .replace(/def Shader "Texture_\d+_normal"\s*\{[^{}]*\}/gu, shader => {
      if (shader.includes('inputs:scale') || shader.includes('inputs:bias')) return shader;
      return shader.replace(/token inputs:sourceColorSpace = "[^"]*"/u, [
        'float4 inputs:scale = (2, 2, 2, 1)',
        'float4 inputs:bias = (-1, -1, -1, 0)',
        'token inputs:sourceColorSpace = "raw"',
      ].join('\n\t\t\t'));
    });
  if (corrected === original) return archive;

  // USDZ stores the scene first, then uncompressed files on 64-byte boundaries.
  // Each ZIP header uses 30 bytes plus the name and 4 bytes for an extra field.
  const files: Zippable = {};
  // The previous payload starts aligned. Only its length affects the next start.
  let previous = 0;
  function add(name: string, data: Uint8Array): void {
    const start = previous + 30 + strToU8(name).length;
    const padding = (64 - (start + 4) % 64) % 64;
    // Match the padding field ID used by USDZExporter.
    files[name] = start % 64 === 0 ? data : [data, { extra: { 12345: new Uint8Array(padding) } }];
    previous = data.byteLength;
  }
  add(root, strToU8(corrected));
  const assets = unzipSync(archive, { filter: entry => entry.name !== root });
  for (const [name, data] of Object.entries(assets)) add(name, data);
  return zipSync(files, { level: 0 });
}

export async function exportPose(root: Object3D): Promise<Blob> {
  const pose = new Group();
  const bounds = new Box3();
  root.updateMatrixWorld(true);
  root.traverseVisible(object => { if (object instanceof Mesh) capture(object, pose, bounds); });
  if (bounds.isEmpty() || !bounds.getSize(new Vector3()).toArray().every(Number.isFinite)) {
    throw new Error('This avatar has no visible geometry.');
  }
  const center = bounds.getCenter(new Vector3());
  for (const part of pose.children) {
    if (part instanceof Mesh) part.geometry.translate(-center.x, -bounds.min.y, -center.z);
  }
  pose.updateMatrixWorld(true);
  // These temporary meshes only borrow maps from the live avatar. Never close
  // its ImageBitmaps when the archive is finished.
  const bytes = await new USDZExporter().parseAsync(pose, {
    quickLookCompatible: true,
    ar: { anchoring: { type: 'plane' }, planeAnchoring: { alignment: 'horizontal' } },
  });
  return new Blob([quickLookMaterials(bytes)], { type: 'model/vnd.usdz+zip' });
}
