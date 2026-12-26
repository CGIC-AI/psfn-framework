import { spawn } from 'node:child_process';
import { JSONRPCErrorException } from 'json-rpc-2.0';
import type {
  BeadsAction,
  BeadsActionResult,
  BeadsCloseParams,
  BeadsCreateParams,
  BeadsIssueStatus,
  BeadsReadyParams,
  BeadsShowParams,
  BeadsSyncParams,
  BeadsUpdateParams,
  GitHubProjectBulkSyncResult,
} from '../protocol.js';
import { GatewayErrors } from '../protocol.js';
import { type GatewayMethodRuntime, defineGatedMethod } from './types.js';
import { registerGatedDescriptors } from './register.js';
import { gatewayMethodParamDecoders } from './params.js';
import { createComponentLogger } from '../../../shared/logger.js';
import { toErrorMessage } from '../../../shared/utils/errors.js';
import { isRecord } from '../../../shared/utils/types.js';
import { PROCESS_TERMINATION_GRACE_TIMEOUT_MS } from '../../../shared/process-termination-policy.js';
import type { AuthenticatedShardWorkloadIdentity } from '../../../system/capabilities/shard-approval-grant-contracts.js';
import {
  syncAllBeadsToGitHubProject,
  syncMutatedBeadToGitHubProject,
} from './beads-github-project-sync.js';

const log = createComponentLogger('GatewayBeads');

const DEFAULT_BD_TIMEOUT_MS = 12_000;
const MAX_BD_OUTPUT_CHARS = 250_000;
const MAX_ISSUE_REF_CHARS = 128;
const MAX_TITLE_CHARS = 200;
const MAX_DESCRIPTION_CHARS = 20_000;
const MAX_ACCEPTANCE_CHARS = 10_000;
const MAX_REASON_CHARS = 400;
const MAX_ACTOR_CHARS = 64;
const MAX_DEPENDENCIES = 16;

const ISSUE_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const ACTOR_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const BEADS_ISSUE_TYPES = new Set(['bug', 'feature', 'task', 'epic', 'chore']);
const BEADS_ISSUE_STATUSES = new Set(['open', 'in_progress', 'blocked', 'closed']);
const DEFAULT_ACTOR = 'runtime-agent';

function deny(message: string): never {
  throw new JSONRPCErrorException(message, GatewayErrors.POLICY_DENIED);
}

function resolveShardCaller(
  runtime: GatewayMethodRuntime,
  channelId: string | undefined,
): AuthenticatedShardWorkloadIdentity | undefined {
  return runtime.resolveShardWorkloadForChannel?.(channelId)?.identity;
}

function requireOwnedIssue(payload: unknown, shardId: string, id: string): void {
  const issue = Array.isArray(payload) && payload.length === 1 ? payload[0] : payload;
  if (!isRecord(issue)) {
    deny(`beads.close ownership denied for ${id}: issue ownership could not be verified`);
  }
  const owners = [issue.owner, issue.assignee, issue.created_by]
    .filter((value): value is string => typeof value === 'string');
  if (!owners.includes(shardId)) {
    deny(`beads.close ownership denied for ${id}: authenticated shard does not own this issue`);
  }
}

function normalizeActor(value: unknown): string {
  if (value === undefined) return DEFAULT_ACTOR;
  if (typeof value !== 'string') {
    deny('beads actor must be a string');
  }
  const actor = value.trim();
  if (!actor) {
    deny('beads actor must be non-empty when provided');
  }
  if (actor.length > MAX_ACTOR_CHARS || !ACTOR_PATTERN.test(actor)) {
    deny('beads actor contains invalid characters or is too long');
  }
  return actor;
}

function parseIssueRef(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    deny(`${field} must be a string`);
  }
  const ref = value.trim();
  if (!ref) {
    deny(`${field} is required`);
  }
  if (ref.length > MAX_ISSUE_REF_CHARS || !ISSUE_REF_PATTERN.test(ref) || ref.includes(',')) {
    deny(`${field} contains invalid characters`);
  }
  return ref;
}

