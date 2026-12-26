import { describe, expect, it } from 'vitest';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { AgentMessage } from '../../../boundary/pi-agent/index.js';
import { fromPartial } from '@total-typescript/shoehorn';
import { MISSING_IMAGE_ATTACHMENT_CORRECTION } from '../../../primitives/images/attachment-claim-guard.js';
import { correctImageAttachmentClaims, correctToolExecutionClaims, endsWithUnfinishedNarration, findUnmadeToolCalls } from './reply-parts.js';

const wrote = (text: string) => fromPartial<AssistantMessage>({ role: 'assistant', content: [{ type: 'text', text }] });
const result = (toolName: string, outcome: string) => fromPartial<AgentMessage>({
  role: 'toolResult', toolName, outcome, content: [], isError: outcome !== 'success',
});

describe('her last words, when she writes none after the tool', () => {
  const lastWords = (text: string, toolName: string, outcome: string) => {
    const message = wrote(text);
    return { parts: [{ text, message }], turnMessages: [message, result(toolName, outcome), wrote('')] };
  };

  it('answer for the tool that was refused with them', () => {
    const { parts, turnMessages } = lastWords('I saved it.', 'notes', 'policy_denial');
    expect(correctToolExecutionClaims(parts, { requestText: '', activeToolNames: ['notes'], turnMessages, correction: 'No.' }))
      .toEqual({ parts: [{ text: 'No.', message: parts[0]!.message }], rejected: true });
  });

  it('call a tool as text only when no call to it came with them', () => {
    const call = '<tool_call>ledger({"text":"seeds"})</tool_call>';
    const made = lastWords(call, 'ledger', 'success');
    const unmade = lastWords(call, 'notes', 'success');
    expect(findUnmadeToolCalls(made.parts, made.turnMessages, ['ledger', 'notes'])).toEqual([]);
    expect(findUnmadeToolCalls(unmade.parts, unmade.turnMessages, ['ledger', 'notes'])).toEqual(['ledger']);
  });

  it('announce no action that is still open', () => {
    const { parts, turnMessages } = lastWords("I'll send it now.", 'notes', 'success');
    expect(endsWithUnfinishedNarration(parts, turnMessages)).toBe(false);
    expect(endsWithUnfinishedNarration(parts, turnMessages.slice(0, 1))).toBe(true);
  });
});

describe('what she wrote before a tool that somebody asked for by name', () => {
  it('is no claim about it, and the answer after it still is', () => {
    const draft = { text: 'I finished the draft.', message: wrote('I finished the draft.') };
    const honest = { text: 'I was not allowed to.', message: wrote('I was not allowed to.') };
    const claim = { text: 'I saved it.', message: wrote('I saved it.') };
    const check = (answer: typeof draft) => correctToolExecutionClaims([draft, answer], {
      requestText: 'Call notes exactly once.', activeToolNames: ['notes'], correction: 'No.',
      turnMessages: [draft.message, result('notes', 'policy_denial'), answer.message],
    });
    expect(check(honest)).toEqual({ parts: [draft, honest], rejected: false });
    expect(check(claim)).toEqual({ parts: [draft, { ...claim, text: 'No.' }], rejected: true });
  });
});

describe('a picture that is not there', () => {
  it('is left out of the reply, and corrected when nothing else is left', () => {
    const claim = { text: "Here's your selfie!" };
    const other = { text: 'The camera is broken.' };
    expect(correctImageAttachmentClaims([claim, other], 0)).toEqual({ parts: [other], rejected: true });
    expect(correctImageAttachmentClaims([claim, claim], 0)).toEqual({ parts: [{ text: MISSING_IMAGE_ATTACHMENT_CORRECTION }], rejected: true });
    expect(correctImageAttachmentClaims([claim, other], 1)).toEqual({ parts: [claim, other], rejected: false });
  });
});
