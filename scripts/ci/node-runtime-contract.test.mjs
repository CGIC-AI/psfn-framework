import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { test } from 'node:test';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../..');
const nodeVersion = '24.24.0';
const nodeTypesVersion = '24.13.3';
const nodeImage = `node:${nodeVersion}-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202`;

function read(relativePath) {
  return readFileSync(join(repoRoot, relativePath), 'utf8');
}

test('framework, UI builders, and CI share the exact Node 24 LTS standard', () => {
  const rootPackage = JSON.parse(read('package.json'));
  const companionPackage = JSON.parse(read('companion-ui/package.json'));
  const corePackage = JSON.parse(read('packages/core/package.json'));
  const satellitePackage = JSON.parse(read('apps/satellite-hub/package.json'));
  const evalPackage = JSON.parse(read('tools/evals/package.json'));

  assert.equal(read('.node-version').trim(), nodeVersion);
  assert.match(read('.githooks/pre-push'), /run-repository-node\.sh/u);
  for (const hook of ['post-checkout', 'post-merge', 'post-rewrite']) {
    assert.match(read(`.githooks/${hook}`), /bootstrap-worktree-hook\.sh/u);
    assert.notEqual(statSync(join(repoRoot, `.githooks/${hook}`)).mode & 0o111, 0);
  }
  assert.match(read('.npmrc'), /^engine-strict=true$/mu);
  assert.equal(rootPackage.packageManager, 'npm@11.17.0');
  assert.equal(rootPackage.engines.node, `>=${nodeVersion} <25`);
  assert.equal(corePackage.engines.node, rootPackage.engines.node);
  assert.equal(rootPackage.devDependencies['@types/node'], nodeTypesVersion);
  assert.equal(companionPackage.devDependencies['@types/node'], nodeTypesVersion);
  for (const importedPackage of [satellitePackage, evalPackage]) {
    assert.equal(importedPackage.packageManager, 'npm@11.17.0');
    assert.equal(importedPackage.engines.node, `>=${nodeVersion} <25`);
    assert.equal(importedPackage.devDependencies['@types/node'], nodeTypesVersion);
  }
  assert.equal(read('apps/satellite-hub/.node-version').trim(), nodeVersion);
  assert.equal(read('tools/evals/.node-version').trim(), nodeVersion);
  assert.match(read('mise.toml'), /node = "24\.24\.0"/u);
  assert.match(read('mise.toml'), /npm = "11\.17\.0"/u);
  assert.match(read('tsconfig.json'), /"target": "ES2024"/u);
  assert.match(read('tsup.config.ts'), /target: 'node24'/u);

  for (const dockerfile of [
    'docker/Dockerfile.agent',
    'docker/companion-ui/Dockerfile',
    'docker/satellite-hub/Dockerfile',
  ]) {
    assert.match(read(dockerfile), new RegExp(nodeImage.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'u'));
  }

  for (const workflow of [
    '.github/workflows/ci.yml',
    '.github/workflows/openwiki-docs.yml',
    '.github/workflows/pr-labels.yml',
    '.github/workflows/osv-scan.yml',
    '.github/workflows/release-core.yml',
    '.github/workflows/trivy-image.yml',
    '.github/workflows/zizmor-audit.yml',
  ]) {
    assert.match(read(workflow), new RegExp(nodeVersion.replaceAll('.', '\\.'), 'u'));
  }
});

test('active runtime and operator docs do not retain the Node 22 split', () => {
  const activeSurfaces = [
    'README.md',
    'docs/setup.md',
    'docs/operations.md',
    'scripts/ci/check-local-tools.mjs',
  ].map(read).join('\n');

  assert.match(activeSurfaces, /Node(?:\.js)? 24/u);
  assert.doesNotMatch(
    activeSurfaces,
    /Node(?:\.js)? 22|node:22|node22|24\.13\.1|24\.19\.0|22\.22\.2/u,
  );
});

test('root installation stays small and specialist dependencies are lazy', () => {
  const rootPackage = JSON.parse(read('package.json'));

  assert.equal(rootPackage.scripts.postinstall, undefined);
  assert.match(rootPackage.scripts['verify:garden-ui'], /deps:ensure -- --project admin-ui/u);
  assert.match(
    rootPackage.scripts['verify:companion-ui'],
    /deps:ensure -- --project companion-ui/u,
  );
  assert.match(
    rootPackage.scripts['install:satellite-hub'],
    /deps:ensure -- --project apps\/satellite-hub/u,
  );
  assert.match(rootPackage.scripts['verify:evals'], /deps:ensure -- --project tools\/evals/u);

  for (const script of [
    rootPackage.scripts['verify:garden-ui'],
    rootPackage.scripts['verify:companion-ui'],
    rootPackage.scripts['install:satellite-hub'],
    rootPackage.scripts['verify:evals'],
  ]) {
    assert.doesNotMatch(script, /npm ci/u);
  }
});

test('the agent image installs Garden dependencies before building Garden', () => {
  const dockerfile = read('docker/Dockerfile.agent');
  const packageCopy = 'COPY admin-ui/package*.json ./admin-ui/';
  const dependencyInstall = 'npm --prefix admin-ui ci';
  const sourceCopy = 'COPY admin-ui/ ./admin-ui/';
  const gardenBuild = 'RUN npm run garden:build';

  assert.match(dockerfile, /npm --prefix admin-ui ci/u);
  assert.ok(dockerfile.indexOf(packageCopy) < dockerfile.indexOf(dependencyInstall));
  assert.ok(dockerfile.indexOf(dependencyInstall) < dockerfile.indexOf(sourceCopy));
  assert.ok(dockerfile.indexOf(sourceCopy) < dockerfile.indexOf(gardenBuild));
});

test('local hygiene can avoid repeating the separately owned public scan', () => {
  const rootPackage = JSON.parse(read('package.json'));
  assert.equal(
    rootPackage.scripts['verify:repository-hygiene'],
    'npm run verify:public-sanitize && npm run verify:repository-hygiene:structural',
  );
  assert.doesNotMatch(
    rootPackage.scripts['verify:repository-hygiene:structural'],
    /verify:public-sanitize/u,
  );
});