function parseIssueTitle(value: unknown): string {
  if (typeof value !== 'string') {
    deny('beads.create title must be a string');
  }
  const title = value.trim();
  if (!title) {
    deny('beads.create title is required');
  }
  if (title.length > MAX_TITLE_CHARS || title.includes('\0')) {
    deny('beads.create title is invalid or too long');
  }
  return title;
}

function parseOptionalIssueText(
  value: unknown,
  field: 'description' | 'acceptance',
  maxChars: number,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    deny(`beads.create ${field} must be a string`);
  }
  const text = value.trim();
  if (!text || text.length > maxChars || text.includes('\0')) {
    deny(`beads.create ${field} must be non-empty and at most ${maxChars} characters`);
  }
  return text;
}

function parseCloseReason(value: unknown): string {
  if (typeof value !== 'string') {
    deny('beads.close reason must be a string');
  }
  const reason = value.trim();
  if (!reason) {
    deny('beads.close reason is required');
  }
  if (reason.length > MAX_REASON_CHARS || reason.includes('\0')) {
    deny('beads.close reason is invalid or too long');
  }
  return reason;
}

function parseIssueType(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    deny('beads.create issueType must be a string');
  }
  const issueType = value.trim().toLowerCase();
  if (!BEADS_ISSUE_TYPES.has(issueType)) {
    deny(`Unsupported issue type "${issueType}"`);
  }
  return issueType;
}

function parseIssueStatus(value: unknown): BeadsIssueStatus | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    deny('beads.update status must be a string');
  }
  const status = value.trim().toLowerCase();
  if (!BEADS_ISSUE_STATUSES.has(status)) {
    deny(`Unsupported issue status "${status}"`);
  }
  return status as BeadsIssueStatus;
}

function parsePriority(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    deny(`${field} must be an integer between 0 and 4`);
  }
  const normalized = Math.floor(value);
  if (normalized < 0 || normalized > 4) {
    deny(`${field} must be an integer between 0 and 4`);
  }
  return normalized;
}

function parseDependencies(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    deny('beads.create deps must be an array of dependency references');
  }
  if (value.length > MAX_DEPENDENCIES) {
    deny(`beads.create deps exceeds max length (${MAX_DEPENDENCIES})`);
  }

  const deps: string[] = [];
  for (const entry of value) {
    deps.push(parseIssueRef(entry, 'dependency'));
  }
  return deps;
}

function parseBdJson(stdout: string, action: BeadsAction): unknown {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return [];
  }
  try {
    return JSON.parse(trimmed);
  } catch (error) {
    throw new JSONRPCErrorException(
      `beads.${action} returned invalid JSON: ${toErrorMessage(error)}`,
      GatewayErrors.PROVIDER_ERROR,
    );
  }
}

async function runBdCommand(
  action: BeadsAction,
  args: readonly string[],
  runtime: GatewayMethodRuntime,
): Promise<unknown> {
  return await new Promise<unknown>((resolveResult, rejectResult) => {
    const child = spawn('bd', [action, ...args, '--json'], {
      cwd: runtime.workspacePath,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let totalChars = 0;
    let truncated = false;
    let settled = false;
    let timedOut = false;

    const finalize = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutHandle);
      fn();
    };

    const append = (target: 'stdout' | 'stderr', chunk: Buffer | string): void => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (!text) return;

      const remaining = MAX_BD_OUTPUT_CHARS - totalChars;
      if (remaining <= 0) {
        truncated = true;
        return;
      }

      const next = text.length > remaining ? text.slice(0, remaining) : text;
      totalChars += next.length;
      if (target === 'stdout') stdout += next;
      else stderr += next;
      if (next.length < text.length) {
        truncated = true;
      }
    };

    const timeoutHandle = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), PROCESS_TERMINATION_GRACE_TIMEOUT_MS).unref();
    }, DEFAULT_BD_TIMEOUT_MS);

    child.stdout.on('data', (chunk) => append('stdout', chunk));
    child.stderr.on('data', (chunk) => append('stderr', chunk));

    child.once('error', (error) => {
      finalize(() => {
        rejectResult(new JSONRPCErrorException(
          `beads.${action} failed to start: ${toErrorMessage(error)}`,
          GatewayErrors.PROVIDER_ERROR,
        ));
      });
    });

    child.once('close', (code) => {
      finalize(() => {
        if (timedOut) {
          rejectResult(new JSONRPCErrorException(
            `beads.${action} timed out after ${DEFAULT_BD_TIMEOUT_MS}ms`,
            GatewayErrors.PROVIDER_ERROR,
          ));
          return;
        }
        if (truncated) {
          rejectResult(new JSONRPCErrorException(
            `beads.${action} output exceeded ${MAX_BD_OUTPUT_CHARS} chars`,
            GatewayErrors.PROVIDER_ERROR,
          ));
          return;
        }
        if (code !== 0) {
          const errorDetails = stderr.trim() || stdout.trim() || `exit code ${code}`;
          rejectResult(new JSONRPCErrorException(
            `beads.${action} failed: ${errorDetails}`,
            GatewayErrors.PROVIDER_ERROR,
          ));
          return;
        }
        resolveResult(parseBdJson(stdout, action));
      });
    });
  });
}

