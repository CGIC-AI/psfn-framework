import { describe, expect, it } from 'vitest';

import {
  buildPseudoToolCallCorrectionNote,
  createPseudoToolCallStreamGuard,
  detectPseudoToolCalls,
  takeStreamedText,
} from './pseudo-tool-call-guard.js';
import { convertToLlm } from './messages.js';

// Invented samples that keep the exact shapes models wrote into replies in
// live shakedown rounds (Kimi and GLM primaries); identifiers are fictional.
const REGISTERED = ['identity', 'session', 'north_star', 'image_edit', 'notify'];

describe('detectPseudoToolCalls (psfn-framework-mv4xr)', () => {
  it('detects a tagged dotted call with JSON arguments', () => {
    const reply = 'Finishing the sequence now. <tool_call>identity.rollback_layer({"layer_id":"layer-demo-1","version":1})</tool_call>';
    expect(detectPseudoToolCalls(reply, REGISTERED)).toEqual(['identity']);
  });

  it('detects a tagged JSON object that names a registered tool', () => {
    const reply = 'Emitting the call: <tool_call>{"name": "identity", "args": {"action": "rollback_layer", "version": 1}}</tool_call>';
    expect(detectPseudoToolCalls(reply, REGISTERED)).toEqual(['identity']);
  });

  it('detects the GLM chat-template argument form', () => {
    const reply = '<tool_call>image_edit\n<arg_key>prompt</arg_key>\n<arg_value>add a red scarf</arg_value>\n</tool_call>';
    expect(detectPseudoToolCalls(reply, REGISTERED)).toEqual(['image_edit']);
  });

  it('detects a Kimi special-token call, including the functions. prefix and section wrapper', () => {
    expect(detectPseudoToolCalls('Real call: <|tool_call|> session complete_focus', REGISTERED)).toEqual(['session']);
    const kimi = '<|tool_calls_section_begin|><|tool_call_begin|>functions.north_star:0'
      + '<|tool_call_argument_begin|>{"action": "create", "title": "Demo"}<|tool_call_end|><|tool_calls_section_end|>';
    expect(detectPseudoToolCalls(kimi, REGISTERED)).toEqual(['north_star']);
  });

  it('reports each tool once, in order of first appearance', () => {
    const reply = '<tool_call>north_star.list({})</tool_call> then <tool_call>identity.get_layer({})</tool_call>'
      + ' and again <tool_call>north_star.list({})</tool_call>';
    expect(detectPseudoToolCalls(reply, REGISTERED)).toEqual(['north_star', 'identity']);
  });

  it('ignores markers that are not followed by a registered tool name', () => {
    expect(detectPseudoToolCalls('<tool_call> retry, use a structured call.', REGISTERED)).toEqual([]);
    expect(detectPseudoToolCalls('<tool_call>\n\n<rollback>\n\n<invoke>', REGISTERED)).toEqual([]);
    expect(detectPseudoToolCalls('<tool_call>weather_lookup({"city":"Oslo"})</tool_call>', REGISTERED)).toEqual([]);
    expect(detectPseudoToolCalls('<|tool_call_end|> session ended', REGISTERED)).toEqual([]);
  });

  it('does not misfire on prose, structured data replies, or empty text', () => {
    expect(detectPseudoToolCalls('I used north_star and identity earlier; both worked.', REGISTERED)).toEqual([]);
    expect(detectPseudoToolCalls('{"name": "identity", "created": true}', REGISTERED)).toEqual([]);
    // A toolCall-only assistant message has no text blocks, so its extracted
    // reply text is empty; a real call with empty arguments never reaches text.
    expect(detectPseudoToolCalls('', REGISTERED)).toEqual([]);
    expect(detectPseudoToolCalls('<tool_call>identity.list_layers({})</tool_call>', [])).toEqual([]);
  });
});

