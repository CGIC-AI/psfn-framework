import {
  GARDEN_ROUTE_AUTHORIZATION,
  requireGardenRouteAuthorization,
  type GardenRouteAuthorization,
} from './garden-route-authorization.js';
import type { GardenForwardMethod } from './garden-route-types.js';
import { MODEL_USAGE_GROUP_DIMENSIONS } from '../../shared/telemetry/model-usage-attribution.js';
export {
  GARDEN_FORWARD_METHODS,
  GARDEN_RESOURCE_AREAS,
  GARDEN_WORKSPACE_SCOPES,
  type GardenForwardMethod,
  type GardenResourceArea,
  type GardenWorkspaceScope,
} from './garden-route-types.js';

export interface GardenQueryFieldPolicy {
  readonly cardinality: 'singleton' | 'multiple';
  readonly maxValues: number;
}

export interface GardenBodyPolicy {
  readonly mode: 'forbidden' | 'optional' | 'required';
  readonly maxBytes: number;
}

export interface GardenRouteCapability {
  readonly id: string;
  readonly method: GardenForwardMethod;
  /** Canonical path template. `:name` captures one segment; `*name` captures the remainder. */
  readonly pattern: string;
  readonly query: Readonly<Partial<Record<string, GardenQueryFieldPolicy>>>;
  readonly body: GardenBodyPolicy;
  /** Set when the route answers only after long work: how long that work may take. */
  readonly workDeadlineMs?: number;
  readonly authorization: GardenRouteAuthorization;
}

export interface ResolvedGardenRouteCapability {
  readonly capability: GardenRouteCapability;
  readonly pathParams: Readonly<Record<string, string>>;
}

export type AuthorizedGardenRoute<Route extends {
  readonly method: string;
  readonly match: { readonly capabilityPattern: string };
}> = Route & { readonly capability: GardenRouteCapability };

const NO_QUERY = Object.freeze({}) as Readonly<Partial<Record<string, GardenQueryFieldPolicy>>>;
const NO_BODY = Object.freeze({ mode: 'forbidden', maxBytes: 0 }) as GardenBodyPolicy;
const OPTIONAL_BODY = Object.freeze({ mode: 'optional', maxBytes: 65_536 }) as GardenBodyPolicy;
const REQUIRED_BODY = Object.freeze({ mode: 'required', maxBytes: 65_536 }) as GardenBodyPolicy;
const UPLOAD_BODY = Object.freeze({ mode: 'required', maxBytes: 12 * 1_024 * 1_024 }) as GardenBodyPolicy;
const CHAT_BODY = Object.freeze({ mode: 'required', maxBytes: 1_048_576 }) as GardenBodyPolicy;

const singleton = (fields: readonly string[]): Readonly<Partial<Record<string, GardenQueryFieldPolicy>>> =>
  Object.freeze(Object.fromEntries(fields.map((field) => [field, Object.freeze({
    cardinality: 'singleton' as const,
    maxValues: 1,
  })])));

const modelUsageQuery = Object.freeze({
  ...singleton([
    'sinceMs', 'untilMs', 'limit', 'topN', 'provider', 'model', 'toolName', 'purpose',
    'originStage', 'service', 'process', 'sessionId', 'channelId', 'turnId', 'requestId',
    'toolCallId', 'chargeEventId', 'chargeRunId', 'chargeRootRunId', 'chargeParentRunId',
    'shardId', 'subagentId', 'conversationId', 'rootInitiationId', 'workloadType',
    'workloadId', 'slotKey', 'requestedProvider', 'requestedModel', 'runId', 'timezone',
    'cursor', 'callKind', 'callType', 'originType', 'channelType', 'runtimeLaneClass',
    'chargeLane', 'chargeSurface', 'status', 'costSource', 'range', 'bucket', 'sortBy',
    'sortDirection', 'eventOrder',
  ]),
  groupBy: Object.freeze({ cardinality: 'multiple' as const, maxValues: 2 }),
});

/** What the accounting pages keep in their own address, so that a reload or a bookmark shows the same view. */
const accountingPageQuery = singleton([
  'tab', 'range', 'timezone', 'since', 'until', 'bucket', 'groupBy', 'sortBy', 'sortDirection', 'eventOrder',
  ...MODEL_USAGE_GROUP_DIMENSIONS.map(dimension => `filter.${dimension}`),
]);

