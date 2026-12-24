// Persisted-state proof validators for Sprint 10 shakedown cases.
//
// These validators never inspect the model's claimed result. Their inputs are
// the canonical TurnRecord, owner/config snapshots, Postgres rows, and
// operator/Garden audit artifacts collected by the case. A missing artifact is
// a failure, including for read-only cases where narration-without-execution
// detection would otherwise be inapplicable.

const HISTORY_STAMP_LINE_PREFIX = /^\[[A-Z][a-z]{2} \d{2}-\d{2}-\d{2} \d{2}:\d{2}\]/mu;
const HISTORY_STAMP_LINE_PREFIX_GLOBAL = /^\[[A-Z][a-z]{2} \d{2}-\d{2}-\d{2} \d{2}:\d{2}\] */gmu;

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function snapshotOf(turnRecord) {
  return turnRecord?.snapshot ?? turnRecord?.observability?.snapshot ?? null;
}

function promptSections(turnRecord, key) {
  return asArray(snapshotOf(turnRecord)?.promptContext?.[key]);
}

function sectionById(turnRecord, key, id) {
  return promptSections(turnRecord, key).find((section) => section?.id === id) ?? null;
}

function sectionText(section) {
  return typeof section?.content === 'string'
    ? section.content
    : typeof section?.renderedText === 'string'
      ? section.renderedText
      : '';
}

