import { describe, expect, it } from 'vitest';
import {
  buildExtractionNamingGuidance,
  detectDurableMemoryParticipantPlaceholders,
  normalizeDurableMemoryText,
  normalizeExtractedFactParticipantNames,
  resolveExtractionParticipantNames,
} from './naming.js';
import type { ExtractedFact } from '../types.js';

function factWithText(text: string): ExtractedFact {
  return {
    text,
    type: 'relational',
    importance: 0.9,
    emotionalValence: 0.6,
    confidence: 0.95,
    tags: ['trust'],
  };
}

describe('resolveExtractionParticipantNames', () => {
  it('prefers canonical contact name and configured companion names over generic labels', () => {
    const names = resolveExtractionParticipantNames({
      entries: [
        {
          id: 1,
          channelId: 'psfn-amica:test',
          role: 'user',
          content: 'hello',
          authorName: 'user',
          timestamp: 1,
        },
        {
          id: 2,
          channelId: 'psfn-amica:test',
          role: 'assistant',
          content: 'hi',
          authorName: 'assistant',
          timestamp: 2,
        },
      ],
      canonicalContactName: 'Alex',
      companionName: 'Lyra',
    });

    expect(names).toEqual({
      userName: 'Alex',
      companionName: 'Lyra',
    });
  });

  it('falls back to recent non-generic speaker names from the transcript', () => {
    const names = resolveExtractionParticipantNames({
      entries: [
        {
          id: 1,
          channelId: 'psfn-amica:test',
          role: 'user',
          content: 'hello',
          authorName: 'Alex',
          timestamp: 1,
        },
        {
          id: 2,
          channelId: 'psfn-amica:test',
          role: 'assistant',
          content: 'hi',
          authorName: 'Lyra',
          timestamp: 2,
        },
      ],
      canonicalContactName: 'user',
      companionName: 'assistant',
    });

    expect(names).toEqual({
      userName: 'Alex',
      companionName: 'Lyra',
    });
  });
});

describe('detectDurableMemoryParticipantPlaceholders', () => {
  it('detects generic labels and raw participant macros without matching hyphenated words', () => {
    expect(detectDurableMemoryParticipantPlaceholders(
      "The user trusts {{char}} and companion's patience.",
    )).toEqual({
      user: true,
      companion: true,
      userMacros: [],
      companionMacros: ['{{char}}'],
      hasAny: true,
    });

    expect(detectDurableMemoryParticipantPlaceholders(
      'The user-centric interface reduced friction.',
    )).toEqual({
      user: false,
      companion: false,
      userMacros: [],
      companionMacros: [],
      hasAny: false,
    });
  });

  it('does not treat bare assistant/companion/user nouns as placeholders', () => {
    expect(detectDurableMemoryParticipantPlaceholders(
      'The research assistant helped the power user with companion planting.',
    )).toEqual({
      user: false,
      companion: false,
      userMacros: [],
      companionMacros: [],
      hasAny: false,
    });

    expect(detectDurableMemoryParticipantPlaceholders(
      'The assistant manager reviewed the user interface while the companion animal slept.',
    )).toEqual({
      user: false,
      companion: false,
      userMacros: [],
      companionMacros: [],
      hasAny: false,
    });
  });
});