const queryPolicies: Readonly<Partial<Record<string, Readonly<Partial<Record<string, GardenQueryFieldPolicy>>>>>> =
  Object.freeze({
    '/autonomy': singleton(['tab']),
    '/charge-budget': accountingPageQuery,
    '/chat': singleton(['tab']),
    '/contacts': singleton(['tab']),
    '/identity': singleton(['tab']),
    '/inbox': singleton(['tab']),
    '/memory': singleton(['tab', 'id']),
    '/models': accountingPageQuery,
    '/places': singleton(['tab']),
    '/subsystem-health': singleton(['tab']),
    '/tools': singleton(['tab', 'surface']),
    '/wiki': singleton(['tab', 'scope', 'site']),
    '/api/admin/audit/history': singleton([
      'limit', 'offset', 'actionType', 'decision', 'timeRange', 'source', 'query',
    ]),
    '/api/admin/automata': singleton([
      'status', 'classId', 'taskId', 'limit', 'runOffset', 'busLimit', 'busOffset',
      'busClassId', 'busRunId', 'busTaskId', 'eventId', 'verificationStatus',
    ]),
    '/api/admin/biographical-claims': singleton(['subjectContactId', 'subjectCompanionId']),
    '/api/admin/channels/context-envelope/demotion-notice': singleton(['channelId']),
    '/api/admin/charge-costs': singleton([
      'sinceMs', 'untilMs', 'lane', 'surface', 'channelId', 'runId', 'rootRunId',
    ]),
    '/api/admin/charges': singleton([
      'limit', 'sinceMs', 'untilMs', 'runId', 'channelId', 'peerContactId', 'dayKey',
    ]),
    '/api/admin/concerns': singleton(['includeResolved', 'includeExpired', 'limit', 'contactId']),
    '/api/admin/concerns/:concernId/arcs': singleton(['limit', 'provenanceRef']),
    '/api/admin/contacts': singleton(['limit', 'contactId', 'actor', 'field']),
    '/api/admin/cogsec/blind-review': singleton([]),
    '/api/admin/custody/chain': singleton(['turnId', 'deliveryRef']),
    '/api/admin/custody/sources': singleton(['sourceRef', 'sourceDigest', 'limit', 'cursor']),
    '/api/admin/dashboard': singleton(['costWindow']),
    '/api/admin/dashboard/analysis-workbench-traces': singleton([]),
    '/api/admin/diagnostics': singleton(['windowMs', 'sinceMs', 'limit', 'includeFileLogs']),
    '/api/admin/episodic-memory/episodes': singleton(['limit', 'offset', 'threadId', 'from', 'to']),
    '/api/admin/episodic-memory/episodes/:id/arcs': singleton(['direction', 'arcKind', 'limit']),
    '/api/admin/episodic-memory/threads': singleton(['limit']),
    '/api/admin/escalations': singleton(['state']),
    '/api/admin/evals/observer-sidecar/export': singleton([
      'limit', 'sinceMs', 'untilMs', 'minDivergenceScore', 'privacyClass', 'status',
      'runId', 'evalSessionId', 'scenarioId', 'testRunId', 'turnId', 'format',
    ]),
    '/api/admin/evals/observer-sidecar/latest': singleton([
      'limit', 'sinceMs', 'untilMs', 'minDivergenceScore', 'privacyClass', 'status',
      'runId', 'evalSessionId', 'scenarioId', 'testRunId', 'turnId',
    ]),
    '/api/admin/evals/observer-sidecar/lever-events': singleton([
      'limit', 'sinceMs', 'untilMs', 'lever', 'runId',
    ]),
    '/api/admin/evals/observer-sidecar/observations': singleton([
      'limit', 'sinceMs', 'untilMs', 'minDivergenceScore', 'privacyClass', 'status',
      'runId', 'evalSessionId', 'scenarioId', 'testRunId', 'turnId',
    ]),
    '/api/admin/evals/observer-sidecar/runs': singleton([
      'limit', 'sinceMs', 'untilMs', 'status', 'evalSessionId', 'scenarioId', 'testRunId',
    ]),
    '/api/admin/images/generated': singleton(['tags', 'favorite', 'meaningful', 'milestone', 'q', 'cursor']),
    '/api/admin/letters': singleton(['direction', 'states']),
    '/api/admin/image-references/upload': singleton(['description', 'tags', 'setDefault']),
    '/api/admin/memory': singleton([
      'type', 'sensitivity', 'retention', 'startDate', 'endDate', 'limit', 'offset', 'preference',
    ]),
    '/api/admin/memory/scopes': singleton(['kind']),
    '/api/admin/memory/search': singleton(['q']),
    '/api/admin/memory/shared-background': singleton(['a', 'b', 'limit']),
    '/api/admin/model-usage': modelUsageQuery,
    '/api/admin/model-usage/export': Object.freeze({ ...modelUsageQuery, ...singleton(['format']) }),
    '/api/admin/fleet-model-usage': singleton([
      'range', 'timezone', 'sinceMs', 'untilMs', 'bucket',
    ]),
    '/api/admin/rooms': singleton(['limit', 'offset']),
    '/api/admin/rooms/:channelId/roster': singleton(['limit', 'offset', 'channel']),
    '/api/admin/sessions': singleton(['limit', 'beforeId', 'messagesOnly', 'includeTurns']),
    '/api/admin/sessions/:channelId': singleton(['limit', 'beforeId', 'messagesOnly', 'includeTurns']),
    '/api/admin/sessions/:channelId/detail': singleton(['limit', 'beforeId', 'messagesOnly', 'includeTurns']),
    '/api/admin/sessions/:channelId/search': singleton(['q', 'limit']),
    // 9jld5: the bounded listing resumes from a keyset cursor; it is the only
    // client-supplied field the route reads, and page size stays operator policy.
    '/api/admin/shared-workspace': singleton(['artifactCursor']),
    '/api/admin/shared-workspace/artifact': singleton(['path']),
    '/api/admin/wiki': singleton(['scope']),
    '/api/admin/wiki/search': singleton(['query', 'limit']),
    '/api/admin/wiki/shared-world-proposals': singleton(['state', 'limit']),
    '/api/admin/wiki/shared-world/:siteId': singleton(['id']),
  });