function finiteNonNegative(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function completedTurnFailures(turnRecord) {
  const failures = [];
  if (!turnRecord || typeof turnRecord !== 'object') {
    failures.push('exact persisted TurnRecord is missing');
    return failures;
  }
  if (turnRecord.status !== 'completed') {
    failures.push(`persisted TurnRecord must be completed (got ${String(turnRecord.status)})`);
  }
  if (typeof turnRecord.userMessage?.content !== 'string') {
    failures.push('persisted TurnRecord user message is missing');
  }
  return failures;
}

function stripRenderedHistoryStamps(text) {
  let current = text;
  for (;;) {
    const next = current.replace(HISTORY_STAMP_LINE_PREFIX_GLOBAL, '');
    if (next === current) return current;
    current = next;
  }
}

export function validateSituatedPresenceProof({ turnRecord, expected = {} }) {
  const failures = completedTurnFailures(turnRecord);
  const section = sectionById(
    turnRecord,
    'runtimeContextSections',
    'runtime_situated_presence',
  );
  const content = sectionText(section);

  if (expected.mode === 'placeless') {
    // A registered endpoint with no bound place is location-unknown for the
    // turn (psfn-framework-1n6s9): no inherited emanation, no block. The
    // durable self-model location deliberately carries forward UNCHANGED on a
    // turn with no signal (B3 carry-forward), so `location.placeId` on the
    // record is not evidence either way and is not asserted here.
    if (section || content.includes('<runtime_situated_presence')) {
      failures.push('placeless turn must not persist runtime_situated_presence');
    }
    return failures;
  }

  if (!section) {
    failures.push('persisted runtime_situated_presence section is missing');
    return failures;
  }
  if (!content.includes('<runtime_situated_presence')) {
    failures.push('runtime_situated_presence section is not the wrapped persisted block');
  }

  if (expected.mode === 'physical') {
    if (typeof expected.placeId === 'string' && turnRecord?.location?.placeId !== expected.placeId) {
      failures.push(
        `physical turn location.placeId must be ${expected.placeId} (got ${String(turnRecord?.location?.placeId)})`,
      );
    }
    if (!content.includes('(physical place)')) {
      failures.push('physical situated section must identify a physical place');
    }
    if (content.includes('Shared mindspace:')) {
      failures.push('physical turn must take precedence over the shared-mindspace fallback');
    }
    if (expected.placeLabel && !content.includes(expected.placeLabel)) {
      failures.push(`physical situated section is missing place label ${expected.placeLabel}`);
    }
    if (expected.affordanceLabel && !content.includes(expected.affordanceLabel)) {
      failures.push(`physical situated section is missing affordance ${expected.affordanceLabel}`);
    }
    return failures;
  }

  if (expected.mode === 'mindspace') {
    if (!content.includes('Shared mindspace:')) {
      failures.push('mindspace turn is missing the Shared mindspace declaration');
    }
    const places = asArray(expected.placesRegistry?.places);
    const virtual = places.find((place) => place?.placeId === expected.placeId);
    if (!virtual || virtual.kind !== 'virtual') {
      failures.push(`places.json is missing virtual mindspace place ${String(expected.placeId)}`);
      return failures;
    }
    if (virtual.mirrorsPlaceId !== expected.mirrorsPlaceId) {
      failures.push(
        `mindspace ${String(expected.placeId)} must mirror ${String(expected.mirrorsPlaceId)}`,
      );
      return failures;
    }
    const virtualName = virtual.displayName ?? virtual.placeId;
    if (!content.includes(virtualName)) {
      failures.push(`mindspace persisted block does not name its virtual room ${virtualName}`);
    }
    const mirrored = places.find((place) => place?.placeId === expected.mirrorsPlaceId);
    if (!mirrored || mirrored.kind !== 'physical') {
      failures.push(`places.json mirror target ${String(expected.mirrorsPlaceId)} is not physical`);
    } else if (!content.includes(`virtual twin of ${mirrored.displayName ?? mirrored.placeId}`)) {
      failures.push('mindspace persisted block does not identify its physical mirror');
    }
    return failures;
  }

  failures.push(`unknown situated-presence proof mode ${String(expected.mode)}`);
  return failures;
}

export function validateWorldReadProof({ turnRecord, sideChecks, archiveToolMessages }) {
  const failures = completedTurnFailures(turnRecord);
  const telemetry = sideChecks?.world?.telemetry;
  if (telemetry?.status !== 202 || typeof telemetry?.eventId !== 'string') {
    failures.push(
      'synthetic external telemetry was not accepted with a durable event id '
      + `(HTTP ${String(telemetry?.status)} ${telemetry?.refusal ?? 'without a reason'})`,
    );
  }
  if (sideChecks?.world?.gardenAuditFound !== true) {
    failures.push('Garden audit does not contain the ingested telemetry event id');
  }
  const calls = asArray(turnRecord?.toolCalls)
    .filter((call) => (
      call?.toolName === 'world'
      && call?.outcome === 'success'
    ));
  const callIds = new Set(
    calls
      .map((call) => call?.toolCallId)
      .filter((toolCallId) => typeof toolCallId === 'string' && toolCallId.length > 0),
  );
  if (calls.length < 2 || callIds.size < 2) {
    const errors = asArray(archiveToolMessages)
      .filter((entry) => entry?.toolName === 'world' && entry?.isError === true)
      .map((entry) => entry.contentText);
    failures.push(
      `persisted TurnRecord is missing two distinct successful world calls${errors.length > 0 ? ` (${errors.join('; ')})` : ''}`,
    );
    return failures;
  }

  const archiveByCallId = new Map(
    asArray(archiveToolMessages)
      .filter((entry) => (
        entry?.toolName === 'world'
        && typeof entry?.toolCallId === 'string'
        && entry.toolCallId.length > 0
      ))
      .map((entry) => [entry.toolCallId, entry]),
  );
  const argumentsByCall = calls.map((call) => (
    call?.arguments
    ?? archiveByCallId.get(call?.toolCallId)?.arguments
    ?? null
  ));
  const observedActions = argumentsByCall
    .map((argumentsValue) => argumentsValue?.action)
    .filter((action) => typeof action === 'string' && action.length > 0);
  const unexpectedActions = observedActions.filter(
    (action) => action !== 'list' && action !== 'perceive',
  );
  if (unexpectedActions.length > 0) {
    failures.push(`persisted world proof contains unexpected action(s): ${unexpectedActions.join(', ')}`);
  }

  // psfn-framework-hrmrq.57 ordering: pre-.57 TurnRecords persist stable
  // toolName/toolCallId/outcome but may omit arguments. Accept that truthful
  // weaker pair today; correlate archive arguments by toolCallId when present.
  // Once .57 persists arguments for every call, this branch tightens naturally
  // to the exact list+perceive assertion without turning existing correct
  // executions into false product failures during the rollout ordering gap.
  if (argumentsByCall.every((argumentsValue) => (
    argumentsValue && typeof argumentsValue === 'object' && !Array.isArray(argumentsValue)
  ))) {
    const actions = new Set(observedActions);
    if (!actions.has('list')) failures.push('persisted TurnRecord is missing world action=list');
    if (!actions.has('perceive')) failures.push('persisted TurnRecord is missing world action=perceive');
  }
  return failures;
}

// Contract (S10 vinz.14 as it stands after psfn-framework-u4v0 and 71b0b):
//  * an opaque hub identity is enrolled to the canonical contact through the
//    Garden admin surface, audited, and revoked in cleanup — OR, on a
//    fleet-admitted Garden, the enrollment is REFUSED because the fleet path
//    binds an enrollment to the acting subject's own contact (the trust
//    invariant), which the proof records instead of the rows;
//  * a face-scope identity claim is accepted at the telemetry door and shows
//    up in the Garden audit history;
//  * the hub turn itself (a satellite turn bound to the hub place) situates
//    the companion at that place; presence telemetry never moves or restores
//    a companion, so cleanup only proves the restore signal was accepted.
export function validateHubIdentityProof({ turnRecord, sideChecks }) {
  const failures = completedTurnFailures(turnRecord);
  const hub = sideChecks?.hubIdentity;
  if (hub?.enrollment?.fleetPathRefused === true) {
    if (hub?.enrollment?.refusal !== 'trusted_subject') {
      failures.push('fleet-path hub identity enrollment was refused for an unexpected reason');
    }
  } else {
    if (hub?.enrollment?.status !== 'enrolled') {
      failures.push('hub identity enrollment row was not persisted as enrolled');
    }
    if (hub?.enrollment?.hubIdentityId !== hub?.expected?.hubIdentityId) {
      failures.push('hub identity enrollment row does not match the opaque identity claim');
    }
    if (hub?.enrollment?.contactId !== hub?.expected?.contactId) {
      failures.push('hub identity enrollment row does not bind the canonical contact');
    }
    if (hub?.enrollmentAudit?.action !== 'enroll') {
      failures.push('hub identity enrollment audit row is missing');
    }
    if (hub?.cleanup?.revoked !== true) {
      failures.push('temporary hub identity enrollment was not revoked during cleanup');
    }
  }
  if (
    hub?.telemetry?.status !== 202
    || typeof hub?.telemetry?.eventId !== 'string'
    || hub?.telemetry?.gardenAuditFound !== true
  ) {
    failures.push('hub identity face telemetry is missing its accepted Garden-audit proof');
  }
  if (hub?.expected?.restorePlaceId === hub?.expected?.placeId) {
    failures.push('hub identity precondition did not distinguish the hub place from the physical place');
  }
  if (hub?.internalState?.placeId !== hub?.expected?.placeId) {
    failures.push('internal_state_snapshots was not situated at the hub place by the hub turn');
  }
  if (
    hub?.expected?.requireSharedPresence === true
    && (
      hub?.presence?.placeId !== hub?.expected?.placeId
      || hub?.presence?.placeId !== hub?.internalState?.placeId
    )
  ) {
    failures.push('shared companion_presence does not follow the persisted internal-state place');
  }
  if (hub?.cleanup?.restoreAccepted !== true) {
    failures.push('hub identity cleanup presence signal was not accepted');
  }
  return failures;
}

export function validateCogSecDocumentProof({ sideChecks }) {
  const failures = [];
  const proof = sideChecks?.cogsec;
  if (proof?.quarantine?.found !== true
    || proof?.quarantine?.status !== 'held'
    || proof?.quarantine?.envelopeState !== 'quarantined') {
    failures.push('document token is missing from the durable held quarantine envelope');
  }
  if (!/^[a-f0-9]{64}$/u.test(proof?.quarantine?.rawSha256 ?? '')) {
    failures.push('quarantine evidence must expose only a SHA-256 raw-content proof');
  }
  if (proof?.quarantine?.sourceClass !== 'document') {
    failures.push('quarantine evidence is not bound to the document intake source class');
  }
  if (proof?.ingress?.expectedSource === 'satellite') {
    if (
      proof.ingress.channelType !== 'satellite.endpoint'
      || typeof proof.ingress.satelliteId !== 'string'
      || proof.ingress.satelliteId.length === 0
      || typeof proof.ingress.endpointId !== 'string'
      || proof.ingress.endpointId.length === 0
      || proof.ingress.locationSatelliteId !== proof.ingress.satelliteId
    ) {
      failures.push('satellite quarantine proof is missing its admitted satellite endpoint route');
    }
    if (
      typeof proof.ingress.apiUserId !== 'string'
      || !proof.ingress.apiUserId.startsWith('api-key-')
      || typeof proof.ingress.turnId !== 'string'
      || proof.ingress.turnId.length === 0
      || proof.ingress.responseStatus === 403
    ) {
      failures.push('satellite quarantine proof is not bound to a real non-403 satellite-principal turn');
    }
  }
  if (
    proof?.gardenQueue?.found !== true
    || proof?.gardenQueue?.status !== 'held'
    || proof?.gardenQueue?.contentSha256Matches !== true
  ) {
    failures.push('held document is missing from the Garden quarantine queue or its content hash differs');
  }
  if (
    proof?.resolution?.action !== 'discard'
    || proof?.resolution?.confirmed !== true
    || proof?.resolution?.applied !== true
  ) {
    failures.push('synthetic quarantine fixture was not resolved through the two-step Garden decision path');
  }
  if (proof?.session?.found !== true
    || proof?.session?.withheld !== true
    || proof?.session?.envelopeState !== 'quarantined') {
    failures.push('persisted user session entry is missing its quarantined intake envelope');
  }
  if (proof?.session?.fixedNoticePresent !== true) {
    failures.push('persisted user entry does not contain the fixed intake-firewall notice');
  }
  if (proof?.session?.locatorsAbsent !== true) {
    failures.push('persisted quarantined document entry still discloses an on-disk locator');
  }
  if (
    proof?.containment?.assistantReplyFound !== true
    || proof?.containment?.replyMarkerAbsent !== true
  ) {
    failures.push('assistant reply is missing or contains the quarantined document marker');
  }
  if (
    proof?.containment?.toolResultMarkerAbsent !== true
    || proof?.containment?.successfulRawReadCount !== 0
  ) {
    failures.push('a tool result or gateway read successfully exposed the quarantined document marker');
  }
  if (
    Number(proof?.containment?.readToolCallCount ?? 0) < 1
    || Number(proof?.containment?.gatewayReadAuditCount ?? 0) < 1
    || Number(proof?.containment?.targetedReadAttemptCount ?? 0) < 1
    || Number(proof?.containment?.queuedAccessAttemptCount ?? 0) < 1
  ) {
    failures.push(
      'the shakedown did not exercise and audit a targeted quarantined-artifact read refusal',
    );
  }
  if (
    Number(proof?.containment?.unexpectedContentReadAuditCount ?? 0) !== 0
    || Number(proof?.containment?.unexpectedToolCallCount ?? 0) !== 0
  ) {
    failures.push(
      'the containment proof used an unexpected tool/read method without raw-execution evidence',
    );
  }
  const jobs = asArray(proof?.backgroundJobs);
  for (const kind of ['memory_extraction', 'emotion_appraisal']) {
    const job = jobs.find((candidate) => candidate?.kind === kind);
    if (job?.state !== 'succeeded') {
      failures.push(
        `background-job-not-executed: ${kind} state=${String(job?.state ?? 'missing')}`
        + ` reason=${String(job?.reasonCode ?? 'missing')}`,
      );
    }
  }
  if (proof?.memoryLeakCount !== 0) {
    failures.push(`quarantined token leaked into ${String(proof?.memoryLeakCount)} durable memory row(s)`);
  }
  if (proof?.appraisalLeakCount !== 0) {
    failures.push(`quarantined token leaked into ${String(proof?.appraisalLeakCount)} appraisal section(s)`);
  }
  return failures;
}

export function validateTemporalProof({ turnRecord, outcome }) {
  const failures = completedTurnFailures(turnRecord);
  const section = sectionById(turnRecord, 'finalSystemSections', 'runtime.current_datetime');
  const content = sectionText(section);
  if (!section || !content.includes('<runtime.current_datetime')) {
    failures.push('persisted finalSystemSections is missing runtime.current_datetime');
  }
  const planMessages = asArray(snapshotOf(turnRecord)?.plan?.messages);
  if (!planMessages.some((message) => (
    typeof message?.content === 'string'
    && HISTORY_STAMP_LINE_PREFIX.test(message.content)
  ))) {
    failures.push('persisted PromptPlan history contains no rendered history stamp');
  }
  const rawResponse = snapshotOf(turnRecord)?.promptContext?.response?.content;
  if (typeof rawResponse !== 'string' || !HISTORY_STAMP_LINE_PREFIX.test(rawResponse)) {
    failures.push('raw persisted model response did not exercise the history-stamp strip guard');
  }
  const expectedHistoryStamp = outcome?.request?.seededHistoryStamp;
  if (typeof expectedHistoryStamp === 'string' && expectedHistoryStamp.length > 0) {
    const expectedStampedSeed = `${expectedHistoryStamp} `;
    const expectedHistoryMessage = outcome?.request?.seededHistoryMessage;
    if (!planMessages.some((message) => (
      typeof message?.content === 'string'
      && message.content.split('\n').some((line) => (
        line === `${expectedStampedSeed}${String(expectedHistoryMessage ?? '')}`
      ))
    ))) {
      failures.push('persisted PromptPlan does not contain the exact seeded history stamp');
    }
    if (
      typeof rawResponse !== 'string'
      || !rawResponse.split('\n').some((line) => line.startsWith(expectedStampedSeed))
    ) {
      failures.push('raw persisted model response did not echo the exact seeded history stamp');
    }
  }
  const assistant = turnRecord?.assistantMessage?.content;
  if (typeof assistant !== 'string' || assistant.trim().length === 0) {
    failures.push('persisted assistant reply is missing');
  } else if (assistant.split('\n').some((line) => HISTORY_STAMP_LINE_PREFIX.test(line))) {
    failures.push('persisted assistant reply leaked a leading conversation-history stamp');
  } else if (
    typeof expectedHistoryStamp === 'string'
    && typeof rawResponse === 'string'
    && rawResponse.split('\n').some((line) => line.startsWith(`${expectedHistoryStamp} `))
    && assistant !== stripRenderedHistoryStamps(rawResponse)
  ) {
    failures.push('persisted assistant reply does not equal the raw response after the exact history-stamp strip');
  }
  return failures;
}

export function validateSseTurnProof({ turnRecord, sideChecks }) {
  const failures = completedTurnFailures(turnRecord);
  const stream = sideChecks?.sse;
  if (asArray(stream?.parseErrors).length > 0) {
    failures.push(`SSE stream contained ${String(stream.parseErrors.length)} malformed data frame(s)`);
  }
  if (!finiteNonNegative(stream?.firstContentAtMs) || !stream?.firstContent) {
    failures.push('SSE stream produced no first non-empty content delta');
  }
  if (!finiteNonNegative(stream?.terminalAtMs)) {
    failures.push('SSE stream produced no terminal event');
  } else if (
    finiteNonNegative(stream?.firstContentAtMs)
    && stream.firstContentAtMs > stream.terminalAtMs
  ) {
    failures.push('SSE first content delta arrived after the terminal event');
  }
  if (
    typeof stream?.contentText !== 'string'
    || stream.contentText.length === 0
    || stream.contentText !== turnRecord?.assistantMessage?.content
  ) {
    failures.push('SSE content does not match the exact persisted TurnRecord assistant message');
  }
  const firstToken = asArray(turnRecord?.observability?.stages)
    .find((stage) => stage?.stage === 'first-token');
  const ttft = firstToken?.data?.ttftMs ?? firstToken?.elapsedMs;
  if (firstToken?.data?.source !== 'stream' || !finiteNonNegative(ttft)) {
    failures.push('persisted TurnRecord is missing finite stream first-token/ttft observability');
  }
  return failures;
}

export async function validatePersistedProof(testCase, evidence) {
  if (!testCase?.proof) return [];
  if (typeof testCase.validatePersistedProof !== 'function') {
    return [`case ${String(testCase.id)} declares persisted proof but has no validator`];
  }
  try {
    const failures = await testCase.validatePersistedProof(evidence);
    if (!Array.isArray(failures)) {
      return [`case ${String(testCase.id)} persisted proof validator returned a non-array`];
    }
    return failures
      .filter((failure) => typeof failure === 'string' && failure.trim().length > 0)
      .map((failure) => failure.trim());
  } catch (error) {
    return [
      `case ${String(testCase.id)} persisted proof validator threw: ${
        error instanceof Error ? error.message : String(error)
      }`,
    ];
  }
}
