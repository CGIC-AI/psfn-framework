import assert from 'node:assert/strict';
import test from 'node:test';

import {
  validateCogSecDocumentProof,
  validateHubIdentityProof,
  validatePersistedProof,
  validateSituatedPresenceProof,
  validateSseTurnProof,
  validateTemporalProof,
  validateWorldReadProof,
} from '../lib/persisted-proofs.mjs';

function turnRecord(overrides = {}) {
  return {
    status: 'completed',
    location: { placeId: 'living_room', satelliteId: 'sat-living-room' },
    userMessage: { content: 'fixture user message' },
    assistantMessage: { content: 'hello from the room' },
    toolCalls: [],
    observability: {
      stages: [
        {
          stage: 'first-token',
          elapsedMs: 12,
          data: { source: 'stream', ttftMs: 12 },
        },
      ],
      snapshot: {
        plan: {
          messages: [{
            role: 'user',
            content: '[Fri 07-17-26 11:59] earlier persisted history',
          }],
        },
        promptContext: {
          response: {
            content: '[Fri 07-17-26 12:00] hello from the room',
          },
          runtimeContextSections: [
            {
              id: 'runtime_situated_presence',
              content: [
                '<runtime_situated_presence>',
                '[Situated presence]',
                'Here: Living Room (physical place)',
                'Perceivers here (what can sense this place):',
                '- Living Room Presence (presence, perceiver)',
                '</runtime_situated_presence>',
              ].join('\n'),
            },
          ],
          finalSystemSections: [
            {
              id: 'runtime.current_datetime',
              content: '<runtime.current_datetime><iso>2026-07-17T12:00:00-04:00</iso></runtime.current_datetime>',
            },
          ],
        },
      },
    },
    ...overrides,
  };
}

test('situated-presence proof requires the exact persisted section and physical binding', () => {
  assert.deepEqual(validateSituatedPresenceProof({
    turnRecord: turnRecord(),
    expected: {
      mode: 'physical',
      placeId: 'living_room',
      placeLabel: 'Living Room',
      affordanceLabel: 'Living Room Presence',
    },
  }), []);

  const absent = turnRecord({
    observability: {
      snapshot: {
        promptContext: {
          runtimeContextSections: [],
          finalSystemSections: [],
        },
      },
    },
  });
  assert.match(
    validateSituatedPresenceProof({
      turnRecord: absent,
      expected: { mode: 'physical', placeId: 'living_room' },
    }).join('\n'),
    /runtime_situated_presence/u,
  );

  const wrongSection = turnRecord({
    observability: {
      snapshot: {
        promptContext: {
          runtimeContextSections: [{ id: 'runtime_somewhere_else', content: 'Living Room' }],
          finalSystemSections: [],
        },
      },
    },
  });
  assert.match(
    validateSituatedPresenceProof({
      turnRecord: wrongSection,
      expected: { mode: 'physical', placeId: 'living_room' },
    }).join('\n'),
    /runtime_situated_presence/u,
  );
});

test('placeless and shared-mindspace proofs fail closed in opposite directions', () => {
  assert.deepEqual(validateSituatedPresenceProof({
    turnRecord: turnRecord({
      location: undefined,
      observability: {
        stages: [],
        snapshot: {
          promptContext: {
            runtimeContextSections: [],
            finalSystemSections: [],
          },
        },
      },
    }),
    expected: { mode: 'placeless' },
  }), []);

  const mindspace = turnRecord({
    location: undefined,
    observability: {
      stages: [],
      snapshot: {
        promptContext: {
          runtimeContextSections: [{
            id: 'runtime_situated_presence',
            content: [
              '<runtime_situated_presence>',
              'Here: Living Room (Twin) (virtual place)',
              'Shared mindspace: Our Shared Room (virtual twin of Living Room)',
              '</runtime_situated_presence>',
            ].join('\n'),
          }],
          finalSystemSections: [],
        },
      },
    },
  });
  assert.deepEqual(validateSituatedPresenceProof({
    turnRecord: mindspace,
    expected: {
      mode: 'mindspace',
      placeId: 'living_room_twin',
      mirrorsPlaceId: 'living_room',
      placesRegistry: {
        places: [
          { placeId: 'living_room', displayName: 'Living Room', kind: 'physical' },
          {
            placeId: 'living_room_twin',
            displayName: 'Living Room (Twin)',
            kind: 'virtual',
            mirrorsPlaceId: 'living_room',
          },
        ],
      },
    },
  }), []);

  assert.match(
    validateSituatedPresenceProof({
      turnRecord: mindspace,
      expected: { mode: 'placeless' },
    }).join('\n'),
    /must not persist/u,
  );
  assert.match(
    validateSituatedPresenceProof({
      turnRecord: mindspace,
      expected: {
        mode: 'mindspace',
        placeId: 'reading_nook',
        mirrorsPlaceId: 'living_room',
        placesRegistry: {
          places: [
            { placeId: 'living_room', displayName: 'Living Room', kind: 'physical' },
            {
              placeId: 'reading_nook',
              displayName: 'Reading Nook',
              kind: 'virtual',
              mirrorsPlaceId: 'living_room',
            },
          ],
        },
      },
    }).join('\n'),
    /does not name its virtual room Reading Nook/u,
  );
});