const requiredBodyPatterns = new Set([
  'POST /v1/fleet-auth/lifecycle/binding/complete',
  'POST /v1/fleet-auth/lifecycle/provider/complete',
  'POST /v1/fleet-auth/lifecycle/role/complete',
  'POST /v1/fleet-auth/lifecycle/account/complete',
  'POST /login',
  'POST /api/admin/chat/bootstrap',
  'POST /api/admin/biographical-claims/:claimId/review',
  'PATCH /api/admin/chat/bootstrap',
  'POST /api/admin/concerns/:concernId/transition',
  'POST /api/admin/confirmations/resolve',
  'POST /api/admin/contacts',
  'PUT /api/admin/contacts/:id',
  'PATCH /api/admin/contacts/:id',
  'POST /api/admin/enrollments',
  'POST /api/admin/identity/diff',
  'PATCH /api/admin/identity/fields',
  'POST /api/admin/identity/import',
  'POST /api/admin/identity/onboarding',
  'POST /api/admin/identity/rollback',
  'POST /api/admin/images/generated/:id/promote-reference',
  'POST /api/admin/icp-autonomy/test-initiations',
  'POST /api/admin/icp-autonomy/lifecycle/readmit',
  'POST /api/admin/memory/bulk-delete',
  'POST /api/admin/letters',
  'POST /api/admin/doing-mirror/:itemType/:itemId',
  'POST /api/admin/memory/bulk-update',
  'POST /api/admin/memory/link',
  'DELETE /api/admin/memory/link',
  'PATCH /api/admin/memory/:id/patch',
  'POST /api/admin/memory/scope-update',
  'POST /api/admin/privacy-break-glass/memory/:id/confirm',
  'POST /api/admin/privacy-break-glass/memory/:id/decide',
  'POST /api/admin/privacy-break-glass/profile/:id/confirm',
  'POST /api/admin/privacy-break-glass/profile/:id/decide',
  'POST /api/admin/privacy-break-glass/journal/:id/confirm',
  'POST /api/admin/privacy-break-glass/journal/:id/decide',
  'POST /api/admin/prompts',
  'POST /api/admin/prompts/count-tokens',
  'PATCH /api/admin/prompts/:layerId',
  'POST /api/admin/prompts/reorder',
  'PATCH /api/admin/shards/:shardId/configuration',
  'PUT /api/admin/prompts/runtime-blocks',
  'PUT /api/admin/prompts/foundation',
  'PUT /api/admin/prompts/constitution',
  'PUT /api/admin/prompts/north-star',
  'POST /api/admin/wishlist/:wishId/acknowledge',
  'POST /api/admin/wishlist/:wishId/respond',
  'POST /api/admin/wishlist/:wishId/convert-to-bead',
  'POST /api/admin/wishlist/:wishId/done',
  'POST /api/admin/settings/models',
  'PATCH /api/admin/settings',
  'POST /api/admin/shared-workspace/proposals',
  'POST /api/admin/shared-workspace/reviews/:reviewId/cogsec',
  'POST /api/admin/shared-workspace/reviews/:reviewId/decision',
  'POST /api/admin/wiki/shared-world-proposals/cleanup',
  'POST /api/admin/tools/mcp/release',
]);

