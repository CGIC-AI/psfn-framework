// node --test lint-avatar.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const SPARSE = join(import.meta.dirname, '../sample/sparse');
/** Lints a copy of the sparse figure after something was done to it. */
function lint(change) {
  const folder = mkdtempSync(join(tmpdir(), 'avatar-'));
  try {
    cpSync(SPARSE, join(folder, 'one'), { recursive: true });
    change(join(folder, 'one'), folder);
    const { status, stdout, stderr } = spawnSync(process.execPath, [join(import.meta.dirname, 'lint-avatar.mjs'), join(folder, 'one')], { encoding: 'utf8' });
    return { status, said: stdout + stderr };
  } finally { rmSync(folder, { recursive: true }); }
}

test('a whole package passes, with what the figure does without', () => {
  const { status, said } = lint(() => {});
  assert.equal(status, 0, said);
  assert.match(said, /without eye bones[\s\S]*without mouth shapes/u);
});

test('a changed byte, a path that leads out, a link and a missing list do not', () => {
  for (const [change, why] of [
    [(one) => { const at = join(one, 'figure.vrm'); const bytes = readFileSync(at); bytes[bytes.length - 1] ^= 1; writeFileSync(at, bytes); }, /figure\.vrm: is not the file/u],
    [(one) => { const at = join(one, 'avatar.json'); writeFileSync(at, readFileSync(at, 'utf8').replaceAll('"sidecars/body.json"', '"../body.json"')); }, /avatar\.json\.files/u],
    [(one, folder) => { renameSync(join(one, 'figure.vrm'), join(folder, 'figure.vrm')); symlinkSync('../figure.vrm', join(one, 'figure.vrm')); }, /figure\.vrm: is a link/u],
    [(one) => { rmSync(join(one, 'avatar.json')); }, /avatar\.json: does not exist/u],
  ]) {
    const { status, said } = lint(change);
    assert.equal(status, 1, said);
    assert.match(said, why);
  }
});