describe('takeStreamedText', () => {
  it('is what a reader had seen of a reply that broke off', () => {
    expect(takeStreamedText('I write it down. <tool_call>notify({"text":"see', REGISTERED)).toBe('I write it down. ');
    expect(takeStreamedText('I write it down. <tool_ca', REGISTERED)).toBe('I write it down. ');
    expect(takeStreamedText('3 < 4, and <b>that</b> is', REGISTERED)).toBe('3 < 4, and <b>that</b> is');
  });

  it('reads a very long reply of nothing but brackets at once', () => {
    // A turn that was called off hands its whole reply over in one piece.
    const reply = '<'.repeat(150_000);
    const started = performance.now();
    expect(takeStreamedText(reply, REGISTERED)).toBe(reply.slice(0, -1));
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe('createPseudoToolCallStreamGuard (psfn-framework-kdn5s)', () => {
  /** What is shown after each part of a reply, and at its end. */
  function stream(...parts: string[]): string[] {
    const guard = createPseudoToolCallStreamGuard(REGISTERED);
    return [...parts.map(part => guard.push(part)), guard.flush()];
  }

  it('shows ordinary text the moment it arrives', () => {
    const parts = ['Good ', 'evening. ', 'It is < 5 degrees, ', 'so <b>dress ', 'warmly</b>. I <3 the ', 'identity tool.'];
    expect(stream(...parts)).toEqual([...parts, '']);
  });

  it('holds back only what may still become a call, until it cannot', () => {
    expect(stream('It is ', '<', ' 5 degrees')).toEqual(['It is ', '', '< 5 degrees', '']);
    expect(stream('Use a <t', 'able> or <tool', 'box>.')).toEqual(['Use a ', '<table> or ', '<toolbox>.', '']);
    expect(stream('The tag is <tool_call>', ' followed', ' by JSON.')).toEqual(['The tag is ', '<tool_call> followed', ' by JSON.', '']);
    expect(stream('<tool_call>', 'ident', 'ification({})')).toEqual(['', '', '<tool_call>identification({})', '']);
    expect(stream('<tool_call>{ "name" : ', '"weather', '"}')).toEqual(['', '<tool_call>{ "name" : "weather', '"}', '']);
  });

  it('shows the reply up to the call and nothing of the call', () => {
    expect(stream('Finishing now. <tool', '_call>identity.rollback', '_layer({})</tool_call>', ' All done!'))
      .toEqual(['Finishing now. ', '', '', '', '']);
    expect(stream('Emitting: <tool_call>{"na', 'me": "identity", ', '"args": {}}</tool_call>')).toEqual(['Emitting: ', '', '', '']);
    expect(stream('Real call: <|tool_', 'call|> session complete_focus')).toEqual(['Real call: ', '', '']);
  });

  it('hides the section tag in front of a call as well', () => {
    expect(stream('On it. ', '<|tool_calls_section_begin|>', '<|tool_call_begin|>', 'functions.north_star:0', '<|tool_call_end|>'))
      .toEqual(['On it. ', '', '', '', '', '']);
  });

  it('shows at the end of the reply what never became a call', () => {
    expect(stream('1 <')).toEqual(['1 ', '<']);
    expect(stream('The opening tag is <tool_call>')).toEqual(['The opening tag is ', '<tool_call>']);
    // Complete at the last character: a call, although a longer word was still possible until then.
    expect(stream('<tool_call>', 'notify')).toEqual(['', '', '']);
  });

  it('agrees with the detector on any reply, however it is cut', () => {
    const FRAGMENTS = [
      '<', '|', '|>', '>', 'tool_call', 'tool_calls', '_begin', '_end', '_section', ' ', '\n', 'x', 'Hello. ', '</tool_call>', '<b>',
      '<tool_call>', '<|tool_call_begin|>', '<|tool_calls_section_begin|>', '<|tool_call_end|>',
      'functions.', 'identity', 'iden', 'tity', 'north_star', '_star', '{', '"name"', ':', '"', '.', '({})', '}',
      '<tool_call>identity', '<tool_call> {"name": "session"', '<|tool_calls_section_begin|><|tool_call_begin|>functions.north_star:0',
    ];
    const ENDS_WITH_OPENING_TAG = /<\|?\s*tool_calls?(?:_[a-z]+)*(?<!_end)\s*\|?>\s*$/iu;
    const calls = REGISTERED.flatMap(name => [`<tool_call>functions.${name}`, `<tool_call>{"name":"${name}"`]);
    const completions = ['', ...calls.flatMap(call => Array.from(call, (_letter, index) => call.slice(index)))];
    const canBecomeCall = (text: string) => (
      completions.some(completion => detectPseudoToolCalls(text + completion, REGISTERED).length > 0)
    );

    let seed = 20261224;
    const below = (max: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return Math.floor((seed / 2 ** 32) * max);
    };
    let withCall = 0;
    for (let round = 0; round < 3000; round += 1) {
      const text = Array.from({ length: 1 + below(9) }, () => FRAGMENTS[below(FRAGMENTS.length)]).join('');
      const guard = createPseudoToolCallStreamGuard(REGISTERED);
      let shown = '';
      for (let sent = 0; sent < text.length;) {
        const next = Math.min(text.length, sent + 1 + below(8));
        shown += guard.push(text.slice(sent, next));
        sent = next;
        const held = text.slice(shown.length, sent);
        expect(held === '' || canBecomeCall(held), `${JSON.stringify(held)} held back in ${JSON.stringify(text)}`).toBe(true);
      }
      shown += guard.flush();

      const detected = detectPseudoToolCalls(text, REGISTERED);
      if (detected.length === 0) {
        expect(shown).toBe(text);
        continue;
      }
      withCall += 1;
      const hidden = text.slice(shown.length);
      expect(shown + hidden).toBe(text);
      expect(detectPseudoToolCalls(shown, REGISTERED), JSON.stringify(text)).toEqual([]);
      expect(detectPseudoToolCalls(hidden, REGISTERED), JSON.stringify(text)).toEqual(detected);
      expect(shown, JSON.stringify(text)).not.toMatch(ENDS_WITH_OPENING_TAG);
    }
    expect(withCall).toBeGreaterThan(300);
  });
});

describe('buildPseudoToolCallCorrectionNote', () => {
  it('names the tools and reaches the model as a runtime note', () => {
    const note = buildPseudoToolCallCorrectionNote(['identity']);
    expect(note.content).toContain('identity');
    expect(note.content).toContain('never executed');
    const [llmMessage] = convertToLlm([note]);
    expect(llmMessage?.role).toBe('user');
    expect(JSON.stringify(llmMessage?.content)).toContain('make a real tool call now');
  });
});
