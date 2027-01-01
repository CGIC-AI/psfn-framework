import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { SatelliteCapability } from '../../shared/contracts/satellite-registry.js';
import { createCompanionId } from '../../shared/routing/companion-id.js';
import {
  CompanionUiProtocolError,
  compileCompanionUiAction,
  companionUiPromptContent,
  parseCompanionUiActionFrame,
} from './companion-ui-action.js';
import {
  createGatewayRequestCapabilitySigner,
  createRequestCapabilityVerifier,
  type RequestCapabilityAuthContext,
} from './request-capability.js';

const companionId = createCompanionId('11111111-1111-4111-8111-111111111111');
const ceiling = Object.freeze({
  capabilities: ['text', 'audio_input', 'speech_to_text', 'audio_output', 'touch'] as const,
  telemetryScopes: ['status', 'approvals', 'artifacts', 'tool_activity'] as const,
});
const authContext: RequestCapabilityAuthContext = Object.freeze({
  principalId: '22222222-2222-4222-8222-222222222222',
  provider: 'discord',
  providerSubjectId: '123456789012345678',
  companionId,
  contactBindingId: '33333333-3333-4333-8333-333333333333',
  contactId: '77777777-7777-4777-8777-777777777777',
  operatorGrantId: '44444444-4444-4444-8444-444444444444',
  role: 'member',
  sessionRecordId: '55555555-5555-4555-8555-555555555555',
  sessionAssurance: 'oauth',
  fleetAccessMode: 'multi_admin',
  authorizationEventId: '66666666-6666-4666-8666-666666666666',
  resolvedAt: '2030-01-01T00:00:00.000Z',
});

function raw(resource: string, action: string, body: unknown): Buffer {
  return Buffer.from(JSON.stringify({
    schemaVersion: 1,
    requestId: 'ui-request-1',
    action,
    resource,
    body,
  }));
}

