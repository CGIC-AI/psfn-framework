import { describe, expect, it } from 'vitest';
import { COMPANION_EVENT_KINDS, COMPANION_TOOL_ACTIVITY_PHASES } from '../../../../src/shared/contracts/companion-relay.js';
import { TOOL_CALL_OUTCOMES } from '../../../../src/shared/contracts/tool-call-outcome.js';
import type { ClientToHubMessage, HubToClientMessage } from './events.js';
import {
  HubFramingError,
  parseHubToClientMessage,
  parseSseEvents,
  serializeClientToHubMessage,
} from './framing.js';

describe('hub websocket framing', () => {
  const hubMessages: HubToClientMessage[] = [
    {
      type: 'session.ready',
      sessionId: 'session-1',
      channelId: 'satellite.endpoint:session-1',
      deviceId: 'phone-browser',
      deviceName: 'Phone Browser',
      satelliteId: 'phone-browser',
      audioFormat: 'text',
      place: { id: 'office', name: 'Office' },
      identity: {
        source: 'framework',
        companion: { id: 'companion-1', name: 'Companion' },
        user: { id: 'user-1', name: 'Morgan', canonicalContactId: 'contact-1' },
      },
    },
    {
      type: 'hello.ack',
      sessionId: 'session-1',
      channelId: 'satellite.endpoint:session-1',
      deviceId: 'phone-browser',
      deviceName: 'Phone Browser',
      satelliteId: 'phone-browser',
      satelliteName: 'PSFN Satellite Mobile Chat App',
      capabilities: {
        input: ['text'],
        output: ['text', 'subtitle', 'emotion'],
        control: ['interrupt', 'presence', 'session_attach'],
        safety: ['confirmation_required', 'local_only'],
      },
      place: { id: 'office', name: 'Office' },
    },
    { type: 'status', data: 'ready' },
    { type: 'text', data: 'audio-init' },
    { type: 'audio', data: 'YWJj' },
    {
      type: 'message',
      data: { role: 'assistant', content: 'hello', live: true, final: false },
    },
    { type: 'action', data: 'interrupt' },
    { type: 'error-event', data: { message: 'hub rejected request' } },
    { type: 'error-event', data: { message: 'spoken output failed', scope: 'speech' } },
    {
      type: 'relay.stt.result',
      requestId: 'stt-1',
      text: 'hi',
      provider: 'fake-stt',
      latencyMs: 42,
    },
    { type: 'relay.tts.chunk', requestId: 'tts-1', audio: 'YWJj' },
    { type: 'relay.tts.done', requestId: 'tts-1', mimeType: 'audio/wav' },
    {
      type: 'relay.error',
      requestId: 'tts-1',
      operation: 'tts',
      message: 'provider unavailable',
    },
    { type: 'pong', sentAt: 123 },
    { type: 'assistant.interrupted', sessionId: 'session-1' },
    {
      type: 'approval.requested',
      data: {
        id: 'ap-1',
        title: 'Send outbound email',
        requestedAt: '2026-06-17T00:00:01.000Z',
        expiresAt: '2026-06-17T00:00:31.000Z',
        redactedContext: 'Redacted action summary',
        status: 'pending',
      },
    },
    {
      type: 'approval.requested',
      data: {
        id: 'ap-2',
        title: 'Send outbound email',
        requestedAt: '2026-06-17T00:00:01.000Z',
        expiresAt: '2026-06-17T00:00:31.000Z',
        redactedContext: 'Redacted action summary',
        status: 'pending',
        sourceSystem: 'tool-access',
        attribution: { parentId: 'companion-1', parentLabel: 'Companion', shardId: 'shard-1', shardLabel: 'Shard' },
        action: 'send email',
        scope: 'outbound',
        reason: 'Redacted action summary',
        grantMode: { kind: 'once' },
      },
    },
    {
      type: 'approval.resolved',
      data: { id: 'ap-1', status: 'approved', resolvedAt: '2026-06-17T00:00:05.000Z' },
    },
    {
      type: 'artifact.created',
      data: {
        id: 'art-1',
        label: 'Report',
        mediaType: 'image/png',
        provenance: 'tool:renderer',
        createdAt: '2026-06-17T00:00:01.000Z',
        previewable: true,
      },
    },
    {
      type: 'artifact.preview.result',
      requestId: 'req-1',
      artifactId: 'art-1',
      mediaType: 'image/png',
      data: 'aGVsbG8=',
    },
    {
      type: 'artifact.preview.error',
      requestId: 'req-1',
      artifactId: 'art-1',
      message: 'Access denied',
    },
    {
      type: 'tool.activity',
      data: {
        id: 'tool-1',
        tool: 'renderer',
        phase: 'started',
        detail: 'rendering',
        timestamp: '2026-06-17T00:00:02.000Z',
      },
    },
    {
      type: 'emotion.snapshot',
      data: {
        trigger: 'post_turn',
        vad: { valence: 0.5, arousal: 0.3, dominance: 0.1 },
        mood: { valence: 0.2, arousal: 0.1, dominance: 0 },
        discrete: [{ label: 'joy', score: 0.8 }, { label: 'love', score: 0.4 }],
        confidence: 0.7,
        acacAxes: [{ axis: 'agency', score: 0.6 }, { axis: 'connection', score: 0.4 }],
        timestamp: '2026-06-17T00:00:03.000Z',
      },
    },
    {
      type: 'emotion.snapshot',
      data: {
        trigger: 'vad_shift',
        vad: { valence: -1, arousal: 1, dominance: -1 },
        mood: { valence: 0, arousal: 0, dominance: 0 },
        discrete: [],
        confidence: 0,
        timestamp: '2026-06-17T00:00:04.000Z',
      },
    },
    {
      type: 'embodiment.action',
      data: {
        id: '11111111-1111-4111-8111-111111111111',
        provenance: 'chosen',
        expression: 'joy',
        intensity: 0.75,
        gesture: 'wave',
        gaze: 'partner',
        pose: 'mood',
        holdMs: 4_000,
        timestamp: '2026-06-17T00:00:05.000Z',
      },
    },
    { type: 'device.location.status', status: 'located' },
    { type: 'device.location.status', status: 'unzoned' },
    { type: 'device.location.status', status: 'poor_accuracy' },
    { type: 'device.location.status', status: 'rejected', reason: 'invalid_sample' },
  ];

  const clientMessages: ClientToHubMessage[] = [
    {
      type: 'hello',
      capabilities: {
        input: ['text'],
        output: ['text', 'subtitle', 'emotion'],
        control: ['interrupt', 'presence', 'session_attach'],
        safety: ['confirmation_required'],
      },
      eventCapabilities: ['approvals.v2'],
    },
    { type: 'audio', audio: 'YWJj' },
    { type: 'user.text', text: 'hello', interrupt: true },
    { type: 'text', data: 'audio-end' },
    { type: 'ping', sentAt: 123 },
    { type: 'interrupt' },
    { type: 'relay.stt', requestId: 'stt-1', audio: 'YWJj', mimeType: 'audio/wav' },
    { type: 'relay.tts', requestId: 'tts-1', text: 'hello', voice: 'default' },
    { type: 'turn.start', interrupt: true },
    { type: 'turn.end', reason: 'typed_submit' },
    { type: 'approval.decision', id: 'ap-1', decision: 'approve' },
    { type: 'artifact.preview', requestId: 'req-1', artifactId: 'art-1' },
    { type: 'device.location', lat: 37.42, lon: -122.08, accuracyM: 12, timestamp: 1_700_000_000_000 },
    { type: 'device.location', lat: -90, lon: 180, accuracyM: 0, timestamp: 1 },
  ];

  it.each(hubMessages)('parses known hub message %s', (message) => {
    expect(parseHubToClientMessage(JSON.stringify(message))).toEqual(message);
  });

  it('knows every event the gateway relays', () => {
    expect(hubMessages.map(({ type }) => type)).toEqual(expect.arrayContaining([...COMPANION_EVENT_KINDS]));
  });

  it.each(clientMessages)('serializes known client message %s', (message) => {
    expect(JSON.parse(serializeClientToHubMessage(message))).toEqual(message);
  });

  it.each(COMPANION_TOOL_ACTIVITY_PHASES)('accepts every relay tool-activity phase %s (ik47b.15)', (phase) => {
    const message: HubToClientMessage = {
      type: 'tool.activity',
      data: { id: 'tool-1', tool: 'renderer', phase, timestamp: '2026-06-17T00:00:02.000Z' },
    };
    expect(parseHubToClientMessage(JSON.stringify(message))).toEqual(message);
  });

  it.each(TOOL_CALL_OUTCOMES)('accepts every relay tool-activity outcome %s', (outcome) => {
    const message: HubToClientMessage = {
      type: 'tool.activity',
      data: { id: 'tool-1', tool: 'embody', phase: 'completed', outcome, timestamp: '2026-06-17T00:00:02.000Z' },
    };
    expect(parseHubToClientMessage(JSON.stringify(message))).toEqual(message);
  });

  it('rejects an unknown tool-activity outcome', () => {
    expect(() => parseHubToClientMessage(JSON.stringify({
      type: 'tool.activity',
      data: { id: 'tool-1', tool: 'embody', phase: 'completed', outcome: 'fine', timestamp: '2026-06-17T00:00:02.000Z' },
    }))).toThrow(HubFramingError);
  });

  it('rejects an unknown tool-activity phase', () => {
    expect(() => parseHubToClientMessage(JSON.stringify({
      type: 'tool.activity',
      data: { id: 'tool-1', tool: 'renderer', phase: 'paused', timestamp: '2026-06-17T00:00:02.000Z' },
    }))).toThrow(HubFramingError);
  });

  it('rejects unknown hub message types', () => {
    expect(() => parseHubToClientMessage('{"type":"turn.started"}')).toThrow(HubFramingError);
  });

  it('rejects malformed hub frames', () => {
    expect(() => parseHubToClientMessage('{')).toThrow(HubFramingError);
  });

  it.each(['connection', 'tts', '', null, 1, false, {}, []])('rejects unknown error scope %j', (scope) => {
    expect(() => parseHubToClientMessage(JSON.stringify({
      type: 'error-event', data: { message: 'failure', scope },
    }))).toThrow(HubFramingError);
  });

  it('rejects unknown client message types', () => {
    const message = { type: 'session.reset' } as unknown as ClientToHubMessage;

    expect(() => serializeClientToHubMessage(message)).toThrow(HubFramingError);
  });

  it('decodes the hub session.ready frame carrying the negotiated capability ceiling', () => {
    // Verbatim frame observed from apps/satellite-hub over a live compose run.
    const parsed = parseHubToClientMessage(
      '{"type":"session.ready","sessionId":"realtime:client-9f2ab310","channelId":"satellite.endpoint:realtime:client-9f2ab310","deviceId":"client-9f2ab310","deviceName":"Opanhome TS Client","satelliteId":"client-9f2ab310","audioFormat":"text_only","capabilities":{"input":["microphone_pcm","final_transcript","text","wake_event"],"output":["text","subtitle"],"control":["interrupt","presence","session_attach"],"safety":[]}}',
    );

    expect(parsed).toEqual({
      type: 'session.ready',
      sessionId: 'realtime:client-9f2ab310',
      channelId: 'satellite.endpoint:realtime:client-9f2ab310',
      deviceId: 'client-9f2ab310',
      deviceName: 'Opanhome TS Client',
      satelliteId: 'client-9f2ab310',
      audioFormat: 'text_only',
      capabilities: {
        input: ['microphone_pcm', 'final_transcript', 'text', 'wake_event'],
        output: ['text', 'subtitle'],
        control: ['interrupt', 'presence', 'session_attach'],
        safety: [],
      },
    });
  });

  const malformedHubFrames: Array<[string, string]> = [
    ['session.ready discriminator only', '{"type":"session.ready"}'],
    ['session.ready with browser credential echo', '{"type":"session.ready","sessionId":"s","channelId":"c","deviceId":"d","deviceName":"D","satelliteId":"sat","audioFormat":"text","credential":"secret"}'],
    ['session.ready with an unknown extra key alongside capabilities', '{"type":"session.ready","sessionId":"s","channelId":"c","deviceId":"d","deviceName":"D","satelliteId":"sat","audioFormat":"text_only","capabilities":{"input":["text"]},"surprise":1}'],
    ['session.ready with capabilities and a browser credential echo', '{"type":"session.ready","sessionId":"s","channelId":"c","deviceId":"d","deviceName":"D","satelliteId":"sat","audioFormat":"text_only","capabilities":{"input":["text"]},"credential":"secret"}'],
    ['session.ready with an unknown capability entry', '{"type":"session.ready","sessionId":"s","channelId":"c","deviceId":"d","deviceName":"D","satelliteId":"sat","audioFormat":"text_only","capabilities":{"input":["keylogger"]}}'],
    ['session.ready with an unknown capability axis', '{"type":"session.ready","sessionId":"s","channelId":"c","deviceId":"d","deviceName":"D","satelliteId":"sat","audioFormat":"text_only","capabilities":{"input":["text"],"bogus":[]}}'],
    ['session.ready with non-array capabilities axis', '{"type":"session.ready","sessionId":"s","channelId":"c","deviceId":"d","deviceName":"D","satelliteId":"sat","audioFormat":"text_only","capabilities":{"input":"text"}}'],
    ['hello.ack missing capabilities', '{"type":"hello.ack","sessionId":"s","channelId":"c","deviceId":"d","deviceName":"D","satelliteId":"sat","satelliteName":"S"}'],
    ['hello.ack malformed place', '{"type":"hello.ack","sessionId":"s","channelId":"c","deviceId":"d","deviceName":"D","satelliteId":"sat","satelliteName":"S","capabilities":{},"place":{"id":"office"}}'],
    ['message extra trust field', '{"type":"message","data":{"role":"assistant","content":"x","trusted":true}}'],
    ['location rejected without reason', '{"type":"device.location.status","status":"rejected"}'],
    ['location resolution with coordinates', '{"type":"device.location.status","status":"located","lat":1,"lon":2}'],
    ['location resolution with wrong reason shape', '{"type":"device.location.status","status":"poor_accuracy","reason":"invalid_sample"}'],
    ['location resolution with unknown status', '{"type":"device.location.status","status":"permission_denied"}'],
    ['approval.requested missing id', '{"type":"approval.requested","data":{"title":"t","requestedAt":"x","redactedContext":"y","status":"pending"}}'],
    ['approval.requested wrong status', '{"type":"approval.requested","data":{"id":"1","title":"t","requestedAt":"x","redactedContext":"y","status":"approved"}}'],
    ['approval.requested malformed v2 grantMode', '{"type":"approval.requested","data":{"id":"1","title":"t","requestedAt":"2026-06-17T00:00:01.000Z","redactedContext":"y","status":"pending","grantMode":{"kind":"forever"}}}'],
    ['approval.requested malformed v2 attribution', '{"type":"approval.requested","data":{"id":"1","title":"t","requestedAt":"2026-06-17T00:00:01.000Z","redactedContext":"y","status":"pending","attribution":{"parentLabel":"p"}}}'],
    ['approval.resolved bad status', '{"type":"approval.resolved","data":{"id":"1","status":"maybe","resolvedAt":"x"}}'],
    ['artifact.created non-boolean previewable', '{"type":"artifact.created","data":{"id":"1","label":"l","mediaType":"m","provenance":"p","createdAt":"c","previewable":"yes"}}'],
    ['artifact.preview.result missing data', '{"type":"artifact.preview.result","requestId":"r","artifactId":"a","mediaType":"m"}'],
    ['artifact.preview.error missing message', '{"type":"artifact.preview.error","requestId":"r","artifactId":"a"}'],
    ['tool.activity bad phase', '{"type":"tool.activity","data":{"id":"1","tool":"t","phase":"paused","timestamp":"ts"}}'],
    ['tool.activity missing data', '{"type":"tool.activity"}'],
    ['emotion.snapshot bad trigger', '{"type":"emotion.snapshot","data":{"trigger":"idle","vad":{"valence":0,"arousal":0,"dominance":0},"mood":{"valence":0,"arousal":0,"dominance":0},"discrete":[],"confidence":0,"timestamp":"2026-06-17T00:00:03.000Z"}}'],
    ['emotion.snapshot vad out of range', '{"type":"emotion.snapshot","data":{"trigger":"post_turn","vad":{"valence":1.5,"arousal":0,"dominance":0},"mood":{"valence":0,"arousal":0,"dominance":0},"discrete":[],"confidence":0,"timestamp":"2026-06-17T00:00:03.000Z"}}'],
    ['emotion.snapshot confidence out of range', '{"type":"emotion.snapshot","data":{"trigger":"post_turn","vad":{"valence":0,"arousal":0,"dominance":0},"mood":{"valence":0,"arousal":0,"dominance":0},"discrete":[],"confidence":1.2,"timestamp":"2026-06-17T00:00:03.000Z"}}'],
    ['emotion.snapshot discrete score out of range', '{"type":"emotion.snapshot","data":{"trigger":"post_turn","vad":{"valence":0,"arousal":0,"dominance":0},"mood":{"valence":0,"arousal":0,"dominance":0},"discrete":[{"label":"joy","score":2}],"confidence":0,"timestamp":"2026-06-17T00:00:03.000Z"}}'],
    ['emotion.snapshot unknown acac axis', '{"type":"emotion.snapshot","data":{"trigger":"post_turn","vad":{"valence":0,"arousal":0,"dominance":0},"mood":{"valence":0,"arousal":0,"dominance":0},"discrete":[],"confidence":0,"acacAxes":[{"axis":"vengeance","score":0.5}],"timestamp":"2026-06-17T00:00:03.000Z"}}'],
    ['emotion.snapshot extra key', '{"type":"emotion.snapshot","data":{"trigger":"post_turn","vad":{"valence":0,"arousal":0,"dominance":0},"mood":{"valence":0,"arousal":0,"dominance":0},"discrete":[],"confidence":0,"timestamp":"2026-06-17T00:00:03.000Z","rationale":"secret"}}'],
    ['emotion.snapshot missing data', '{"type":"emotion.snapshot"}'],
    ['embodiment.action unknown expression', '{"type":"embodiment.action","data":{"id":"11111111-1111-4111-8111-111111111111","provenance":"chosen","expression":"smug","intensity":1,"holdMs":1000,"timestamp":"2026-06-17T00:00:03.000Z"}}'],
    ['embodiment.action extra key', '{"type":"embodiment.action","channelId":"private","data":{"id":"11111111-1111-4111-8111-111111111111","provenance":"chosen","expression":"joy","intensity":1,"holdMs":1000,"timestamp":"2026-06-17T00:00:03.000Z"}}'],
  ];

  it.each(malformedHubFrames)('fails closed on malformed hub frame: %s', (_label, frame) => {
    expect(() => parseHubToClientMessage(frame)).toThrow(HubFramingError);
  });

  it('tolerates unknown future keys on approval.requested (approvals forward-compat)', () => {
    const frame = JSON.stringify({
      type: 'approval.requested',
      data: {
        id: 'ap-9',
        title: 'Future action',
        requestedAt: '2026-06-17T00:00:01.000Z',
        redactedContext: 'ctx',
        status: 'pending',
        sourceSystem: 'cogsec',
        grantMode: { kind: 'once' },
        // a key a NEWER server added that this client build does not know
        futureField: { nested: 'value' },
      },
    });
    const parsed = parseHubToClientMessage(frame);
    expect(parsed.type).toBe('approval.requested');
  });

  it('still rejects unknown keys on other message types (exactRecord unchanged)', () => {
    // approval.resolved is NOT tolerant — an unknown key must fail closed.
    expect(() => parseHubToClientMessage(
      '{"type":"approval.resolved","data":{"id":"1","status":"approved","resolvedAt":"2026-06-17T00:00:01.000Z","surprise":1}}',
    )).toThrow(HubFramingError);
  });

  it('rejects browser authority fields from the initial hello', () => {
    expect(() => serializeClientToHubMessage({
      type: 'hello',
      capabilities: {},
      deviceId: 'forged',
    } as unknown as ClientToHubMessage)).toThrow(HubFramingError);
  });

  it('rejects malformed client control messages', () => {
    const badDecision = { type: 'approval.decision', id: 'ap-1', decision: 'maybe' } as unknown as ClientToHubMessage;
    expect(() => serializeClientToHubMessage(badDecision)).toThrow(HubFramingError);

    const badPreview = { type: 'artifact.preview', artifactId: 'art-1' } as unknown as ClientToHubMessage;
    expect(() => serializeClientToHubMessage(badPreview)).toThrow(HubFramingError);
  });

  const malformedDeviceLocation: Array<[string, Record<string, unknown>]> = [
    ['latitude out of range', { type: 'device.location', lat: 91, lon: 0, accuracyM: 5, timestamp: 1 }],
    ['longitude out of range', { type: 'device.location', lat: 0, lon: 181, accuracyM: 5, timestamp: 1 }],
    ['latitude NaN', { type: 'device.location', lat: Number.NaN, lon: 0, accuracyM: 5, timestamp: 1 }],
    ['longitude infinite', { type: 'device.location', lat: 0, lon: Number.POSITIVE_INFINITY, accuracyM: 5, timestamp: 1 }],
    ['negative accuracy', { type: 'device.location', lat: 0, lon: 0, accuracyM: -1, timestamp: 1 }],
    ['zero timestamp', { type: 'device.location', lat: 0, lon: 0, accuracyM: 5, timestamp: 0 }],
    ['non-integer timestamp', { type: 'device.location', lat: 0, lon: 0, accuracyM: 5, timestamp: 1.5 }],
    ['missing accuracy', { type: 'device.location', lat: 0, lon: 0, timestamp: 1 }],
    ['extra field', { type: 'device.location', lat: 0, lon: 0, accuracyM: 5, timestamp: 1, placeId: 'home' }],
    ['string coordinate', { type: 'device.location', lat: '0', lon: 0, accuracyM: 5, timestamp: 1 }],
  ];

  it.each(malformedDeviceLocation)('fails closed on malformed device.location: %s', (_label, message) => {
    expect(() => serializeClientToHubMessage(message as unknown as ClientToHubMessage)).toThrow(HubFramingError);
  });
});

describe('SSE parser primitive', () => {
  it('parses complete SSE events without changing payload types', () => {
    expect(parseSseEvents(': keepalive\n\nevent: message\ndata: {"type":"status"}\ndata: {"data":"ready"}\n\n')).toEqual([
      { event: 'message', data: '{"type":"status"}\n{"data":"ready"}' },
    ]);
  });
});