async function recordBeadsAudit(
  runtime: GatewayMethodRuntime,
  event: {
    actor: string;
    action: BeadsAction;
    target: string;
    result: 'success' | 'error';
  },
  durationMs: number,
  error?: string,
): Promise<void> {
  await runtime.recordAuditEvent?.({
    method: 'beads.action',
    decision: event.result === 'success' ? 'ALLOW' : 'DENY',
    params: event,
    durationMs,
    ...(error ? { error } : {}),
  });
}

/** The action is done: a lost audit line is reported, but it must not make the caller do it again. */
async function recordSucceededAction(
  runtime: GatewayMethodRuntime,
  action: BeadsAction,
  actor: string,
  target: string,
  durationMs: number,
): Promise<void> {
  try {
    await recordBeadsAudit(runtime, { actor, action, target, result: 'success' }, durationMs);
  } catch (error) {
    log.error('Issue tracker action succeeded, but its audit record was not written', {
      action,
      taskId: target,
      error,
    });
  }
}

let lastMirrorWork: Promise<unknown> = Promise.resolve();

/** One after the other: an update or a close needs the project item that mirroring the creation makes. */
function inMirrorOrder<T>(work: () => Promise<T>): Promise<T> {
  const result = lastMirrorWork.then(work);
  lastMirrorWork = result.catch(() => undefined);
  return result;
}

/** Mirror a change beside its result. The caller only needs the change itself. */
function mirrorChange(
  runtime: GatewayMethodRuntime,
  action: 'create' | 'update' | 'close',
  target: string,
  payload: unknown,
): void {
  inMirrorOrder(async () => await syncMutatedBeadToGitHubProject(runtime.workspacePath, action, target, payload))
    .then((mirrored) => {
      if (mirrored?.state !== 'error') return;
      log.warn('Issue change did not reach the GitHub project', {
        action,
        taskId: mirrored.issueId,
        error: mirrored.reason,
      });
    })
    .catch((error: unknown) => {
      log.warn('Issue change did not reach the GitHub project', { action, error });
    });
}

async function executeBeadsAction(
  runtime: GatewayMethodRuntime,
  action: BeadsAction,
  actor: string,
  target: string,
  buildArgs: () => string[],
): Promise<BeadsActionResult> {
  const startedAt = Date.now();
  let payload: unknown;
  try {
    const args = buildArgs();
    payload = await runBdCommand(action, args, runtime);
  } catch (error) {
    const message = toErrorMessage(error);
    try {
      await recordBeadsAudit(runtime, {
        actor,
        action,
        target,
        result: 'error',
      }, Date.now() - startedAt, message);
    } catch (auditError) {
      throw new AggregateError(
        [error, auditError],
        `Beads action "${action}" failed and its audit record could not be persisted`,
        { cause: error },
      );
    }
    throw error;
  }
  if (action === 'create' || action === 'update' || action === 'close') {
    mirrorChange(runtime, action, target, payload);
  }
  await recordSucceededAction(runtime, action, actor, target, Date.now() - startedAt);
  return { actor, action, target, result: 'success', payload };
}

const DEFAULT_READY_LIMIT = 20;
const MAX_READY_LIMIT = 100;

