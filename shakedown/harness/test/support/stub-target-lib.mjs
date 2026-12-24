#!/usr/bin/env node
// Stub of lib/target.mjs's CLI, for the shell-level revert / flip-abort tests.
// It isolates the run-live-shakedown-matrix.sh trap + fail-closed control flow
// from the HTTP contract (which target-contract.test.mjs covers) by backing the
// capability-tier owner object with a plain JSON file and recording every write
// to a log.
//
//   get-tier         -> print .tier of the owner in STUB_STATE_FILE
//   get-owner        -> print the whole owner in STUB_STATE_FILE
//   set-tier <tier>  -> swap .tier, keep the rest, log and print the tier
//   set-owner <file> -> replace the whole owner, log and print its tier
//   check-gateway / check-postgres -> "ok"
//
// Env:
//   STUB_STATE_FILE      (required) — holds the owner object
//   STUB_SETTIER_LOG     (required for writes) — append-only call log
//   STUB_FAIL_SET_TIER   (optional) — a tier whose flip must fail (models an
//                        unconfirmed flip): logs a FAIL line, exits non-zero
//   STUB_SET_OWNER_MS    (optional) — how long set-owner takes before it writes

import { readFileSync, appendFileSync, writeFileSync } from 'node:fs';

function requireEnv(name) {
  const value = process.env[name];
  if (typeof value !== 'string' || value.trim().length === 0) {
    process.stderr.write(`stub-target-lib: missing required env ${name}\n`);
    process.exit(1);
  }
  return value;
}

const readOwner = (path) => JSON.parse(readFileSync(path, 'utf8'));

function writeOwner(command, owner) {
  const logFile = requireEnv('STUB_SETTIER_LOG');
  if (process.env.STUB_FAIL_SET_TIER === owner.tier) {
    appendFileSync(logFile, `${command} ${owner.tier} FAIL\n`);
    process.stderr.write(`stub-target-lib: forced failure flipping to '${owner.tier}' (unconfirmed)\n`);
    process.exit(1);
  }
  writeFileSync(requireEnv('STUB_STATE_FILE'), JSON.stringify(owner));
  appendFileSync(logFile, `${command} ${owner.tier} ok\n`);
  process.stdout.write(`${owner.tier}\n`);
}

const [command, argument] = process.argv.slice(2);

switch (command) {
  case 'check-gateway':
  case 'check-postgres':
    process.stdout.write('ok\n');
    break;
  case 'get-tier':
    process.stdout.write(`${readOwner(requireEnv('STUB_STATE_FILE')).tier}\n`);
    break;
  case 'get-owner':
    process.stdout.write(`${JSON.stringify(readOwner(requireEnv('STUB_STATE_FILE')))}\n`);
    break;
  case 'set-tier':
    writeOwner(command, { ...readOwner(requireEnv('STUB_STATE_FILE')), tier: argument });
    break;
  case 'set-owner': {
    const owner = readOwner(argument);
    setTimeout(() => writeOwner(command, owner), Number(process.env.STUB_SET_OWNER_MS ?? 0));
    break;
  }
  default:
    process.stderr.write(`stub-target-lib: unknown command ${command}\n`);
    process.exit(2);
}