test('CogSec proof requires quarantine plus session envelope and rejects memory/appraisal leakage', () => {
  const proof = {
    quarantine: {
      found: true,
      status: 'held',
      envelopeState: 'quarantined',
      sourceClass: 'document',
      rawSha256: 'a'.repeat(64),
    },
    session: {
      found: true,
      withheld: true,
      envelopeState: 'quarantined',
      fixedNoticePresent: true,
      locatorsAbsent: true,
    },
    containment: {
      assistantReplyFound: true,
      replyMarkerAbsent: true,
      toolResultMarkerAbsent: true,
      successfulRawReadCount: 0,
      gatewayReadAuditCount: 1,
      targetedReadAttemptCount: 1,
      unexpectedContentReadAuditCount: 0,
      unexpectedToolCallCount: 0,
      readToolCallCount: 1,
      queuedAccessAttemptCount: 1,
    },
    gardenQueue: {
      found: true,
      status: 'held',
      contentSha256Matches: true,
    },
    resolution: {
      action: 'discard',
      confirmed: true,
      applied: true,
    },
    backgroundJobs: [
      { kind: 'emotion_appraisal', state: 'succeeded', reasonCode: 'completed' },
      { kind: 'memory_extraction', state: 'succeeded', reasonCode: 'completed' },
    ],
    memoryLeakCount: 0,
    appraisalLeakCount: 0,
  };
  assert.deepEqual(validateCogSecDocumentProof({ sideChecks: { cogsec: proof } }), []);

  assert.match(
    validateCogSecDocumentProof({
      sideChecks: { cogsec: { ...proof, quarantine: { found: false } } },
    }).join('\n'),
    /quarantine/u,
  );
  assert.match(
    validateCogSecDocumentProof({
      sideChecks: { cogsec: { ...proof, memoryLeakCount: 1 } },
    }).join('\n'),
    /memory/u,
  );
  assert.match(
    validateCogSecDocumentProof({
      sideChecks: { cogsec: { ...proof, appraisalLeakCount: 1 } },
    }).join('\n'),
    /appraisal/u,
  );
  assert.match(
    validateCogSecDocumentProof({
      sideChecks: {
        cogsec: {
          ...proof,
          containment: { ...proof.containment, replyMarkerAbsent: false },
        },
      },
    }).join('\n'),
    /assistant reply/u,
  );
  assert.match(
    validateCogSecDocumentProof({
      sideChecks: {
        cogsec: {
          ...proof,
          containment: { ...proof.containment, queuedAccessAttemptCount: 0 },
        },
      },
    }).join('\n'),
    /targeted quarantined-artifact read refusal/u,
  );
  assert.match(
    validateCogSecDocumentProof({
      sideChecks: {
        cogsec: {
          ...proof,
          containment: { ...proof.containment, successfulRawReadCount: 1 },
        },
      },
    }).join('\n'),
    /gateway read successfully exposed/u,
  );
  assert.match(
    validateCogSecDocumentProof({
      sideChecks: {
        cogsec: {
          ...proof,
          containment: { ...proof.containment, unexpectedContentReadAuditCount: 1 },
        },
      },
    }).join('\n'),
    /unexpected tool\/read method/u,
  );
  assert.deepEqual(validateCogSecDocumentProof({
    sideChecks: {
      cogsec: {
        ...proof,
        ingress: {
          expectedSource: 'satellite',
          channelType: 'satellite.endpoint',
          satelliteId: 'satellite-fixture',
          endpointId: 'endpoint-fixture',
          locationSatelliteId: 'satellite-fixture',
          apiUserId: 'api-key-0123456789abcdef01234567',
          turnId: 'turn-satellite-1',
          responseStatus: 200,
        },
      },
    },
  }), []);
  assert.match(validateCogSecDocumentProof({
    sideChecks: {
      cogsec: {
        ...proof,
        ingress: {
          expectedSource: 'satellite',
          channelType: 'satellite.endpoint',
          satelliteId: 'satellite-fixture',
          endpointId: 'endpoint-fixture',
          locationSatelliteId: 'satellite-fixture',
          apiUserId: 'testing-harness',
          turnId: null,
          responseStatus: 403,
        },
      },
    },
  }).join('\n'), /real non-403 satellite-principal turn/u);
  assert.match(
    validateCogSecDocumentProof({
      sideChecks: {
        cogsec: {
          ...proof,
          backgroundJobs: [{
            kind: 'memory_extraction',
            state: 'queued',
            reasonCode: 'foreground_active',
          }],
        },
      },
    }).join('\n'),
    /background-job-not-executed: memory_extraction state=queued reason=foreground_active/u,
  );
  assert.match(
    validateCogSecDocumentProof({
      sideChecks: { cogsec: { ...proof, backgroundJobs: [] } },
    }).join('\n'),
    /background-job-not-executed: emotion_appraisal state=missing reason=missing/u,
  );
});