function parseReadyLimit(value: unknown): number {
  if (value === undefined || value === null) return DEFAULT_READY_LIMIT;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    deny('beads.ready limit must be a number');
  }
  const normalized = Math.floor(value as number);
  if (normalized < 1 || normalized > MAX_READY_LIMIT) {
    deny(`beads.ready limit must be between 1 and ${MAX_READY_LIMIT}`);
  }
  return normalized;
}

function summaryActor(value: unknown): string {
  return typeof value === 'string' && value.trim()
    ? value.trim().slice(0, MAX_ACTOR_CHARS)
    : DEFAULT_ACTOR;
}

const beadsDescriptors = [
  defineGatedMethod<BeadsReadyParams, BeadsActionResult>({
    name: 'beads.ready',
    decode: gatewayMethodParamDecoders['beads.ready'],
    handler: async (params: BeadsReadyParams, runtime) => {
      const actor = normalizeActor(params.actor);
      const limit = parseReadyLimit(params.limit);
      return executeBeadsAction(runtime, 'ready', actor, 'ready', () => ['-n', String(limit)]);
    },
    summary: (params: BeadsReadyParams) => ({
      actor: summaryActor(params.actor),
      action: 'ready',
      target: 'ready',
    }),
    approvalAction: 'issue.read',
    approvalScope: () => 'ready',
  }),
  defineGatedMethod<BeadsShowParams, BeadsActionResult>({
    name: 'beads.show',
    decode: gatewayMethodParamDecoders['beads.show'],
    handler: async (params: BeadsShowParams, runtime) => {
      const actor = normalizeActor(params.actor);
      const id = parseIssueRef(params.id, 'id');
      return executeBeadsAction(runtime, 'show', actor, id, () => [id]);
    },
    summary: (params: BeadsShowParams) => ({
      actor: summaryActor(params.actor),
      action: 'show',
      target: typeof params.id === 'string' ? params.id : '<invalid>',
    }),
    approvalAction: 'issue.read',
    approvalScope: (params: BeadsShowParams) => (
      typeof params.id === 'string' ? params.id : 'unknown'
    ),
  }),
  defineGatedMethod<BeadsCreateParams, BeadsActionResult>({
    name: 'beads.create',
    decode: gatewayMethodParamDecoders['beads.create'],
    handler: async (params: BeadsCreateParams, runtime) => {
      const shardCaller = resolveShardCaller(runtime, params.channelId);
      const actor = shardCaller?.shardId ?? normalizeActor(params.actor);
      return executeBeadsAction(
        runtime,
        'create',
        actor,
        'new',
        () => {
          const title = parseIssueTitle(params.title);
          const description = parseOptionalIssueText(
            params.description,
            'description',
            MAX_DESCRIPTION_CHARS,
          );
          const acceptance = parseOptionalIssueText(
            params.acceptance,
            'acceptance',
            MAX_ACCEPTANCE_CHARS,
          );
          const issueType = parseIssueType(params.issueType);
          const priority = parsePriority(params.priority, 'beads.create priority');
          const deps = parseDependencies(params.deps);
          const parent = params.parent === undefined
            ? undefined
            : parseIssueRef(params.parent, 'parent');

          const args = [title];
          if (description) {
            args.push('--description', description);
          }
          if (acceptance) {
            args.push('--acceptance', acceptance);
          }
          if (issueType) {
            args.push('-t', issueType);
          }
          if (priority !== undefined) {
            args.push('-p', String(priority));
          }
          if (deps.length > 0) {
            args.push('--deps', deps.join(','));
          }
          if (parent) {
            args.push('--parent', parent);
          }
          if (shardCaller) {
            args.push('--assignee', shardCaller.shardId);
          }
          return args;
        },
      );
    },
    summary: (params: BeadsCreateParams) => ({
      actor: summaryActor(params.actor),
      action: 'create',
      target: 'new',
      issueType: params.issueType,
      hasDescription: typeof params.description === 'string' && params.description.trim().length > 0,
      hasAcceptance: typeof params.acceptance === 'string' && params.acceptance.trim().length > 0,
      hasParent: typeof params.parent === 'string' && params.parent.trim().length > 0,
      dependencyCount: Array.isArray(params.deps) ? params.deps.length : 0,
    }),
    approvalAction: 'issue.write',
    approvalScope: () => 'create',
  }),
  defineGatedMethod<BeadsUpdateParams, BeadsActionResult>({
    name: 'beads.update',
    decode: gatewayMethodParamDecoders['beads.update'],
    handler: async (params: BeadsUpdateParams, runtime) => {
      const actor = normalizeActor(params.actor);
      const id = parseIssueRef(params.id, 'id');
      return executeBeadsAction(
        runtime,
        'update',
        actor,
        id,
        () => {
          const status = parseIssueStatus(params.status);
          const priority = parsePriority(params.priority, 'beads.update priority');
          if (!status && priority === undefined) {
            deny('beads.update requires at least one of status or priority');
          }

          const args = [id];
          if (status) {
            args.push('--status', status);
          }
          if (priority !== undefined) {
            args.push('--priority', String(priority));
          }
          return args;
        },
      );
    },
    summary: (params: BeadsUpdateParams) => ({
      actor: summaryActor(params.actor),
      action: 'update',
      target: typeof params.id === 'string' ? params.id : '<invalid>',
      status: params.status,
      priority: params.priority,
    }),
    approvalAction: 'issue.write',
    approvalScope: (params: BeadsUpdateParams) => (
      typeof params.id === 'string' ? params.id : 'unknown'
    ),
  }),
  defineGatedMethod<BeadsCloseParams, BeadsActionResult>({
    name: 'beads.close',
    decode: gatewayMethodParamDecoders['beads.close'],
    handler: async (params: BeadsCloseParams, runtime) => {
      const shardCaller = resolveShardCaller(runtime, params.channelId);
      if (!shardCaller) {
        deny('beads.close is not granted to the main companion');
      }
      const actor = shardCaller.shardId;
      const id = parseIssueRef(params.id, 'id');
      const issue = await runBdCommand('show', [id], runtime);
      requireOwnedIssue(issue, shardCaller.shardId, id);
      return executeBeadsAction(
        runtime,
        'close',
        actor,
        id,
        () => {
          const reason = parseCloseReason(params.reason);
          return [id, '--reason', reason];
        },
      );
    },
    summary: (params: BeadsCloseParams) => ({
      actor: summaryActor(params.actor),
      action: 'close',
      target: typeof params.id === 'string' ? params.id : '<invalid>',
    }),
    approvalAction: 'issue.close',
    approvalScope: (params: BeadsCloseParams) => (
      typeof params.id === 'string' ? params.id : 'unknown'
    ),
  }),
  defineGatedMethod<BeadsSyncParams, BeadsActionResult>({
    name: 'beads.sync',
    decode: gatewayMethodParamDecoders['beads.sync'],
    handler: async (params: BeadsSyncParams, runtime) => {
      const actor = normalizeActor(params.actor);
      const startedAt = Date.now();
      let sync: GitHubProjectBulkSyncResult;
      try {
        sync = await inMirrorOrder(async () => await syncAllBeadsToGitHubProject(runtime.workspacePath));
      } catch (error) {
        const message = toErrorMessage(error);
        try {
          await recordBeadsAudit(runtime, {
            actor,
            action: 'sync',
            target: 'sync',
            result: 'error',
          }, Date.now() - startedAt, message);
        } catch (auditError) {
          throw new AggregateError(
            [error, auditError],
            'Beads sync failed and its audit record could not be persisted',
            { cause: error },
          );
        }
        throw error;
      }
      await recordSucceededAction(runtime, 'sync', actor, 'sync', Date.now() - startedAt);
      return {
        actor,
        action: 'sync',
        target: 'sync',
        result: 'success',
        payload: sync,
        sync: [sync],
      };
    },
    summary: (params: BeadsSyncParams) => ({
      actor: summaryActor(params.actor),
      action: 'sync',
      target: 'sync',
    }),
    approvalAction: 'issue.close',
    approvalScope: () => 'sync',
  }),
];

export function registerBeadsMethods(runtime: GatewayMethodRuntime): void {
  registerGatedDescriptors(runtime, beadsDescriptors);
}