describe('normalizeExtractedFactParticipantNames', () => {
  it('rewrites generic user and companion labels to real names', () => {
    const result = normalizeExtractedFactParticipantNames(factWithText(
      "The user trusts the companion's patience and the assistant's warmth.",
    ), {
      userName: 'Alex',
      companionName: 'Lyra',
    });

    expect(result.accepted).toBe(true);
    if (!result.accepted) throw new Error('expected fact to pass participant name hygiene');
    expect(result.fact.text).toBe("Alex trusts Lyra's patience and Lyra's warmth.");
  });

  it('leaves definite ordinary assistant, companion, and user noun phrases unchanged', () => {
    const result = normalizeDurableMemoryText(
      'The assistant manager approved the user interface while the companion animal slept.',
      {
        userName: 'Alex',
        companionName: 'Lyra',
      },
    );

    expect(result).toEqual({
      accepted: true,
      text: 'The assistant manager approved the user interface while the companion animal slept.',
      changed: false,
    });
  });

  it('rewrites raw character-card macros to resolved participant names', () => {
    const result = normalizeExtractedFactParticipantNames(factWithText(
      "{{user}} trusts {{char}}'s patience and {{assistant}}'s warmth.",
    ), {
      userName: 'Alex',
      companionName: 'Lyra',
    });

    expect(result.accepted).toBe(true);
    if (!result.accepted) throw new Error('expected macros to resolve');
    expect(result.fact.text).toBe("Alex trusts Lyra's patience and Lyra's warmth.");
  });

  it('collapses duplicate companion names from repeated macros', () => {
    const result = normalizeExtractedFactParticipantNames(factWithText(
      '{{char}} {{char}} keeps clear guardrails.',
    ), {
      companionName: 'Lyra',
    });

    expect(result.accepted).toBe(true);
    if (!result.accepted) throw new Error('expected duplicate macros to resolve');
    expect(result.fact.text).toBe('Lyra keeps clear guardrails.');
  });

  it('collapses adjacent duplicate participant names and possessive forms', () => {
    const plain = normalizeExtractedFactParticipantNames(factWithText(
      'Lyra Lyra needs livestream guardrails.',
    ), {
      companionName: 'Lyra',
    });
    const possessive = normalizeExtractedFactParticipantNames(factWithText(
      "Lyra Lyra's livestream needs guardrails.",
    ), {
      companionName: 'Lyra',
    });

    expect(plain.accepted).toBe(true);
    expect(possessive.accepted).toBe(true);
    if (!plain.accepted || !possessive.accepted) throw new Error('expected duplicate names to normalize');
    expect(plain.fact.text).toBe('Lyra needs livestream guardrails.');
    expect(possessive.fact.text).toBe("Lyra's livestream needs guardrails.");
  });

  it('rejects unresolved raw participant macros', () => {
    const result = normalizeExtractedFactParticipantNames(factWithText(
      '{{user}} wants {{char}} to remember the project.',
    ), {});

    expect(result).toEqual({
      accepted: false,
      fact: factWithText('{{user}} wants {{char}} to remember the project.'),
      reason: 'unresolved_participant_macro',
    });
  });

  it('leaves unrelated words intact', () => {
    const result = normalizeExtractedFactParticipantNames({
      ...factWithText('The user-centric interface reduced friction.'),
      type: 'semantic',
      importance: 0.6,
      emotionalValence: 0,
      confidence: 0.8,
      tags: ['ux'],
    }, {
      userName: 'Alex',
    });

    expect(result.accepted).toBe(true);
    if (!result.accepted) throw new Error('expected unrelated words to pass');
    expect(result.fact.text).toBe('The user-centric interface reduced friction.');
  });
});

describe('normalizeDurableMemoryText', () => {
  it('applies generic adjacent proper-name hygiene for profile summaries', () => {
    const result = normalizeDurableMemoryText(
      "Lyra Lyra's profile should not preserve duplicated names.",
      {},
    );

    expect(result).toEqual({
      accepted: true,
      text: "Lyra's profile should not preserve duplicated names.",
      changed: true,
    });
  });

  it('takes no longer for one long word with hyphens', () => {
    const text = `Ann laughed: ${'Ha-'.repeat(10_000)}Ha`;
    const started = performance.now();
    expect(normalizeDurableMemoryText(text, {})).toEqual({ accepted: true, text, changed: false });
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

describe('buildExtractionNamingGuidance', () => {
  it('emits explicit name fidelity instructions when names are available', () => {
    const guidance = buildExtractionNamingGuidance({
      userName: 'Alex',
      companionName: 'Lyra',
    });

    expect(guidance).toContain('Human participant name: Alex');
    expect(guidance).toContain('Companion participant name: Lyra');
    expect(guidance).toContain('Do not write generic placeholders');
    expect(guidance).toContain('Never write raw character-card macros');
  });
});