describe('Companion UI action target', () => {
  it('budgets only validated file data beyond the ordinary frame and signs the exact bytes', () => {
    const upload = { name: 'notes.txt', mimeType: 'text/plain', data: Buffer.alloc(1_100_000, 65).toString('base64') };
    const frame = (file: typeof upload) => raw('conversation.interact', 'companion.interact', { content: 'Read this', attachments: [file] });
    const uploads = { ...ceiling, capabilities: ['text', 'image_upload'] as const };
    const compiled = compileCompanionUiAction(frame(upload), companionId, uploads);
    expect(compiled.target.bodyLength).toBeGreaterThan(1_048_576);
    expect(compiled.target.bodyDigest).not.toEqual(compileCompanionUiAction(frame({ ...upload, data: 'YQ==' }), companionId, uploads).target.bodyDigest);
    expect(() => compileCompanionUiAction(frame(upload), companionId, ceiling)).toThrow(CompanionUiProtocolError);
    expect(() => parseCompanionUiActionFrame(Buffer.concat([frame(upload), Buffer.alloc(1_048_576, 32)]))).toThrow(CompanionUiProtocolError);
  });

  it('accepts only passive, canonical inline formats on a main-thread text turn', () => {
    const good = { name: 'brief.txt', mimeType: 'text/plain', data: 'YQ==' };
    for (const attachments of [
      [], [good, good, good, good, good], [{ ...good, name: 'x.exe' }], [{ ...good, name: 'a.xlsm' }],
      [{ ...good, name: '../a.txt' }], [{ ...good, name: 'a.jpg', mimeType: 'image/jpeg' }],
      [{ ...good, data: 'YQ' }], [{ ...good, url: 'https://example.com' }],
      [{ ...good, data: Buffer.from('#!/bin/sh').toString('base64') }], [{ ...good, data: Buffer.from('MZ\\0').toString('base64') }],
    ]) {
      expect(() => parseCompanionUiActionFrame(raw('conversation.interact', 'companion.interact', { content: 'Read', attachments }))).toThrow(CompanionUiProtocolError);
    }
    expect(() => parseCompanionUiActionFrame(raw('shards.interact', 'companion.interact', {
      shardId: 'a', content: 'Read', attachments: [good],
    }))).toThrow(CompanionUiProtocolError);
  });

  it.each([
    ['conversation.status', 'companion.read', {}],
    ['conversation.interact', 'companion.interact', { content: 'untrusted browser text' }],
    ['conversation.interrupt', 'companion.interact', { interactionId: 'interaction-1' }],
    ['conversation.touch', 'companion.interact', {
      kind: 'headpat', region: 'head', count: 1, durationMs: 250,
    }],
    ['conversation.audio', 'companion.interact', { transcript: 'untrusted transcript' }],
    ['shards.list', 'companion.read', {}],
    ['shards.history', 'companion.read', { shardId: 'shard-live-1' }],
    ['shards.interact', 'companion.interact', {
      shardId: 'shard-live-1',
      content: 'direct shard text',
    }],
    ['shards.interrupt', 'companion.interact', {
      shardId: 'shard-live-1',
      interactionId: 'interaction-1',
    }],
    ['confirmations.list', 'confirmations.read', {}],
    ['confirmations.resolve', 'confirmations.resolve', { id: 'confirmation-1', decision: 'deny' }],
    ['artifact.preview', 'artifacts.read', { id: 'artifact-1' }],
    ['tool_activity.subscribe', 'tool_activity.read', { subscribe: true }],
  ])('compiles the exact %s action/resource/body under the session ceiling', (resource, action, body) => {
    const bytes = raw(resource, action, body);
    const compiled = compileCompanionUiAction(bytes, companionId, ceiling);
    expect(compiled.frame).toMatchObject({ action, resource, body });
    expect(compiled.target.body).toBe(bytes);
    expect(compiled.target.canonicalQuery).toBe('');
    expect(compiled.target.canonicalPath).toContain(`/companions/${companionId}/ws/actions/`);
  });

  it('denies action aliases, browser authority, and identity-as-trust smuggling', () => {
    expect(() => parseCompanionUiActionFrame(raw(
      'confirmations.resolve',
      'confirmations.read',
      { id: 'confirmation-1', decision: 'approve' },
    ))).toThrow(CompanionUiProtocolError);
    for (const body of [
      { content: 'hello', deviceId: 'browser-device' },
      { content: 'hello', principal_id: 'browser-human' },
      { content: 'hello', trusted: true },
      { content: 'hello', channel: 'browser-channel' },
    ]) {
      expect(() => parseCompanionUiActionFrame(raw(
        'conversation.interact',
        'companion.interact',
        body,
      ))).toThrowError(expect.objectContaining({ code: 'authority_forbidden' }));
    }
    // An action name the operator's file may grant is not a frame by itself.
    expect(() => parseCompanionUiActionFrame(raw('embodiment.handoff', 'embodiment.handoff', {})))
      .toThrow(CompanionUiProtocolError);
  });

  it.each([
    ['headpat', 'head', '[Your Partner gives you a gentle headpat.]'],
    ['petting', 'head', '[Your Partner briefly strokes your head.]'],
    ['petting', 'tail', '[Your Partner briefly strokes your tail.]'],
    ['hug', 'body', '[Your Partner gives you a quick hug.]'],
    ['kiss', 'cheek', '[Your Partner gives your cheek a quick kiss.]'],
    ['hold', 'hand', '[Your Partner holds your hand for a moment.]'],
    ['poke', 'cheek', '[Your Partner playfully pokes your cheek.]'],
  ] as const)('preserves the typed %s/%s touch stimulus in the signed action', (kind, region, words) => {
    const frame = parseCompanionUiActionFrame(raw(
      'conversation.touch',
      'companion.interact',
      { kind, region, count: 1, durationMs: 550 },
    ));

    expect(frame.body).toEqual({ kind, region, count: 1, durationMs: 550 });
    expect(companionUiPromptContent(frame)).toBe(words);
  });

  it('keeps touches that followed each other together', () => {
    const body = {
      kind: 'poke', region: 'nose', count: 1, durationMs: 50, next: [{ kind: 'kiss', region: 'ear', count: 2, durationMs: 900 }],
    };
    const frame = parseCompanionUiActionFrame(raw('conversation.touch', 'companion.interact', body));
    expect(frame.body).toEqual(body);
    expect(companionUiPromptContent(frame)).toBe('[Your Partner boops your nose, then kisses your ear twice.]');
  });

  it.each([
    { kind: 'hug', region: 'tail' }, { kind: 'kiss', region: 'body' }, { kind: 'hold', region: 'head' },
    { kind: 'petting', region: 'body' }, { kind: 'petting', region: 'chest' }, { kind: 'kiss', region: 'butt' }, { kind: 'tickle' }, { region: 'knee' }, { next: [] }, { next: 'kiss' }, { next: [{ kind: 'kiss', region: 'ear', count: 1 }] },
    { next: [{ kind: 'kiss', region: 'belly', count: 1, durationMs: 1 }] }, { next: Array.from({ length: 5 }, () => ({ kind: 'kiss', region: 'ear', count: 1, durationMs: 1 })) },
    { next: [{ kind: 'kiss', region: 'ear', count: 1, durationMs: 1, next: [] }] }, { kind: 'toString', region: 'head' },
    { count: 0 }, { count: 21 }, { count: 1.5 }, { count: '1' }, { durationMs: -1 }, { durationMs: 60_001 }, { note: 'words of its own' },
  ])('refuses a touch that makes no sense: %j', (change) => {
    expect(() => parseCompanionUiActionFrame(raw('conversation.touch', 'companion.interact', {
      kind: 'headpat', region: 'head', count: 1, durationMs: 250, ...change,
    }))).toThrow(CompanionUiProtocolError);
  });

  it('rejects the pre-vocabulary touch body that loses stimulus kind', () => {
    expect(() => parseCompanionUiActionFrame(raw(
      'conversation.touch',
      'companion.interact',
      { region: 'head', count: 1, durationMs: 250 },
    ))).toThrow(CompanionUiProtocolError);
  });

  // psfn-framework-glipp
  it('lets a text session stop its typed reply and widens no other stop or spoken capability', () => {
    const text = { capabilities: ['text'] as const, telemetryScopes: [] };
    const compile = (resource: string, body: unknown, capabilities: readonly SatelliteCapability[]) => (
      compileCompanionUiAction(raw(resource, 'companion.interact', body), companionId, {
        ...text, capabilities,
      }).frame.resource
    );
    expect(compile('conversation.interrupt', { interactionId: 'turn-1' }, ['text'])).toBe('conversation.interrupt');
    for (const [resource, body, capabilities] of [
      ['conversation.interrupt', { interactionId: 'turn-1' }, ['touch', 'audio_input', 'speech_to_text']],
      ['shards.interrupt', { shardId: 'shard-live-1', interactionId: 'turn-1' }, ['text']],
      ['conversation.audio', { transcript: 'hello' }, ['text']],
      ['conversation.touch', { kind: 'headpat', region: 'head', count: 1, durationMs: 1 }, ['text']],
    ] as const) {
      expect(() => compile(resource, body, capabilities), resource)
        .toThrowError(expect.objectContaining({ code: 'physical_capability_denied' }));
    }
  });

  it('intersects human action with the physical capability ceiling', () => {
    expect(() => compileCompanionUiAction(
      raw('conversation.audio', 'companion.interact', { transcript: 'hello' }),
      companionId,
      { capabilities: ['text'], telemetryScopes: [] },
    )).toThrowError(expect.objectContaining({ code: 'physical_capability_denied' }));
    expect(() => compileCompanionUiAction(
      raw('confirmations.resolve', 'confirmations.resolve', { id: 'c-1', decision: 'deny' }),
      companionId,
      { capabilities: ['text'], telemetryScopes: [] },
    )).toThrowError(expect.objectContaining({ code: 'physical_capability_denied' }));
  });

  it('accepts shardId only as a bounded selector and rejects parent/fallback authority', () => {
    expect(parseCompanionUiActionFrame(raw(
      'shards.interact',
      'companion.interact',
      { shardId: 'shard-live-1', content: 'hello' },
    )).body).toEqual({ shardId: 'shard-live-1', content: 'hello' });
    for (const body of [
      { shardId: '', content: 'hello' },
      { shardId: 'shard-live-1', content: 'hello', companionId },
      { shardId: 'shard-live-1', content: 'hello', fallback: 'parent' },
      { shardId: '../other-parent', content: 'hello' },
    ]) {
      expect(() => parseCompanionUiActionFrame(raw(
        'shards.interact',
        'companion.interact',
        body,
      ))).toThrow(CompanionUiProtocolError);
    }
  });

  it('binds Companion UI frames into operator and linked agent capabilities', () => {
    const keys = generateKeyPairSync('ed25519');
    const signer = createGatewayRequestCapabilitySigner({
      issuer: 'fleet-auth',
      kid: 'key-1',
      privateKeyPem: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      ttlSeconds: 30,
      nowSeconds: () => 1_893_456_000,
    });
    const verifier = createRequestCapabilityVerifier({
      issuer: 'fleet-auth',
      maxTtlSeconds: 30,
      keys: [{
        issuer: 'fleet-auth', kid: 'key-1',
        publicKeyPem: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
        notBefore: '2029-01-01T00:00:00.000Z',
        notAfter: '2031-01-01T00:00:00.000Z', status: 'active',
      }],
    });
    const compiled = compileCompanionUiAction(
      raw('conversation.interact', 'companion.interact', { content: 'hello' }),
      companionId,
      ceiling,
    );
    const versions = {
      authorityGeneration: 1, globalAuthEpoch: 1, sessionAuthnVersion: 1,
      sessionAuthzVersion: 1, bindingVersion: 1, grantVersion: 1, policyVersion: 1,
    };
    const parentInput = {
      target: compiled.target,
      requestId: randomUUID(),
      decisionId: randomUUID(),
      authContext,
      versions,
    };
    const parentToken = signer.signOperator(parentInput);
    const parentVerified = verifier.verifyOperator({ token: parentToken, ...parentInput, nowSeconds: 1_893_456_000 });
    const parent = {
      audience: parentVerified.audience as `operator:${string}`,
      requestId: parentVerified.requestId,
      decisionId: parentVerified.decisionId,
      jti: parentVerified.jti,
      targetDigest: parentVerified.targetDigest,
    };
    const childInput = {
      target: compiled.target,
      requestId: randomUUID(),
      decisionId: randomUUID(),
      authContext,
      versions,
      parent,
    };
    const childToken = signer.signAgent(childInput);
    expect(verifier.verifyAgent({ token: childToken, ...childInput, nowSeconds: 1_893_456_000 }).parent)
      .toEqual(parent);
    const mutated = compileCompanionUiAction(
      raw('conversation.interact', 'companion.interact', { content: 'changed' }),
      companionId,
      ceiling,
    );
    expect(() => verifier.verifyAgent({
      token: childToken,
      ...childInput,
      target: mutated.target,
      nowSeconds: 1_893_456_000,
    })).toThrow();
    expect(() => verifier.verifyAgent({
      token: parentToken,
      ...parentInput,
      parent,
      nowSeconds: 1_893_456_000,
    })).toThrow();
  });
});