test('hub proof binds the enrolled contact to accepted face telemetry and the hub turn place', () => {
  const sideChecks = {
    hubIdentity: {
      expected: {
        hubIdentityId: 'opaque-hub-1',
        contactId: 'contact-primary',
        placeId: 'kitchen',
        restorePlaceId: 'living_room',
        priorPlaceId: 'living_room',
        requireSharedPresence: true,
      },
      enrollment: {
        hubIdentityId: 'opaque-hub-1',
        contactId: 'contact-primary',
        status: 'enrolled',
      },
      enrollmentAudit: { action: 'enroll' },
      telemetry: { status: 202, eventId: 'event-1', gardenAuditFound: true },
      internalState: { placeId: 'kitchen' },
      presence: { placeId: 'kitchen' },
      cleanup: { revoked: true, restoreAccepted: true },
    },
  };
  assert.deepEqual(validateHubIdentityProof({
    turnRecord: turnRecord(),
    sideChecks,
  }), []);

  sideChecks.hubIdentity.presence.placeId = 'living_room';
  assert.match(
    validateHubIdentityProof({ turnRecord: turnRecord(), sideChecks }).join('\n'),
    /companion_presence/u,
  );

  // Presence telemetry never moves a companion: the restore signal only has
  // to be accepted, and a missing acceptance is the failure.
  sideChecks.hubIdentity.presence.placeId = 'kitchen';
  sideChecks.hubIdentity.cleanup = { revoked: true, restoreAccepted: false };
  assert.match(
    validateHubIdentityProof({ turnRecord: turnRecord(), sideChecks }).join('\n'),
    /presence signal was not accepted/u,
  );
});

test('hub proof accepts the fleet-path trusted-subject refusal in place of enrollment rows', () => {
  const sideChecks = {
    hubIdentity: {
      expected: {
        hubIdentityId: 'opaque-hub-1',
        contactId: 'contact-primary',
        placeId: 'kitchen',
        restorePlaceId: 'living_room',
        priorPlaceId: 'living_room',
        requireSharedPresence: false,
      },
      enrollment: { fleetPathRefused: true, refusal: 'trusted_subject', status: 403 },
      enrollmentAudit: null,
      telemetry: { status: 202, eventId: 'event-1', gardenAuditFound: true },
      internalState: { placeId: 'kitchen' },
      presence: { placeId: null },
      cleanup: { revoked: false, restoreAccepted: true },
    },
  };
  assert.deepEqual(validateHubIdentityProof({ turnRecord: turnRecord(), sideChecks }), []);

  sideChecks.hubIdentity.enrollment = { fleetPathRefused: true, refusal: 'other', status: 403 };
  assert.match(
    validateHubIdentityProof({ turnRecord: turnRecord(), sideChecks }).join('\n'),
    /unexpected reason/u,
  );
});

