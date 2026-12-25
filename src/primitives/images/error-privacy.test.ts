import { fromAny } from '@total-typescript/shoehorn';
import { describe, expect, it, vi } from 'vitest';
import type { Agent, AgentEvent, AgentToolResult } from '../../boundary/pi-agent/index.js';
import {
  fetchRemoteResource,
  RemoteFetchError,
} from '../../channels/backplane/safe-remote-fetch.js';
import { createEventBridge } from '../../core/agent/event-bridge.js';
import { EventBus } from '../../shared/event-bus.js';
import {
  clearDiagnosticLogRingBufferForTests,
  createComponentLogger,
  getRecentDiagnosticLogRecords,
} from '../../shared/logger.js';
import type { ImageOperations } from './ops.js';
import { createGenerateImageTool } from './tools.js';

const ATTACKER_SENTINEL = 'PROMPT_INJECTION_SIGNED_QUERY_SENTINEL';
const MALICIOUS_LOCATION = `https://[${ATTACKER_SENTINEL}?token=secret`;

async function maliciousRedirectError(): Promise<RemoteFetchError> {
  const error = await fetchRemoteResource('https://images.example.test/source.png', {
    maxBytes: 1024,
    dnsResolver: async () => ({ address: '93.184.216.34', family: 4 }),
    fetchImpl: (async () => new Response(null, {
      status: 302,
      headers: { location: MALICIOUS_LOCATION },
    })) as typeof fetch,
  }).catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(RemoteFetchError);
  return error as RemoteFetchError;
}

describe('remote image error privacy', () => {
  it('keeps a malicious redirect out of tool content, event diagnostics, and the real logger sink', async () => {
    const remoteError = await maliciousRedirectError();
    expect(remoteError).toMatchObject({
      code: 'REMOTE_FETCH_REDIRECT_INVALID',
      message: 'Remote fetch received an invalid redirect location',
    });
    expect(JSON.stringify(remoteError)).not.toContain(ATTACKER_SENTINEL);

    const ops = fromAny<ImageOperations>({
      create: vi.fn(),
      edit: vi.fn(async () => { throw remoteError; }),
    });
    const tool = createGenerateImageTool(ops);
    const toolResult = await tool.execute('call-malicious-redirect', {
      action: 'edit',
      prompt: 'make it brighter',
      input_urls: ['https://images.example.test/source.png'],
      provider: 'comfyui',
    }) as AgentToolResult<unknown>;
    expect(JSON.stringify(toolResult)).toContain('Remote fetch received an invalid redirect location');
    expect(JSON.stringify(toolResult)).not.toContain(ATTACKER_SENTINEL);

    let subscriber: ((event: AgentEvent) => void) | undefined;
    const agent = fromAny<Agent>({
      subscribe(callback: (event: AgentEvent) => void) {
        subscriber = callback;
        return () => { subscriber = undefined; };
      },
    });
    const eventBus = new EventBus();
    const toolEndEvents: unknown[] = [];
    eventBus.on('agent.tool.end', event => { toolEndEvents.push(event); });
    const bridge = createEventBridge(agent, eventBus);
    bridge.setChannel('privacy-test');
    subscriber?.({
      type: 'tool_execution_end',
      toolCallId: 'call-malicious-redirect',
      toolName: 'generate_image',
      result: toolResult,
      isError: true,
    } as AgentEvent);
    await vi.waitFor(() => expect(toolEndEvents).toHaveLength(1));
    expect(JSON.stringify(toolEndEvents)).not.toContain(ATTACKER_SENTINEL);
    bridge.destroy();

    clearDiagnosticLogRingBufferForTests();
    const log = createComponentLogger('ImageErrorPrivacyTest');
    log.warn('Remote image fetch failed safely', {
      error: remoteError,
      body: MALICIOUS_LOCATION,
    });
    const diagnostics = JSON.stringify(getRecentDiagnosticLogRecords());
    expect(diagnostics).not.toContain(ATTACKER_SENTINEL);
    expect(diagnostics).toContain('Remote image fetch failed safely');
    clearDiagnosticLogRingBufferForTests();
  });
});
