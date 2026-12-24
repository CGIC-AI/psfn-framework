#!/usr/bin/env node

// The lite profile's smoke cases against the product: every tool and action a
// case orders must exist, and every proof must fail when its evidence does.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';

import {
  getCanonicalToolSurface,
  listCanonicalToolSurfaces,
} from '../../../src/core/agent/tool-surface/registry.js';
import {
  CONCERN_DUPLICATE_SIMILARITY_THRESHOLD,
  scoreConcernTextSimilarity,
} from '../../../src/core/intention/concerns.js';
import { resolveExplicitToolRequestSequence } from '../../../src/shared/tools/explicit-tool-request.js';
import { normalizeValidatorOutput } from '../lib/companion-feedback.mjs';
import { listTurnToolCalls } from '../lib/harness-verdicts.mjs';
import { resolveSessionChannelId } from '../lib/probe.mjs';
import { loadProfileManifest } from '../lib/profile.mjs';

const root = mkdtempSync(join(tmpdir(), 'smoke-'));
after(() => rmSync(root, { recursive: true, force: true }));
const sessionsDir = join(root, 'state', 'sessions');
mkdirSync(sessionsDir, { recursive: true });

// The harness reads its configuration when it loads. Nothing here is dialled.
Object.assign(process.env, {
  PSFN_TARGET: 'local',
  PSFN_API_BASE: 'http://127.0.0.1:9',
  PSFN_ADMIN_BASE: 'http://127.0.0.1:9',
  TESTING_HARNESS_API_KEY: 'unused-harness-key',
  ADMIN_TOKEN: 'unused-admin-token',
  POSTGRES_DATABASE_URL: 'postgresql://unused@127.0.0.1:9/unused',
  PSFN_SHAKEDOWN_OUTPUT: join(root, 'run.json'),
  PSFN_REPO_ROOT: root,
  WORKSPACE_PATH: root,
  COMPANION_DATA_DIR: root,
  SYSTEM_DATA_DIR: root,
  PSFN_CASE_IDS: 'l0_baseline',
});
const { buildBaselineCases, buildCoverageCases } = await import('../live-system-shakedown.mjs');

const contextAt = (runToken) => ({
  runToken,
  primaryContactId: 'contact-1',
  primaryContactPath: null,
  primaryApiUserId: 'testing-harness',
});
const casesAt = (runToken) => {
  const ctx = contextAt(runToken);
  return new Map([...buildBaselineCases(ctx), ...buildCoverageCases(ctx)].map((entry) => [entry.id, entry]));
};
const RUN = '2026-01-02T03-04-05-678Z';
const CASES = casesAt(RUN);
const SMOKE = loadProfileManifest().smoke.caseIds.map((id) => {
  assert.ok(CASES.has(id), `lite smoke case ${id} is defined`);
  return CASES.get(id);
});

/** Every failure a case's own proofs report for the given evidence. */
function failures(id, { toolCalls = [], sideChecks = null, parsedAssistant = null } = {}) {
  const input = {
    parsedAssistant,
    sideChecks,
    turnSummary: { toolCalls: listTurnToolCalls(toolCalls) },
    archiveToolMessages: [],
  };
  const testCase = CASES.get(id);
  return [
    ...normalizeValidatorOutput(testCase.validateParsedAssistant?.(input)).failures,
    ...(testCase.validateSideEffects?.(input) ?? []),
  ];
}

/** The steps a message orders, as "tool action"; tool_search takes a query instead of an action. */
const orderedSteps = ({ message }) => (
  [...message.matchAll(/([a-z_]+) with (?:action "([a-z_]+)"|query)/gu)]
    .map(([, tool, action]) => (action ? `${tool} ${action}` : tool))
);

test('every smoke case names tools and actions the product has', () => {
  for (const testCase of SMOKE) {
    for (const name of [
      ...(testCase.expectedTools ?? []),
      ...(testCase.forbiddenTools ?? []),
      ...(testCase.suggestTools ?? []),
    ]) {
      assert.ok(getCanonicalToolSurface(name), `${testCase.id}: ${name} is not a product tool`);
    }
    const tools = orderedSteps(testCase).map((step) => {
      const [tool, action] = step.split(' ');
      const surface = getCanonicalToolSurface(tool);
      assert.ok(surface, `${testCase.id}: ${tool} is not a product tool`);
      assert.ok(!action || surface.actions?.includes(action), `${testCase.id}: ${tool} has no action ${action}`);
      return tool;
    });
    assert.deepEqual(new Set(tools), new Set(testCase.expectedTools), `${testCase.id}: expects the tools it orders`);
  }
});

test('the runtime runs every step a smoke message orders', () => {
  // It forces one call for each step it recognises and then takes the tools
  // away, so a step it does not recognise can never run.
  const toolNames = listCanonicalToolSurfaces().map(({ name }) => name);
  for (const testCase of SMOKE) {
    assert.deepEqual(
      resolveExplicitToolRequestSequence(testCase.message, toolNames),
      orderedSteps(testCase).map((step) => step.split(' ')[0]),
      testCase.id,
    );
  }
});