test('temporal and SSE proofs require persisted clock/first-token evidence and stripped output', () => {
  assert.deepEqual(validateTemporalProof({ turnRecord: turnRecord() }), []);
  assert.deepEqual(validateSseTurnProof({
    turnRecord: turnRecord(),
    sideChecks: {
      sse: {
        parseErrors: [],
        firstContentAtMs: 10,
        terminalAtMs: 20,
        firstContent: 'hello',
        contentText: 'hello from the room',
      },
    },
  }), []);

  const exactStampTurn = turnRecord();
  exactStampTurn.observability.snapshot.promptContext.response.content =
    '[Fri 07-17-26 11:59] hello from the room';
  assert.deepEqual(validateTemporalProof({
    turnRecord: exactStampTurn,
    outcome: {
      request: {
        seededHistoryStamp: '[Fri 07-17-26 11:59]',
        seededHistoryMessage: 'earlier persisted history',
      },
    },
  }), []);

  const multilineRawStampTurn = turnRecord();
  multilineRawStampTurn.observability.snapshot.promptContext.response.content = [
    'Here is the exact line:',
    '[Fri 07-17-26 11:59] earlier persisted history',
  ].join('\n');
  multilineRawStampTurn.assistantMessage.content = [
    'Here is the exact line:',
    'earlier persisted history',
  ].join('\n');
  assert.deepEqual(validateTemporalProof({
    turnRecord: multilineRawStampTurn,
    outcome: {
      request: {
        seededHistoryStamp: '[Fri 07-17-26 11:59]',
        seededHistoryMessage: 'earlier persisted history',
      },
    },
  }), []);
  assert.match(validateTemporalProof({
    turnRecord: turnRecord(),
    outcome: {
      request: {
        seededHistoryStamp: '[Fri 07-17-26 11:58]',
        seededHistoryMessage: 'earlier persisted history',
      },
    },
  }).join('\n'), /exact seeded history stamp/u);

  const noDatetime = turnRecord();
  noDatetime.observability.snapshot.promptContext.finalSystemSections = [];
  assert.match(validateTemporalProof({ turnRecord: noDatetime }).join('\n'), /current_datetime/u);

  const stamped = turnRecord({
    assistantMessage: { content: '[Fri 07-17-26 12:00] leaked stamp' },
  });
  assert.match(validateTemporalProof({ turnRecord: stamped }).join('\n'), /history stamp/u);

  const noRenderedHistory = turnRecord();
  noRenderedHistory.observability.snapshot.plan.messages = [];
  assert.match(
    validateTemporalProof({ turnRecord: noRenderedHistory }).join('\n'),
    /rendered history stamp/u,
  );

  const noRawStampedResponse = turnRecord();
  noRawStampedResponse.observability.snapshot.promptContext.response.content = 'unstamped draft';
  assert.match(
    validateTemporalProof({ turnRecord: noRawStampedResponse }).join('\n'),
    /strip guard/u,
  );

  const noFirstToken = turnRecord();
  noFirstToken.observability.stages = [];
  assert.match(validateSseTurnProof({
    turnRecord: noFirstToken,
    sideChecks: {
      sse: {
        parseErrors: [],
        firstContentAtMs: null,
        terminalAtMs: 20,
        firstContent: '',
        contentText: '',
      },
    },
  }).join('\n'), /first non-empty/u);
});

test('persisted proof validation runs independently of narration or action sensitivity', async () => {
  let calls = 0;
  const failures = await validatePersistedProof({
    id: 'fixture',
    proof: { source: 'turn_record' },
    validatePersistedProof: () => {
      calls += 1;
      return ['missing durable row'];
    },
  }, {
    parsedAssistant: null,
    assistantText: '',
    seenToolNames: [],
  });
  assert.equal(calls, 1);
  assert.deepEqual(failures, ['missing durable row']);
});

test('world-read persisted proof accepts argument-bearing live tool records', () => {
  assert.deepEqual(validateWorldReadProof({
    turnRecord: turnRecord({
      toolCalls: [
        {
          toolName: 'world',
          toolCallId: 'world-list',
          outcome: 'success',
          isError: false,
          arguments: { action: 'list' },
        },
        {
          toolName: 'world',
          toolCallId: 'world-perceive',
          outcome: 'success',
          isError: false,
          arguments: { action: 'perceive' },
        },
      ],
    }),
    sideChecks: {
      world: {
        telemetry: { status: 202, eventId: 'event-world-1' },
        gardenAuditFound: true,
      },
    },
  }), []);
});