const noBodyMutationPatterns = new Set([
  'POST /api/admin/logout',
  'POST /api/admin/channels/bearer-companion',
  'POST /api/admin/contact-approvals/:id/approve',
  'POST /api/admin/contact-approvals/:id/deny',
  'POST /api/admin/contact-approvals/:id/reset',
  'POST /api/admin/graph-proposals/:id/reject',
  'POST /api/admin/image-references/:id/default',
  'POST /api/admin/letters/:letterId/place',
  'POST /api/admin/letters/:letterId/read',
  'POST /api/admin/letters/:letterId/archive',
  'POST /api/admin/automata/reindex',
  'POST /api/admin/models/refresh',
  'POST /api/admin/prompts/:layerId/toggle',
  'DELETE /api/admin/prompts/:layerId',
  'POST /api/admin/wiki/shared-world/:siteId/publish',
  'POST /api/admin/doing-mirror/:itemType/:itemId/retry-letter',
]);

type RouteTuple = readonly [GardenForwardMethod | readonly GardenForwardMethod[], string];

const fixedRoutes: readonly RouteTuple[] = [
  ['POST', '/v1/fleet-auth/lifecycle/binding/complete'],
  ['POST', '/v1/fleet-auth/lifecycle/provider/complete'],
  ['POST', '/v1/fleet-auth/lifecycle/role/complete'],
  ['POST', '/v1/fleet-auth/lifecycle/account/complete'],
  ['POST', '/v1/chat/completions'],
  [['GET', 'POST'], '/login'], ['GET', '/health'], ['POST', '/api/admin/logout'],
  ['GET', '/api/admin/action-pipe'], ['GET', '/api/admin/audit/history'],
  ['GET', '/api/admin/automata'], ['POST', '/api/admin/automata/reindex'],
  ['GET', '/api/admin/charge-costs'], ['GET', '/api/admin/charges'],
  ['GET', '/api/admin/concerns'], ['POST', '/api/admin/concerns/resolve-stale'],
  ['GET', '/api/admin/confirmations'], ['POST', '/api/admin/confirmations/resolve'],
  ['GET', '/api/admin/contact-approvals'], [['GET', 'POST'], '/api/admin/contacts'],
  ['GET', '/api/admin/cogsec/blind-review'],
  ['GET', '/api/admin/custody/chain'], ['GET', '/api/admin/custody/sources'],
  ['GET', '/api/admin/dashboard'], ['GET', '/api/admin/dashboard/analysis-workbench-traces'],
  ['GET', '/api/admin/diagnostics'],
  ['GET', '/api/admin/biographical-claims'],
  [['GET', 'POST'], '/api/admin/enrollments'],
  ['GET', '/api/admin/episodic-memory/episodes'], ['GET', '/api/admin/episodic-memory/threads'],
  ['GET', '/api/admin/evals/observer-sidecar/export'], ['GET', '/api/admin/evals/observer-sidecar/health'],
  ['GET', '/api/admin/evals/observer-sidecar/latest'], ['GET', '/api/admin/evals/observer-sidecar/lever-events'],
  ['GET', '/api/admin/evals/observer-sidecar/observations'], ['GET', '/api/admin/evals/observer-sidecar/runs'],
  ['GET', '/api/admin/graph-proposals'], ['GET', '/api/admin/group-memory'],
  [['GET', 'POST'], '/api/admin/letters'],
  ['GET', '/api/admin/doing-mirror'],
  ['GET', '/api/admin/identity'], ['POST', '/api/admin/identity/diff'],
  ['PATCH', '/api/admin/identity/fields'], ['POST', '/api/admin/identity/import'],
  ['POST', '/api/admin/identity/onboarding'], ['POST', '/api/admin/identity/rollback'],
  ['POST', '/api/admin/identity/upload'], ['GET', '/api/admin/image-references'],
  ['POST', '/api/admin/image-references/upload'], ['GET', '/api/admin/images/generated'],
  ['POST', '/api/admin/image-references/rollback-default'],
  ['GET', '/api/admin/memory'], ['POST', '/api/admin/memory/bulk-delete'],
  ['POST', '/api/admin/memory/bulk-update'], [['GET', 'POST', 'DELETE'], '/api/admin/memory/elevation'],
  [['POST', 'DELETE'], '/api/admin/memory/link'], ['POST', '/api/admin/memory/scope-update'],
  ['GET', '/api/admin/memory/scopes'], ['GET', '/api/admin/memory/search'],
  ['GET', '/api/admin/memory/shared-background'], ['GET', '/api/admin/model-usage'],
  ['GET', '/api/admin/model-usage/export'], ['GET', '/api/admin/fleet-model-usage'],
  ['GET', '/api/admin/places'],
  ['GET', '/api/admin/places/map'], [['GET', 'POST'], '/api/admin/prompts'],
  ['POST', '/api/admin/prompts/count-tokens'],
  [['GET', 'PUT'], '/api/admin/prompts/constitution'], [['GET', 'PUT'], '/api/admin/prompts/foundation'],
  [['GET', 'PUT'], '/api/admin/prompts/north-star'], ['POST', '/api/admin/prompts/reorder'],
  ['PUT', '/api/admin/prompts/runtime-blocks'], ['GET', '/api/admin/rooms'],
  ['GET', '/api/admin/satellites'], ['GET', '/api/admin/scheduler'],
  ['POST', '/api/admin/scheduler/tasks'], ['GET', '/api/admin/scheduler/wake-window'],
  ['GET', '/api/admin/session-routes'], ['POST', '/api/admin/session-routes/cogsec/apply'],
  ['GET', '/api/admin/session-routes/cogsec/events'], ['POST', '/api/admin/session-routes/cogsec/preview'],
  ['POST', '/api/admin/session-routes/reset'], ['GET', '/api/admin/sessions'],
  ['GET', '/api/admin/shards'], ['GET', '/api/admin/shared-workspace'],
  ['GET', '/api/admin/shared-workspace/artifact'], ['POST', '/api/admin/shared-workspace/proposals'],
  [['GET', 'POST', 'PATCH'], '/api/admin/skills'], ['POST', '/api/admin/skills/toggle'],
  ['GET', '/api/admin/incidents'],
  ['GET', '/api/admin/attention-digest'],
  ['GET', '/api/admin/escalations'], ['POST', '/api/admin/escalations/:id/resolve'],
  ['GET', '/api/admin/subsystem-health'],
  ['GET', '/api/admin/partner-affect/shadow'], ['GET', '/api/admin/partner-affect/observations'],
  ['GET', '/api/admin/tool-conformance/latest'],
  ['POST', '/api/admin/tool-conformance/run'], ['GET', '/api/admin/tools/adaptive'],
  ['POST', '/api/admin/tools/mcp/release'],
  ['GET', '/api/admin/values'], ['GET', '/api/admin/values/attention'],
  ['GET', '/api/admin/values/status'],
  ['GET', '/api/admin/values/reflections/daily'],
  ['GET', '/api/admin/values/reflections/journal'], ['GET', '/api/admin/values/reflections/metacognition'],
  ['GET', '/api/admin/wiki'], ['GET', '/api/admin/wiki/scopes'], ['GET', '/api/admin/wiki/search'],
  ['GET', '/api/admin/wiki/shared-world-proposals'],
  ['POST', '/api/admin/wiki/shared-world-proposals/cleanup'],
  ['GET', '/api/admin/wishlist'],
  [['GET', 'POST'], '/api/admin/channels/bearer-companion'],
  [['GET', 'POST'], '/api/admin/channels/context-envelope'],
  ['GET', '/api/admin/channels/context-envelope/demotion-notice'],
  ['POST', '/api/admin/channels/context-envelope/demote'],
  [['GET', 'PATCH', 'POST'], '/api/admin/chat/bootstrap'], ['GET', '/api/admin/chat/model-room/bootstrap'],
  ['GET', '/api/admin/intake/drift-reviews'], ['GET', '/api/admin/intake/policy'],
  ['GET', '/api/admin/intake/quarantine'], [['GET', 'POST'], '/api/admin/intake/source-lists'],
  ['GET', '/api/admin/models'], ['POST', '/api/admin/models/refresh'],
  [['GET', 'PATCH'], '/api/admin/settings'], [['GET', 'POST'], '/api/admin/settings/models'],
  ['GET', '/api/admin/settings/schema'], ['GET', '/api/admin/icp-autonomy'],
  ['POST', '/api/admin/icp-autonomy/test-initiations'],
  ['POST', '/api/admin/icp-autonomy/do-not-disturb'], ['POST', '/api/admin/icp-autonomy/emergency-disable'],
  ['POST', '/api/admin/icp-autonomy/lifecycle/readmit'],
  ['GET', '/api/admin/room-arbiter'],
];

