import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LLMClient } from '../../primitives/llm/client.js';
import { DEFAULT_CREDENTIAL_REJECTED_DEMOTION_MS } from '../../primitives/llm/fallback.js';
import {
  hashHealthEventSubject,
  validateHealthEvent,
  type HealthEvent,
  type HealthEventPublisher,
} from '../../shared/contracts/health-event.js';
import { createBackgroundFailureDetector } from '../../shared/observability/health-detectors/background-failures.js';
import { createHealthDetectorCycle } from '../../shared/observability/health-detectors/cycle.js';
import { DEFAULT_HEALTH_DETECTORS_CONFIG } from '../../system/config/scheduler-config/health-detectors.js';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import { createModelCredentialHealthReporter } from './model-credential-health.js';

/**
 * psfn-framework-6lkdw end to end on the gateway side: the real LLM client
 * (real pi-ai runtime, network stubbed) meets a provider that refuses the key,
 * the reporter projects each refusal onto the health plane, and the gateway's
 * system-owned background-failure detector turns the dead key into ONE episode
 * that closes after the key is fixed.
 */

const DEAD_KEY_MODEL = 'vendor/vision-only-model';
const PROVIDER_SECRET_TEXT = 'key sk-test-not-a-real-key has no access';

describe('model credential rejection health projection (6lkdw)', () => {
  let dataDir: string;
  let keyAccepted = false;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'psfn-model-credential-health-'));
    keyAccepted = false;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-28T12:00:00Z'));
    vi.stubEnv('OPENROUTER_API_KEY', 'test-only-key');
    vi.stubGlobal('fetch', vi.fn(async () => {
      if (!keyAccepted) {
        return Response.json({ error: { type: 'permission_denied', message: PROVIDER_SECRET_TEXT } }, { status: 403 });
      }
      const chunks = [
        { id: 'chatcmpl-6lkdw', model: DEAD_KEY_MODEL, choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: null }] },
        { id: 'chatcmpl-6lkdw', model: DEAD_KEY_MODEL, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } },
      ];
      return new Response(`${chunks.map(chunk => `data: ${JSON.stringify(chunk)}`).join('\n\n')}\n\ndata: [DONE]\n\n`, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.useRealTimers();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('opens one llm episode for a key that stays dead and closes it once the key serves', async () => {
    const events: HealthEvent[] = [];
    const publisher: HealthEventPublisher = {
      async emit(_name, data) {
        events.push(validateHealthEvent(data.event));
      },
    };
    const cycle = createHealthDetectorCycle({
      detectors: [createBackgroundFailureDetector({
        config: DEFAULT_HEALTH_DETECTORS_CONFIG.backgroundFailures,
      })],
      stream: {
        async listRecent(query = {}) {
          return events
            .filter(event => event.recordedAtMs >= (query.sinceMs ?? 0))
            .sort((left, right) => right.recordedAtMs - left.recordedAtMs)
            .slice(0, query.limit ?? events.length);
        },
      },
      publisher,
      source: { owner: { kind: 'system' }, process: 'gateway' },
      policy: {
        incidentWindowMs: DEFAULT_HEALTH_DETECTORS_CONFIG.incidentWindowMs,
        cooldownMs: DEFAULT_HEALTH_DETECTORS_CONFIG.cooldownMs,
        incidentScanLimit: DEFAULT_HEALTH_DETECTORS_CONFIG.incidentScanLimit,
      },
      now: () => Date.now(),
    });
    const publishErrors: unknown[] = [];
    const llm = new LLMClient({
      primaryModel: DEAD_KEY_MODEL,
      primaryProvider: 'openrouter',
      primaryMaxTokens: 512,
      openRouterApiBaseUrl: 'http://provider.test/v1',
      defaultContextWindow: 128_000,
      dataDir,
      retryMaxAttempts: 0,
      modelRegistry: {
        schemaVersion: 1,
        models: [{
          id: 'dead-key',
          identity: { provider: 'openrouter', model: DEAD_KEY_MODEL, source: { type: 'openrouter' } },
          purposes: [{ purpose: 'background', primary: true }],
          capabilities: { maxOutputTokens: 512, contextWindow: 128_000 },
        }],
      },
    } as unknown as SubstrateConfig, {
      onCredentialRejected: createModelCredentialHealthReporter({
        publisher,
        onPublishError: error => publishErrors.push(error),
      }),
    });
    const context = { systemPrompt: 'system', messages: [{ role: 'user' as const, content: 'hello' }] };

    // The only candidate is the dead slot: each call probes it, fails with the
    // provider's own 403, and leaves one observation.
    for (let index = 0; index < 3; index += 1) {
      await expect(llm.complete(context, 'background', { disableRetry: true })).rejects.toThrow(/403/);
      vi.setSystemTime(Date.now() + 60_000);
    }
    await Promise.resolve();
    const observations = events.filter(event => event.code === 'model_provider_credential_rejected');
    expect(observations).toHaveLength(3);
    const subjectHash = hashHealthEventSubject(`model_credential:openrouter/${DEAD_KEY_MODEL}`);
    expect(observations.every(event => event.owner.kind === 'system'
      && event.provenance.component === 'llm'
      && event.provenance.subjectHash === subjectHash)).toBe(true);
    expect(observations[0]!.evidence).toEqual({ httpStatus: 403 });
    expect(JSON.stringify(events)).not.toContain('sk-test');
    expect(JSON.stringify(events)).not.toContain(DEAD_KEY_MODEL);

    await cycle.run();
    await cycle.run();
    const opened = events.filter(event => event.code === 'background_work_failures_opened');
    expect(opened).toHaveLength(1);
    expect(opened[0]!.provenance).toMatchObject({ component: 'llm', subjectHash });
    expect(opened[0]!.evidence.failureCount).toBe(3);

    // The owner rotates the key. The next call after the demotion window
    // serves, no further observation is written, and the episode closes once
    // the refusals age out of the detector window.
    keyAccepted = true;
    vi.setSystemTime(Date.now() + DEFAULT_CREDENTIAL_REJECTED_DEMOTION_MS);
    await expect(llm.complete(context, 'background', { disableRetry: true })).resolves.toMatchObject({ content: 'ok' });
    vi.setSystemTime(Date.now() + DEFAULT_HEALTH_DETECTORS_CONFIG.backgroundFailures.windowMs);
    await cycle.run();
    const closed = events.filter(event => event.code === 'background_work_failures_closed');
    expect(closed).toHaveLength(1);
    expect(closed[0]!.correlationId).toBe(opened[0]!.correlationId);
    expect(events.filter(event => event.code === 'model_provider_credential_rejected')).toHaveLength(3);
    expect(publishErrors).toEqual([]);
  });
});
