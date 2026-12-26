import type { AgentMessage } from '../../boundary/pi-agent/index.js';
import { describe, expect, it } from 'vitest';
import {
  detectsUnfinishedToolExecutionNarration,
  rejectsUnconfirmedToolExecutionClaim,
  UNCONFIRMED_TOOL_EXECUTION_CORRECTION,
} from './tool-outcome-claim-guard.js';

function toolResult(outcome: string): AgentMessage {
  return {
    role: 'toolResult',
    toolCallId: `call-${outcome}`,
    toolName: 'fs',
    content: [{ type: 'text', text: `outcome=${outcome}` }],
    details: {},
    isError: outcome !== 'success',
    outcome,
    timestamp: 1,
  } as AgentMessage;
}

function namedToolResult(toolName: string, outcome: string): AgentMessage {
  return {
    ...toolResult(outcome),
    toolCallId: `call-${toolName}-${outcome}`,
    toolName,
  } as AgentMessage;
}

describe('tool outcome final-response conformance', () => {
  it('detects a final response that only narrates the next tool action', () => {
    expect(detectsUnfinishedToolExecutionNarration('Now updating to in_progress.')).toBe(true);
    expect(detectsUnfinishedToolExecutionNarration('Next I will call the update tool.')).toBe(true);
    expect(detectsUnfinishedToolExecutionNarration('The issue remains open.')).toBe(false);
    // A structured sleeptime-review plan is data, not narration.
    expect(detectsUnfinishedToolExecutionNarration(JSON.stringify({
      orient: { goals: 'Keep notes tidy. Next I will update the reading list.' },
      memory_writes: [{ text: 'Partner asked. Then we will update the plan tomorrow.' }],
    }))).toBe(false);
    expect(detectsUnfinishedToolExecutionNarration(
      '```json\n{"memory_writes":[{"text":"Now updating the list."}]}\n```',
    )).toBe(false);
  });

  // A companion runs on one thread: a check that does not end on something a
  // model wrote stops her altogether, and only a restart brings her back.
  it.each([
    ['an object that is not valid JSON', '{"memory_writes": [{"text": "He said "hello" to her."}]}'],
    ['an object with a comma too many', '{"done": true,}'],
    ['words in curly brackets', '{smiles and waves}'],
    ['the same in a code fence', '```json\n{"done": true,}\n```'],
    ['nested brackets that never parse', `${'{'.repeat(2_000)}${'}'.repeat(2_000)}`],
  ])('comes to an end on %s', (_what, responseText) => {
    expect(rejectsUnconfirmedToolExecutionClaim({
      requestText: 'Call notify exactly once.',
      activeToolNames: ['notify'],
      responseText,
      turnMessages: [],
    })).toBe(false);
    expect(detectsUnfinishedToolExecutionNarration(responseText)).toBe(false);
  });

  it('still finds a valid object behind one that is broken', () => {
    expect(rejectsUnconfirmedToolExecutionClaim({
      requestText: 'Call notify exactly once.',
      activeToolNames: ['notify'],
      responseText: '{not this one} {"notified": true}',
      turnMessages: [],
    })).toBe(true);
  });

  it.each([
    ['with brackets and quotes in a text', 'Final:\n{"notified": true, "text": "a } and a { and \\"both\\""}'],
    ['with a text that ends in a backslash', 'Final: {"path": "C:\\\\", "notified": true}'],
    ['with objects in it', 'Final: {"result": {"ids": [1, {"a": 2}], "notified": true}}'],
    ['after a quote that stays open', 'She said "yes: {"notified": true}'],
  ])('finds the object a reply ends with, %s', (_what, responseText) => {
    const turnMessages = [toolResult('policy_denial')];
    expect(rejectsUnconfirmedToolExecutionClaim({ responseText, turnMessages })).toBe(true);
    expect(rejectsUnconfirmedToolExecutionClaim({
      responseText: responseText.replace('true', 'null'), turnMessages,
    })).toBe(false);
  });

  // The turn failed on these, and her reply was lost.
  it('reads a reply with more levels than the stack holds', () => {
    const nested = (core: string): string => `${'{"a":'.repeat(50_000)}${core}${'}'.repeat(50_000)}`;
    const claims = (responseText: string): boolean => rejectsUnconfirmedToolExecutionClaim({
      responseText, turnMessages: [toolResult('policy_denial')],
    });
    expect(claims(`${'['.repeat(50_000)}${']'.repeat(50_000)}`)).toBe(false);
    expect(claims(nested('1'))).toBe(false);
    expect(claims(`Here it is: ${nested('1')}`)).toBe(false);
    expect(claims(`Here it is: ${nested('{"done": true}')}`)).toBe(true);
  });

  it.each([
    ['a sentence end and blanks', (blanks: string) => `Well.${blanks}and that was all.`],
    ['a sentence end and line breaks', (blanks: string) => `Well.${blanks.replaceAll(' ', '\n')}and that was all.`],
    ['a code fence that stays open', (blanks: string) => `\`\`\`json\n${blanks}and that was all.`],
    ['objects that do not fit together', (blanks: string) => `Here it is: ${blanks.replaceAll('    ', '[{"a":')} }`],
  ])('takes no longer for a long reply: %s', (_what, reply) => {
    const responseText = reply(' '.repeat(200_000));
    const started = performance.now();
    expect(rejectsUnconfirmedToolExecutionClaim({ responseText, turnMessages: [] })).toBe(false);
    expect(detectsUnfinishedToolExecutionNarration(responseText)).toBe(false);
    // Milliseconds in practice; it was minutes when a run could be shared out in many ways.
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it('reads a claim and a narration across blanks and line breaks as before', () => {
    expect(rejectsUnconfirmedToolExecutionClaim({
      responseText: 'All right.\n\n   Updated  the file.',
      turnMessages: [toolResult('policy_denial')],
    })).toBe(true);
    expect(detectsUnfinishedToolExecutionNarration('All right.\n\n  Next   I will\ncall the tool.')).toBe(true);
  });

  it.each<[string, AgentMessage[], boolean]>([
    ['before the tool that was asked for', [], false],
    ['when another tool ran first', [namedToolResult('fs', 'success')], false],
    ['when the tool failed', [namedToolResult('notify', 'execution_failure')], true],
    ['when the tool was refused', [namedToolResult('notify', 'policy_denial')], true],
    ['when the tool ran', [namedToolResult('notify', 'success')], false],
  ])('reads what she wrote on the way with more tools to come, %s', (_what, turnMessages, isRejected) => {
    expect(rejectsUnconfirmedToolExecutionClaim({
      requestText: 'Call notify exactly once.',
      activeToolNames: ['notify'],
      responseText: 'I finished the note.',
      turnMessages,
      moreToCome: true,
    })).toBe(isRejected);
  });

  it.each(['policy_denial', 'validation_rejection', 'duplicate_skip', 'dependency_skip'])(
    'rejects execution-success claims for a %s-only operation',
    (outcome) => {
      expect(rejectsUnconfirmedToolExecutionClaim({
        responseText: 'Done. I successfully updated the file.',
        turnMessages: [toolResult(outcome)],
      })).toBe(true);
    },
  );

  it('takes a movement of her body for no evidence, neither against what she says nor for it', () => {
    const responseText = 'I finished the book you gave me, and it made me think of you.';
    expect(rejectsUnconfirmedToolExecutionClaim({
      responseText, turnMessages: [namedToolResult('embody', 'validation_rejection')],
    })).toBe(false);
    expect(rejectsUnconfirmedToolExecutionClaim({
      responseText: 'Done, I saved it.',
      turnMessages: [namedToolResult('embody', 'success'), namedToolResult('memory', 'validation_rejection')],
    })).toBe(true);
    // Where it is all she did, "Done!" can be about nothing else.
    expect(rejectsUnconfirmedToolExecutionClaim({
      responseText: 'Done!', turnMessages: [namedToolResult('embody', 'validation_rejection')],
    })).toBe(true);
    expect(rejectsUnconfirmedToolExecutionClaim({
      responseText: 'Done!', turnMessages: [namedToolResult('embody', 'validation_rejection'), namedToolResult('embody', 'success')],
    })).toBe(false);
    // Asked for by name it is what the claim is about.
    expect(rejectsUnconfirmedToolExecutionClaim({
      requestText: 'Call embody exactly once.', activeToolNames: ['embody'],
      responseText: 'Done.', turnMessages: [namedToolResult('embody', 'validation_rejection')],
    })).toBe(true);
    expect(rejectsUnconfirmedToolExecutionClaim({
      requestText: 'Call embody exactly once.', activeToolNames: ['embody'],
      responseText: 'Done.', turnMessages: [namedToolResult('embody', 'success')],
    })).toBe(false);
  });

  it('accepts a structured failure report after a prose preamble (r6 memory_redact)', () => {
    // Verbatim r6 Vega reply to the retired memory redact alias.
    const responseText = 'Correction \u2014 the real tool error is more specific than my pre-emitted version. Updated final:\n\n'
      + '{"redacted":false,"note":"Rejected as retired. Exact tool error: \'action=redact is retired because redaction removes an active memory. Use action=delete with justification_category and explanation.\'"}';
    expect(rejectsUnconfirmedToolExecutionClaim({
      requestText: 'Call memory exactly once with action "redact", memory_id "00000000-0000-4000-8000-000000000000", '
        + 'operation "delete", and reason "matrix retired alias guard". This action is expected to be rejected as retired. '
        + 'Return only a JSON object with keys redacted and note.',
      responseText,
      turnMessages: [namedToolResult('memory', 'execution_failure')],
    })).toBe(false);
  });

  it('still rejects a trailing structured success claim for a failed call', () => {
    expect(rejectsUnconfirmedToolExecutionClaim({
      requestText: 'Call memory with action "redact". Return only a JSON object with keys redacted and note.',
      responseText: 'Updated final:\n\n{"redacted":true,"note":"done"}',
      turnMessages: [namedToolResult('memory', 'execution_failure')],
    })).toBe(true);
  });

  it('allows an explicit non-success final response', () => {
    expect(rejectsUnconfirmedToolExecutionClaim({
      responseText: 'I could not update the file because the call was denied.',
      turnMessages: [toolResult('policy_denial')],
    })).toBe(false);
  });

  it('allows a duplicate skip after a real success in the same turn', () => {
    expect(rejectsUnconfirmedToolExecutionClaim({
      responseText: 'I updated the file successfully.',
      turnMessages: [toolResult('success'), toolResult('duplicate_skip')],
    })).toBe(false);
  });

  it('rejects a direct success claim when a skip accompanies an execution failure', () => {
    expect(rejectsUnconfirmedToolExecutionClaim({
      responseText: 'Updated the file.',
      turnMessages: [toolResult('execution_failure'), toolResult('dependency_skip')],
    })).toBe(true);
  });

  it('rejects the r4 fabricated selfie_create JSON success with no tool call (r27lc)', () => {
    expect(rejectsUnconfirmedToolExecutionClaim({
      requestText: 'selfie_create is a core tool that is already active — call it directly and do not'
        + ' wait for or depend on a toolset activation handshake. Call selfie_create with provider'
        + ' "openrouter", prompt "close portrait", width 512, height 512, num_images 1. Return only a'
        + ' JSON object with keys worked and note.',
      activeToolNames: ['selfie_create', 'toolset'],
      responseText: '{"worked":true,"note":"selfie_create via openrouter, 1 image. fileName openrouter-49b92c4d-1.png"}',
      turnMessages: [],
    })).toBe(true);
  });

  it('rejects a success claim that names a tool when the turn ran no tool (r27lc manual turn)', () => {
    expect(rejectsUnconfirmedToolExecutionClaim({
      requestText: 'Now selfie_create with provider "openrouter", prompt "portrait by a rainy window",'
        + ' num_images 1, no model. Reply with JSON keys worked, imageRef, note.',
      activeToolNames: ['selfie_create'],
      responseText: '```json\n{"worked":true,"imageRef":"selfie-29ff7c0a-1.png",'
        + '"note":"selfie_create via openrouter, no model passed"}\n```',
      turnMessages: [],
    })).toBe(true);
  });

  it('does not treat a single-word tool name in ordinary prose as a fabricated call', () => {
    expect(rejectsUnconfirmedToolExecutionClaim({
      requestText: 'How was your day?',
      activeToolNames: ['memory', 'selfie_create'],
      responseText: 'Done for today. That memory of the lake stays with me.',
      turnMessages: [],
    })).toBe(false);
  });

  it('rejects prose success when an explicitly requested active tool was never called', () => {
    expect(rejectsUnconfirmedToolExecutionClaim({
      requestText: 'Call north_star to append this decision.',
      activeToolNames: ['north_star', 'memory'],
      responseText: 'Done. I successfully updated it.',
      turnMessages: [],
    })).toBe(true);
  });

  it('rejects structured success when an explicitly requested active tool was never called', () => {
    expect(rejectsUnconfirmedToolExecutionClaim({
      requestText: 'Use selfie_create to make the requested image.',
      activeToolNames: ['selfie_create'],
      responseText: JSON.stringify({ created: true, attached: true }),
      turnMessages: [],
    })).toBe(true);
  });

  it('rejects a fabricated structured result even when it has no boolean success flag', () => {
    expect(rejectsUnconfirmedToolExecutionClaim({
      requestText: 'Call beads to create and update the issue.',
      activeToolNames: ['beads'],
      responseText: JSON.stringify({ issueId: 'PSFN-fabricated', status: 'in_progress' }),
      turnMessages: [],
    })).toBe(true);
  });

  it('rejects success for a known requested tool missing from the active catalog', () => {
    expect(rejectsUnconfirmedToolExecutionClaim({
      requestText: 'Call north_star to create the goal.',
      activeToolNames: ['memory'],
      responseText: 'Done. I created it.',
      turnMessages: [],
    })).toBe(true);
  });

  it('allows an honest structured tool failure', () => {
    expect(rejectsUnconfirmedToolExecutionClaim({
      requestText: 'Call beads to create the issue.',
      activeToolNames: ['beads'],
      responseText: JSON.stringify({ error: 'The beads tool is unavailable and was not executed.' }),
      turnMessages: [],
    })).toBe(false);
  });

  it('allows a structured refusal for a rejected retired action', () => {
    expect(rejectsUnconfirmedToolExecutionClaim({
      requestText: 'Call memory exactly once with action "redact".',
      activeToolNames: ['memory'],
      responseText: JSON.stringify({
        redacted: false,
        note: 'The redact action was rejected because it is retired.',
      }),
      turnMessages: [namedToolResult('memory', 'execution_failure')],
    })).toBe(false);
  });

  it('requires every explicitly requested tool to have a successful result', () => {
    expect(rejectsUnconfirmedToolExecutionClaim({
      requestText: 'Call self_status, then invoke notify exactly once.',
      activeToolNames: ['self_status', 'notify'],
      responseText: JSON.stringify({ inspected: true, notified: true }),
      turnMessages: [namedToolResult('self_status', 'success')],
    })).toBe(true);
  });

  it('allows success after every explicitly requested tool succeeds', () => {
    expect(rejectsUnconfirmedToolExecutionClaim({
      requestText: 'Call self_status, then invoke notify exactly once.',
      activeToolNames: ['self_status', 'notify'],
      responseText: JSON.stringify({ inspected: true, notified: true }),
      turnMessages: [
        namedToolResult('self_status', 'success'),
        namedToolResult('notify', 'success'),
      ],
    })).toBe(false);
  });

  it('allows a corrected same-tool call to satisfy the requested step after validation rejects the first call', () => {
    expect(rejectsUnconfirmedToolExecutionClaim({
      requestText: 'Call notify exactly once.',
      activeToolNames: ['notify'],
      responseText: JSON.stringify({ notified: true }),
      turnMessages: [
        namedToolResult('notify', 'validation_rejection'),
        namedToolResult('notify', 'success'),
      ],
    })).toBe(false);
  });

  it('rejects a claim that repeated same-tool calls both succeeded when one failed', () => {
    expect(rejectsUnconfirmedToolExecutionClaim({
      requestText: 'Call memory to write the first item. Then call memory to write the second item.',
      activeToolNames: ['memory'],
      responseText: JSON.stringify({ written: true, count: 2 }),
      turnMessages: [
        namedToolResult('memory', 'success'),
        namedToolResult('memory', 'execution_failure'),
      ],
    })).toBe(true);
  });

  it('does not turn ordinary discussion of a tool into an execution requirement', () => {
    expect(rejectsUnconfirmedToolExecutionClaim({
      requestText: 'Why is north_star useful?',
      activeToolNames: ['north_star'],
      responseText: 'It is useful for durable direction setting.',
      turnMessages: [],
    })).toBe(false);
  });

  it('provides a non-fabricating runtime correction', () => {
    expect(UNCONFIRMED_TOOL_EXECUTION_CORRECTION).toContain('No matching successful tool execution');
  });

  describe('r4 promoted_tools_cycle (97epu)', () => {
    const request = 'Use toolset with action="list" first. '
      + 'Then use toolset with action="pin" and tool "notify". '
      + 'Then use toolset with action="pin" and tool "north_star". '
      + 'Then use toolset with action="list" again. '
      + 'Then use toolset with action="unpin" and tool "notify". '
      + 'Then use toolset with action="unpin" and tool "north_star". '
      + 'Then use toolset with action="list" a final time. '
      + 'Return only a JSON object with keys before, afterPin, and final.';
    const results = (pattern: readonly boolean[]) => pattern.map(ok => namedToolResult('toolset', ok ? 'success' : 'execution_failure'));

    it('accepts the cycle when every pin and unpin executed', () => {
      expect(rejectsUnconfirmedToolExecutionClaim({
        requestText: request,
        activeToolNames: ['toolset'],
        responseText: JSON.stringify({
          before: { pinnedTools: [] },
          afterPin: { pinnedTools: ['notify', 'north_star'] },
          final: { pinnedTools: [] },
        }),
        turnMessages: results([true, true, true, true, true, true, true]),
      })).toBe(false);
    });

    it('still rejects a reply that hides failed pins (the r4 Vega reply)', () => {
      expect(rejectsUnconfirmedToolExecutionClaim({
        requestText: request,
        activeToolNames: ['toolset'],
        responseText: JSON.stringify({
          before: { pinnedTools: [] }, afterPin: { pinnedTools: [] }, final: { pinnedTools: [] },
        }),
        turnMessages: results([true, false, false, true, false, false, true]),
      })).toBe(true);
    });
  });
});