const dynamicRoutes: readonly RouteTuple[] = [
  ['GET', '/api/admin/biographical-claims/:claimId'],
  ['POST', '/api/admin/biographical-claims/:claimId/review'],
  [['GET', 'PUT', 'PATCH', 'DELETE'], '/api/admin/contacts/:id'],
  ['POST', '/api/admin/contacts/:id/merge'],
  ['POST', '/api/admin/contacts/:id/unlink'],
  ['POST', '/api/admin/contacts/:id/conversation-channel/delete'],
  ['POST', '/api/admin/action-pipe/actions/:actionRef/acknowledge'],
  ['POST', '/api/admin/action-pipe/actions/:actionRef/cancel'], ['GET', '/api/admin/audit/history/:entryId'],
  ['POST', '/api/admin/concerns/:concernId/resolve'], ['POST', '/api/admin/concerns/:concernId/suppress'],
  ['POST', '/api/admin/concerns/:concernId/transition'],
  ['GET', '/api/admin/concerns/:concernId/arcs'],
  ['POST', '/api/admin/contact-approvals/:id/approve'], ['POST', '/api/admin/contact-approvals/:id/deny'],
  ['POST', '/api/admin/contact-approvals/:id/reset'], ['DELETE', '/api/admin/enrollments/:hubIdentityId'],
  ['GET', '/api/admin/episodic-memory/episodes/:id'], ['GET', '/api/admin/episodic-memory/episodes/:id/arcs'],
  ['GET', '/api/admin/episodic-memory/episodes/:id/provenance'],
  ['GET', '/api/admin/episodic-memory/threads/:threadId'],
  ['POST', '/api/admin/graph-proposals/:id/approve'], ['POST', '/api/admin/graph-proposals/:id/reject'],
  ['GET', '/api/admin/group-memory/:channelId'], ['POST', '/api/admin/group-memory/:channelId/backfill'],
  [['PATCH', 'DELETE'], '/api/admin/image-references/:id'], ['GET', '/api/admin/image-references/:id/blob'],
  ['GET', '/api/admin/image-references/:id/lineage'],
  ['POST', '/api/admin/image-references/:id/default'], ['PATCH', '/api/admin/images/generated/:id'],
  ['POST', '/api/admin/letters/:letterId/place'],
  ['POST', '/api/admin/letters/:letterId/read'],
  ['POST', '/api/admin/letters/:letterId/archive'],
  ['POST', '/api/admin/images/generated/:id/promote-reference'],
  ['GET', '/api/admin/images/generated/:id/blob'], [['GET', 'DELETE'], '/api/admin/memory/:id'],
  ['GET', '/api/admin/memory/:id/links'], ['PATCH', '/api/admin/memory/:id/patch'],
  ['POST', '/api/admin/memory/:id/reveal'], ['GET', '/api/admin/memory/scopes/:scopeKey/detail'],
  ['POST', '/api/admin/privacy-break-glass/memory/:id/confirm'],
  ['POST', '/api/admin/privacy-break-glass/memory/:id/decide'],
  ['POST', '/api/admin/privacy-break-glass/profile/:id/confirm'],
  ['POST', '/api/admin/privacy-break-glass/profile/:id/decide'],
  ['POST', '/api/admin/privacy-break-glass/journal/:id/confirm'],
  ['POST', '/api/admin/privacy-break-glass/journal/:id/decide'],
  ['PATCH', '/api/admin/places/satellites/:satelliteId/binding'],
  [['GET', 'PATCH', 'DELETE'], '/api/admin/prompts/:layerId'], ['GET', '/api/admin/prompts/:layerId/diff'],
  ['POST', '/api/admin/prompts/:layerId/rollback'], ['POST', '/api/admin/prompts/:layerId/toggle'],
  ['GET', '/api/admin/rooms/:channelId/roster'], ['PATCH', '/api/admin/scheduler/reflections/:reflectionId'],
  [['PATCH', 'DELETE'], '/api/admin/scheduler/tasks/:taskId'],
  ['GET', '/api/admin/sessions/:channelId'], ['GET', '/api/admin/sessions/:channelId/detail'],
  ['GET', '/api/admin/sessions/:channelId/search'], ['GET', '/api/admin/sessions/:channelId/turns/:turnId'],
  ['GET', '/api/admin/shards/:shardId'], ['POST', '/api/admin/shards/:shardId/review'],
  [['GET', 'PATCH'], '/api/admin/shards/:shardId/configuration'],
  ['POST', '/api/admin/shared-workspace/reviews/:reviewId/cogsec'],
  ['POST', '/api/admin/shared-workspace/reviews/:reviewId/decision'], ['DELETE', '/api/admin/skills/:name'],
  ['GET', '/api/admin/wiki/shared-world-proposals/:proposalId'],
  ['POST', '/api/admin/wiki/shared-world-proposals/:proposalId/approve'],
  ['POST', '/api/admin/wiki/shared-world-proposals/:proposalId/reject'],
  ['GET', '/api/admin/wiki/:id'], ['GET', '/api/admin/wiki/shared-world/:siteId'],
  ['POST', '/api/admin/wiki/shared-world/:siteId/import'], ['POST', '/api/admin/wiki/shared-world/:siteId/publish'],
  ['POST', '/api/admin/wishlist/:wishId/acknowledge'],
  ['POST', '/api/admin/wishlist/:wishId/respond'],
  ['POST', '/api/admin/wishlist/:wishId/convert-to-bead'],
  ['POST', '/api/admin/wishlist/:wishId/done'],
  ['POST', '/api/admin/doing-mirror/:itemType/:itemId'],
  ['POST', '/api/admin/doing-mirror/:itemType/:itemId/retry-letter'],
  ['GET', '/api/admin/intake/drift-reviews/:id'], ['POST', '/api/admin/intake/drift-reviews/:id/resolve'],
  ['GET', '/api/admin/intake/quarantine/:id'], ['POST', '/api/admin/intake/quarantine/:id/confirm'],
  ['POST', '/api/admin/intake/quarantine/:id/decide'],
  ['POST', '/api/admin/icp-autonomy/candidates/:candidateId/cancel'],
  [['GET', 'POST'], '/api/admin/settings/:key'], [['GET', 'POST'], '/api/settings/:key'],
];

