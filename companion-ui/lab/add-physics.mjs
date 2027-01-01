// node lab/add-physics.mjs <avatar folder> <plans.json> <new folder>
// Copies an avatar folder and writes a physics plan into the glTF extras of its models. Plans are listed by model id;
// springs and soft nodes may be given by the name of their node. `face` in a plan is how far its eyes close (`psfnFace`).
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [source, plansFile, target] = process.argv.slice(2);
if (!target) throw new Error('Needs an avatar folder, a file with plans and a new folder.');
const plans = JSON.parse(readFileSync(plansFile, 'utf8'));
const manifest = JSON.parse(readFileSync(join(source, 'manifest.json'), 'utf8'));
mkdirSync(target, { recursive: true });
for (const { file } of manifest.motions) copyFileSync(join(source, file), join(target, file));
for (const model of manifest.models) {
  const data = readFileSync(join(source, model.file));
  const length = data.readUInt32LE(12);
  const document = JSON.parse(data.subarray(20, 20 + length).toString('utf8'));
  const { face, ...plan } = plans[model.id] ?? {};
  if (face) document.extras = { ...document.extras, psfnFace: { schema: 'psfn.face/1', ...face } };
  if (Object.keys(plan).length) {
    const nodeOf = (name) => {
      const node = typeof name === 'number' ? name : document.nodes.findIndex(one => one.name === name);
      if (node < 0) throw new Error(`${model.id} has no node ${name}.`);
      return node;
    };
    const tissue = plan.tissue && { ...plan.tissue, nodes: plan.tissue.nodes.map(nodeOf) };
    document.extras = { ...document.extras, psfnPhysics: { schema: 'psfn.physics/1', ...plan, tissue, springs: (plan.springs ?? []).map(nodeOf) } };
  }
  const text = Buffer.from(JSON.stringify(document));
  const chunk = Buffer.alloc(Math.ceil(text.length / 4) * 4, 32);
  text.copy(chunk);
  const head = Buffer.from(data.subarray(0, 20));
  head.writeUInt32LE(20 + chunk.length + data.length - 20 - length, 8);
  head.writeUInt32LE(chunk.length, 12);
  const result = Buffer.concat([head, chunk, data.subarray(20 + length)]);
  writeFileSync(join(target, model.file), result);
  model.bytes = result.length;
  model.sha256 = createHash('sha256').update(result).digest('hex');
}
writeFileSync(join(target, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
