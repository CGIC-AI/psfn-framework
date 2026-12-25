import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CANONICAL_PROVIDER_TYPES } from '../../src/shared/contracts/runtime-base.js';
import {
  defaultModelSlugs,
  discoverProviderTypes,
  discoverVoiceProviders,
  voiceProviderEnvName,
} from './discovery.js';

const SEED_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../config');

describe('provider surface discovery', () => {
  it('covers exactly the canonical provider types from the contract', () => {
    const discovered = discoverProviderTypes().map((info) => info.type).sort();
    expect(discovered).toEqual([...CANONICAL_PROVIDER_TYPES].sort());
  });

  it('marks openrouter as requiring a models URL and others not', () => {
    const byType = new Map(discoverProviderTypes().map((info) => [info.type, info]));
    expect(byType.get('openrouter')?.requiresModelsApiUrl).toBe(true);
    expect(byType.get('openai')?.requiresModelsApiUrl).toBe(false);
  });
});

describe('model suggestion discovery from the seed', () => {
  it('reads the default slugs from models.seed.json', () => {
    const seed = JSON.parse(readFileSync(join(SEED_DIR, 'models.seed.json'), 'utf-8')) as {
      models: { id: string; identity: { model: string } }[];
    };
    const slug = (id: string) => seed.models.find(entry => entry.id === id)?.identity.model;
    expect(defaultModelSlugs(SEED_DIR)).toEqual({
      primary: slug('primary'),
      extraction: slug('extraction'),
      vision: slug('gemini-3.1-flash-lite'),
      fallbackChat: slug('kimi-k2.6'),
    });
  });

  it('refuses a seed that lacks a role instead of suggesting a model of its own', () => {
    const seedDir = mkdtempSync(join(tmpdir(), 'onboard-seed-'));
    try {
      writeFileSync(join(seedDir, 'models.seed.json'), JSON.stringify({
        models: [{ id: 'primary', identity: { provider: 'openrouter', model: 'example/chat' } }],
      }));
      expect(() => defaultModelSlugs(seedDir)).toThrow(/no extraction model/);
    } finally {
      rmSync(seedDir, { recursive: true, force: true });
    }
  });
});

describe('voice provider discovery', () => {
  it('discovers registered stt/tts providers from the connectors', () => {
    const surface = discoverVoiceProviders();
    expect(surface.sttProviders).toContain('deepgram');
    expect(surface.ttsProviders).toContain('elevenlabs');
  });

  it('maps known voice providers to their secret env names', () => {
    expect(voiceProviderEnvName('stt', 'deepgram')).toBe('DEEPGRAM_API_KEY');
    expect(voiceProviderEnvName('tts', 'elevenlabs')).toBe('ELEVENLABS_API_KEY');
    expect(voiceProviderEnvName('stt', 'speech_server')).toBe('SPEECH_SERVER_API_KEY');
    expect(voiceProviderEnvName('stt', 'pipecat')).toBe('SPEECH_SERVER_API_KEY');
    expect(voiceProviderEnvName('tts', 'echo')).toBeUndefined();
  });
});