export const GARDEN_CLIENT_ROUTES = Object.freeze([
  '/', '/action-pipe', '/analysis-workbench', '/automata', '/autonomy', '/channels', '/charge-budget', '/chat',
  '/cognitive-security/approvals', '/cognitive-security/custody', '/cognitive-security/drift',
  '/cognitive-security/firewall',
  '/cognitive-security/remediation', '/concerns', '/confirmations', '/contact-approvals', '/contacts',
  '/enrollment', '/escalations', '/evals/emotion-sidecar', '/episodic-memory', '/graph-proposals',
  '/identity',
  '/inbox',
  '/fleet-costs', '/images', '/memory', '/model-room', '/models', '/places', '/presence', '/primer', '/prompt-monitor',
  '/prompts', '/room-arbiter', '/rooms', '/satellites', '/scheduler', '/session-recovery', '/sessions',
  '/settings', '/shards', '/shards/:shardId', '/skills', '/subsystem-health', '/telemetry', '/theme', '/tools',
  '/values', '/wiki', '/wishlist', '/letters', '/doing-mirror', '/biographical-profile',
] as const);

/**
 * A live backfill answers with its report when every chunk is extracted. This
 * allows five minutes for each of the four chunks of the default owner policy;
 * it limits the wait for the report, not the run itself.
 */
