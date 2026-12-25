import type { ApprovalStreamEntry, HubStreamState } from './stream/hub-stream.js';
import { COMPANION_APPROVALS_V2_CAPABILITY } from '../../../src/shared/contracts/companion-relay.js';

export type ApprovalCapabilityState = 'available' | 'unsupported';

export type ApprovalRequestStatus = ApprovalStreamEntry['status'];

export interface ApprovalRequestView extends Pick<
  ApprovalStreamEntry,
  'sourceSystem' | 'attribution' | 'action' | 'scope' | 'reason' | 'grantMode'
> {
  id: string;
  title: string;
  status: ApprovalRequestStatus;
  requestedAt: string;
  expiresAt?: string;
  redactedContext: string;
  resolvedAt?: string;
  /** Whole seconds until expiry for pending requests; null when not applicable. */
  expiresInSeconds: number | null;
}

export interface ApprovalPanelState {
  capability: ApprovalCapabilityState;
  requests: ApprovalRequestView[];
  blockedReason: string | null;
}

/** Takes an approval decision to the gateway, or refuses it. */
export interface ApprovalDecisionTransport {
  submitApprovalDecision(id: string, decision: 'approve' | 'deny'): void;
}

export const APPROVALS_UNSUPPORTED_REASON =
  'This connection has not granted approval decisions';

/**
 * The gateway sends approvals only to a connection it granted them. Until it
 * has, none are shown, whatever may have arrived.
 */
function approvalsCapabilityAcked(stream: HubStreamState): boolean {
  return (stream.session?.capabilities?.control?.includes('approvals') ?? false)
    && (stream.session?.eventCapabilities?.includes(COMPANION_APPROVALS_V2_CAPABILITY) ?? false);
}

export function deriveApprovalPanelState(
  stream: HubStreamState,
  now: number = Date.now(),
): ApprovalPanelState {
  if (!approvalsCapabilityAcked(stream)) {
    return {
      capability: 'unsupported',
      requests: [],
      blockedReason: APPROVALS_UNSUPPORTED_REASON,
    };
  }
  return {
    capability: 'available',
    requests: stream.approvals.map((entry) => toRequestView(entry, now)),
    blockedReason: null,
  };
}

/**
 * Splits the requests between the chat and the companion chooser. Only those of
 * the companion the person is talking to lie over the chat. The others wait in
 * the chooser, which shows them beside whoever asked; `elsewhere` counts them.
 * A request the chooser has no place for stays here, so that none gets lost.
 */
export function splitApprovals(
  panel: ApprovalPanelState,
  activeCompanionId: string | null,
  roster: readonly { readonly companionId: string }[],
): { here: ApprovalPanelState; elsewhere: number } {
  const isElsewhere = ({ attribution }: ApprovalRequestView): boolean =>
    attribution !== undefined
    && attribution.parentId !== activeCompanionId
    && roster.some(({ companionId }) => companionId === attribution.parentId);
  return {
    here: { ...panel, requests: panel.requests.filter(request => !isElsewhere(request)) },
    elsewhere: panel.requests.filter(request => isElsewhere(request) && request.status === 'pending').length,
  };
}

/**
 * Relay an approve/deny decision. Fails closed if the approvals capability is
 * not acknowledged on the current session.
 */
export function submitApprovalDecision(
  transport: ApprovalDecisionTransport,
  stream: HubStreamState,
  id: string,
  decision: 'approve' | 'deny',
): void {
  if (!approvalsCapabilityAcked(stream)) {
    throw new Error(APPROVALS_UNSUPPORTED_REASON);
  }
  transport.submitApprovalDecision(id, decision);
}

function toRequestView(entry: ApprovalStreamEntry, now: number): ApprovalRequestView {
  const view: ApprovalRequestView = {
    id: entry.id,
    title: entry.title,
    status: entry.status,
    requestedAt: entry.requestedAt,
    expiresAt: entry.expiresAt,
    redactedContext: entry.redactedContext,
    resolvedAt: entry.resolvedAt,
    expiresInSeconds: null,
    sourceSystem: entry.sourceSystem,
    attribution: entry.attribution,
    action: entry.action,
    scope: entry.scope,
    reason: entry.reason,
    grantMode: entry.grantMode,
  };

  if (entry.status !== 'pending' || !entry.expiresAt) {
    return view;
  }

  const expiresAtMs = Date.parse(entry.expiresAt);
  if (Number.isNaN(expiresAtMs)) {
    return view;
  }

  const remainingMs = expiresAtMs - now;
  if (remainingMs <= 0) {
    // Client-side aging: the request lapsed before a resolution came.
    return { ...view, status: 'expired', expiresInSeconds: 0 };
  }
  return { ...view, expiresInSeconds: Math.ceil(remainingMs / 1000) };
}
