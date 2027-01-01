// Everything about the contracts: the types that follow from the schemas, the schemas and the engine, and the checker in Python.
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const HERE = import.meta.dirname;
const INTERFACE = resolve(HERE, '../../../companion-ui');
const run = (command, ...given) => {
  const { status, error } = spawnSync(command, given, { cwd: INTERFACE, stdio: 'inherit' });
  if (error) throw error;
  if (status !== 0) process.exit(status ?? 1);
};
run(process.execPath, resolve(HERE, 'generate.mjs'), '--check');
run('python3', '-I', resolve(HERE, 'check.py'));
run(process.execPath, resolve(INTERFACE, 'node_modules/typescript/bin/tsc'), '-p', resolve(HERE, '../tsconfig.json'), '--noEmit');
run(process.execPath, resolve(INTERFACE, 'node_modules/vitest/vitest.mjs'), 'run', '--config', resolve(HERE, 'vitest.config.ts'));