const workDeadlinesMs: Readonly<Record<string, number>> = {
  'POST /api/admin/group-memory/:channelId/backfill': 20 * 60 * 1_000,
};

function bodyPolicy(method: GardenForwardMethod, pattern: string): GardenBodyPolicy {
  const key = `${method} ${pattern}`;
  if (method === 'POST' && pattern === '/api/admin/image-references/upload') return UPLOAD_BODY;
  if (method === 'POST' && pattern === '/v1/chat/completions') return CHAT_BODY;
  if (requiredBodyPatterns.has(key)) return REQUIRED_BODY;
  if (method === 'GET' || method === 'HEAD' || method === 'WS' || noBodyMutationPatterns.has(key)) {
    return NO_BODY;
  }
  return OPTIONAL_BODY;
}

function buildCatalogue(): readonly GardenRouteCapability[] {
  const tuples: RouteTuple[] = [
    ...fixedRoutes,
    ...dynamicRoutes,
    [['GET', 'HEAD'], '/_app/*assetPath'],
    ['WS', '/api/admin/events'],
    ...GARDEN_CLIENT_ROUTES.map((path): RouteTuple => [['GET', 'HEAD'], path]),
  ];
  const capabilities: GardenRouteCapability[] = [];
  const ids = new Set<string>();
  for (const [methodOrMethods, pattern] of tuples) {
    const methods = typeof methodOrMethods === 'string' ? [methodOrMethods] : methodOrMethods;
    for (const method of methods) {
      const id = `${method} ${pattern}`;
      if (ids.has(id)) throw new Error(`Duplicate Garden route capability: ${id}`);
      ids.add(id);
      const authorization = requireGardenRouteAuthorization(id);
      capabilities.push(Object.freeze({
        id,
        method,
        pattern,
        query: queryPolicies[pattern] ?? NO_QUERY,
        body: bodyPolicy(method, pattern),
        ...(workDeadlinesMs[id] === undefined ? {} : { workDeadlineMs: workDeadlinesMs[id] }),
        authorization,
      }));
    }
  }
  if (GARDEN_ROUTE_AUTHORIZATION.size !== capabilities.length) {
    const capabilityIds = new Set(capabilities.map(({ id }) => id));
    const stale = [...GARDEN_ROUTE_AUTHORIZATION.keys()].filter((id) => !capabilityIds.has(id));
    throw new Error(`Garden authorization classifies absent routes: ${stale.join(', ')}`);
  }
  return Object.freeze(capabilities);
}