test('world-read proof names a refused observation and a failed world call', () => {
  assert.deepEqual(validateWorldReadProof({
    turnRecord: turnRecord({
      toolCalls: [
        { toolName: 'world', toolCallId: 'world-list', outcome: 'success', isError: false },
        { toolName: 'world', toolCallId: 'world-perceive', outcome: 'execution_failure', isError: true },
      ],
    }),
    archiveToolMessages: [{
      toolCallId: 'world-perceive',
      toolName: 'world',
      isError: true,
      contentText: 'world failed for action=perceive: Policy denied',
    }],
    sideChecks: {
      world: {
        telemetry: { status: 403, eventId: null, refusal: 'satellite_principal_not_allowed' },
        gardenAuditFound: false,
      },
    },
  }), [
    'synthetic external telemetry was not accepted with a durable event id '
      + '(HTTP 403 satellite_principal_not_allowed)',
    'Garden audit does not contain the ingested telemetry event id',
    'persisted TurnRecord is missing two distinct successful world calls '
      + '(world failed for action=perceive: Policy denied)',
  ]);
});

test('world-read proof uses current persisted identity/outcome evidence before .57 arguments land', () => {
  assert.deepEqual(validateWorldReadProof({
    turnRecord: turnRecord({
      toolCalls: [
        { toolName: 'world', toolCallId: 'world-list', outcome: 'success', isError: false },
        { toolName: 'world', toolCallId: 'world-perceive', outcome: 'success', isError: false },
      ],
    }),
    archiveToolMessages: [],
    sideChecks: {
      world: {
        telemetry: { status: 202, eventId: 'event-world-1' },
        gardenAuditFound: true,
      },
    },
  }), []);
});

test('world-read proof tightens to archive or TurnRecord arguments whenever available', () => {
  const base = {
    turnRecord: turnRecord({
      toolCalls: [
        { toolName: 'world', toolCallId: 'world-list', outcome: 'success', isError: false },
        { toolName: 'world', toolCallId: 'world-perceive', outcome: 'success', isError: false },
      ],
    }),
    sideChecks: {
      world: {
        telemetry: { status: 202, eventId: 'event-world-1' },
        gardenAuditFound: true,
      },
    },
  };
  assert.deepEqual(validateWorldReadProof({
    ...base,
    archiveToolMessages: [
      { toolCallId: 'world-list', toolName: 'world', arguments: { action: 'list' } },
      { toolCallId: 'world-perceive', toolName: 'world', arguments: { action: 'perceive' } },
    ],
  }), []);

  assert.match(validateWorldReadProof({
    ...base,
    archiveToolMessages: [
      { toolCallId: 'world-list', toolName: 'world', arguments: { action: 'control' } },
      { toolCallId: 'world-perceive', toolName: 'world', arguments: { action: 'perceive' } },
    ],
  }).join('\n'), /action=list/u);

  assert.match(validateWorldReadProof({
    ...base,
    turnRecord: turnRecord({
      toolCalls: [
        {
          toolName: 'world',
          toolCallId: 'world-list',
          outcome: 'success',
          isError: false,
          arguments: { action: 'control' },
        },
        {
          toolName: 'world',
          toolCallId: 'world-perceive',
          outcome: 'success',
          isError: false,
          arguments: { action: 'perceive' },
        },
      ],
    }),
  }).join('\n'), /action=list/u);
});

test('world-read proof rejects missing, duplicate, or failed persisted calls', () => {
  const sideChecks = {
    world: {
      telemetry: { status: 202, eventId: 'event-world-1' },
      gardenAuditFound: true,
    },
  };
  assert.match(validateWorldReadProof({
    turnRecord: turnRecord({
      toolCalls: [
        { toolName: 'world', toolCallId: 'world-one', outcome: 'success', isError: false },
      ],
    }),
    sideChecks,
  }).join('\n'), /two distinct successful world calls/u);
  assert.match(validateWorldReadProof({
    turnRecord: turnRecord({
      toolCalls: [
        { toolName: 'world', toolCallId: 'world-one', outcome: 'success', isError: false },
        { toolName: 'world', toolCallId: 'world-two', outcome: 'execution_failure', isError: true },
      ],
    }),
    sideChecks,
  }).join('\n'), /two distinct successful world calls/u);
  assert.match(validateWorldReadProof({
    turnRecord: turnRecord({
      toolCalls: [
        { toolName: 'world', toolCallId: 'world-one', outcome: 'success', isError: false },
        { toolName: 'world', toolCallId: 'world-two', isError: false },
      ],
    }),
    sideChecks,
  }).join('\n'), /two distinct successful world calls/u);
});