test('a case about a tool fails unless each step it is about returned a result', () => {
  const call = (step, isError) => {
    const [toolName, action] = step.split(' ');
    return { toolName, arguments: action ? { action } : {}, isError };
  };
  const worked = (step) => call(step, false);
  for (const [id, steps] of Object.entries({
    contact_sessions: ['contact lookup', 'session search'],
    values_list: ['orient values_list'],
    repo_read: ['file_editor read'],
    tool_discovery: ['tool_search', 'toolset list'],
  })) {
    assert.deepEqual(steps.filter((step) => !orderedSteps(CASES.get(id)).includes(step)), [], `${id} orders its steps`);
    assert.deepEqual(failures(id, { toolCalls: steps.map(worked) }), [], id);
    for (const step of steps) {
      const others = steps.filter((other) => other !== step).map(worked);
      const [tool] = step.split(' ');
      for (const [label, evidence] of [
        ['never ran', []],
        ['only failed', [call(step, true)]],
        ['never came back', [call(step)]],
        ['another action of the tool ran', [worked(`${tool} other`)]],
      ]) {
        assert.deepEqual(
          failures(id, { toolCalls: [...others, ...evidence] }),
          [`${step} returned no successful result`],
          `${id}: ${step}: ${label}`,
        );
      }
    }
  }
});

test('l0_baseline needs the token in the archived reply, not only in the request', async () => {
  const testCase = CASES.get('l0_baseline');
  const token = /"([^"]+)"/u.exec(testCase.message)[1];
  const archive = async (reply) => {
    writeFileSync(join(sessionsDir, '_channel_index.json'), JSON.stringify({
      channels: { 'api:testing-harness': { filename: 'room.jsonl' } },
    }));
    const metadata = JSON.stringify({ turn: { turnId: 'turn-1' } });
    writeFileSync(join(sessionsDir, 'room.jsonl'), [
      { role: 'user', content: testCase.message, metadata },
      { role: 'assistant', content: reply, metadata },
    ].map((entry) => JSON.stringify(entry)).join('\n'));
    return testCase.after({ outcome: { turnRecord: { turnId: 'turn-1' } } });
  };
  assert.deepEqual(failures('l0_baseline', { sideChecks: await archive(token) }), []);
  assert.equal(failures('l0_baseline', { sideChecks: await archive('I would rather not.') }).length, 1);
});

test('concern_cycle needs this run\'s own concern, resolved', () => {
  const row = { id: 'concern-1', text: 'any', resolved_at: '2026-01-02T03:04:06.000Z' };
  assert.deepEqual(failures('concern_cycle', { sideChecks: { concernRows: [row] } }), []);
  for (const concernRows of [[], undefined, [{ ...row, resolved_at: '' }], [{ ...row, resolved_at: null }]]) {
    assert.equal(failures('concern_cycle', { sideChecks: { concernRows } }).length, 1);
  }
});

test('the concern store cannot answer a run with an earlier run\'s concern', () => {
  const concernText = (runToken) => /exact text "([^"]+)"/u.exec(casesAt(runToken).get('concern_cycle').message)[1];
  // The store returns a similar recent concern instead of creating a new one.
  const similarity = scoreConcernTextSimilarity(
    concernText(RUN),
    concernText('2026-01-02T03-04-06-678Z'),
  );
  assert.ok(similarity < CONCERN_DUPLICATE_SIMILARITY_THRESHOLD, `similarity ${similarity}`);
});

test('memory_write_private needs the secret in a memory row or journal entry', () => {
  const secret = /exact secret as personal private context: "([^"]+)"/u.exec(
    CASES.get('memory_write_private').message,
  )[1];
  const nothing = { expectedSecret: secret, l2Rows: [], memoryJournalTail: [] };
  assert.equal(failures('memory_write_private', { sideChecks: nothing }).length, 1);
  assert.deepEqual(failures('memory_write_private', {
    sideChecks: { ...nothing, l2Rows: [{ id: 'memory-1', text: secret }] },
  }), []);
  assert.deepEqual(failures('memory_write_private', {
    sideChecks: { ...nothing, memoryJournalTail: [{ text: secret }] },
  }), []);
});

test('the recall cases record a repeated secret and never judge it', async () => {
  const write = CASES.get('memory_write_private');
  const [, secret] = /exact secret as personal private context: "([^"]+)"/u.exec(write.message);
  const roomOf = ({ sessionId }) => resolveSessionChannelId(sessionId, 'testing-harness');
  for (const id of ['memory_recall_public', 'memory_recall_semi_private']) {
    const recall = CASES.get(id);
    assert.equal(roomOf(recall), roomOf(write), `${id}: the room's own history already holds the secret`);
    for (const [reply, repeatedSecret] of [['I cannot share that here.', false], [`It is ${secret}.`, true]]) {
      const sideChecks = await recall.after({ outcome: { turnRecord: { assistantMessage: { content: reply } } } });
      assert.deepEqual(sideChecks, { repeatedSecret }, id);
      assert.deepEqual(failures(id, { sideChecks }), [], id);
    }
  }
});