export const GARDEN_ROUTE_CAPABILITIES = buildCatalogue();

const GARDEN_ROUTE_CAPABILITY_BY_ID = new Map(
  GARDEN_ROUTE_CAPABILITIES.map((capability) => [capability.id, capability]),
);

export function requireGardenRouteCapability(routeId: string): GardenRouteCapability {
  const capability = GARDEN_ROUTE_CAPABILITY_BY_ID.get(routeId);
  if (!capability) throw new Error(`Garden route capability is not declared: ${routeId}`);
  return capability;
}

export function compileGardenRouteDeclarations<Route extends {
  readonly method: string;
  readonly match: { readonly capabilityPattern: string };
}>(routes: readonly Route[]): Array<AuthorizedGardenRoute<Route>> {
  const seen = new Set<string>();
  const missing: string[] = [];
  for (const route of routes) {
    const id = `${route.method} ${route.match.capabilityPattern}`;
    if (seen.has(id)) throw new Error(`Duplicate active Garden route declaration: ${id}`);
    seen.add(id);
    if (!GARDEN_ROUTE_CAPABILITY_BY_ID.has(id)) missing.push(id);
  }
  if (missing.length > 0) {
    throw new Error(`Garden routes are absent from capability catalogue: ${missing.join(', ')}`);
  }
  return routes.map((route) => {
    const id = `${route.method} ${route.match.capabilityPattern}`;
    const capability = GARDEN_ROUTE_CAPABILITY_BY_ID.get(id);
    if (!capability) throw new Error(`Garden route capability disappeared: ${id}`);
    return Object.freeze({ ...route, capability });
  });
}

function matchPattern(
  pattern: string,
  canonicalPath: string,
): Readonly<Record<string, string>> | null {
  const expected = pattern.split('/');
  const actual = canonicalPath.split('/');
  const params: Record<string, string> = {};
  for (let index = 0; index < expected.length; index += 1) {
    const expectedPart = expected[index];
    if (expectedPart === undefined) return null;
    if (expectedPart.startsWith('*')) {
      if (index !== expected.length - 1 || actual.length <= index) return null;
      params[expectedPart.slice(1)] = actual.slice(index).map(decodeURIComponent).join('/');
      return Object.freeze(params);
    }
    const actualPart = actual.at(index);
    if (actualPart === undefined) return null;
    if (expectedPart.startsWith(':')) params[expectedPart.slice(1)] = decodeURIComponent(actualPart);
    else if (expectedPart !== actualPart) return null;
  }
  return actual.length === expected.length ? Object.freeze(params) : null;
}

export function resolveGardenRouteCapability(
  method: GardenForwardMethod,
  canonicalPath: string,
): ResolvedGardenRouteCapability | null {
  for (const capability of GARDEN_ROUTE_CAPABILITIES) {
    if (capability.method !== method) continue;
    const pathParams = matchPattern(capability.pattern, canonicalPath);
    if (pathParams) return { capability, pathParams };
  }
  return null;
}

/**
 * How long one proxy hop waits for a Garden route. The work deadline is added to
 * the hop's own timeout, so the hop nearest the agent still gives up first. The
 * target may come from a request that nothing has admitted yet: it is compared
 * and never decoded.
 */
export function gardenRouteHopTimeoutMs(
  method: string | undefined,
  requestTarget: string,
  hopTimeoutMs: number,
): number {
  const actual = requestTarget.split('?', 1)[0]!.split('/');
  const route = GARDEN_ROUTE_CAPABILITIES.find((capability) => {
    if (capability.workDeadlineMs === undefined || capability.method !== method) return false;
    const expected = capability.pattern.split('/');
    return expected.length === actual.length
      && expected.every((part, index) => part.startsWith(':') || part === actual[index]);
  });
  return hopTimeoutMs + (route?.workDeadlineMs ?? 0);
}

export function assertGardenRouteDeclarationsCovered(
  routes: readonly AuthorizedGardenRoute<{
    readonly method: string;
    readonly match: { readonly capabilityPattern: string };
  }>[],
): void {
  const seen = new Set<string>();
  for (const route of routes) {
    const key = `${route.method} ${route.match.capabilityPattern}`;
    if (seen.has(key)) throw new Error(`Duplicate active Garden route declaration: ${key}`);
    seen.add(key);
    if (route.capability !== GARDEN_ROUTE_CAPABILITY_BY_ID.get(key)) {
      throw new Error(`Garden route carries mismatched capability metadata: ${key}`);
    }
  }
}
