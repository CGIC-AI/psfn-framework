import {
  AlertTriangle,
  Camera,
  FileText,
  Image,
  LockKeyhole,
  Mic,
  Paperclip,
  RefreshCw,
} from 'lucide-react';
import { useState } from 'react';
import type { ApprovalPanelState, ApprovalRequestView } from '../lib/approvals.js';
import type { ArtifactShelfItem, ArtifactShelfState } from '../lib/artifacts.js';
import { SightChoices, SightNote } from './sight-view.js';
import type { SightController } from './use-sight.js';

export function ToastLayer({
  approvals,
  artifacts,
  error,
  locationNotice,
  onApprovalDecision,
  updateReady,
  voiceNotice,
}: {
  approvals: ApprovalPanelState;
  artifacts: ArtifactShelfState;
  error: string | null;
  locationNotice: string | null;
  onApprovalDecision: (id: string, decision: 'approve' | 'deny') => void;
  updateReady: boolean;
  voiceNotice: string | null;
}) {
  const hasToasts = error
    || locationNotice
    || updateReady
    || voiceNotice
    || approvals.requests.length > 0
    || artifacts.items.length > 0;
  if (!hasToasts) return null;

  return (
    <section className="toast-layer" aria-label="Contextual updates" tabIndex={0}>
      {voiceNotice && (
        <article className="context-toast voice-toast">
          <Mic aria-hidden />
          <div>
            <strong>Voice Mode</strong>
            <p>{voiceNotice}</p>
          </div>
        </article>
      )}
      {updateReady && (
        <article className="context-toast update-toast" role="status">
          <RefreshCw aria-hidden />
          <div>
            <strong>Update ready</strong>
            <p>Reload this page when your draft and live work are safe.</p>
          </div>
        </article>
      )}
      {error && (
        <article className="context-toast error-toast">
          <AlertTriangle aria-hidden />
          <div>
            <strong>Needs attention</strong>
            <p>{error}</p>
          </div>
        </article>
      )}
      {locationNotice && (
        <article className="context-toast update-toast" role="status">
          <AlertTriangle aria-hidden />
          <div>
            <strong>Location update</strong>
            <p>{locationNotice}</p>
          </div>
        </article>
      )}
      {approvals.requests.map((request) => (
        <ApprovalCard key={request.id} request={request} onDecision={onApprovalDecision} />
      ))}
      {artifacts.items.map((item) => (
        <ArtifactCard key={item.id} item={item} />
      ))}
    </section>
  );
}

export function ApprovalCard({
  request,
  onDecision,
}: {
  request: ApprovalRequestView;
  onDecision: (id: string, decision: 'approve' | 'deny') => void;
}) {
  const pending = request.status === 'pending';
  const attribution = approvalAttributionLabel(request);
  const grant = approvalGrantModeLabel(request);
  const details = approvalDetailRows(request);
  return (
    <article className={`context-toast approval-toast ${request.status}`}>
      <LockKeyhole aria-hidden />
      <div>
        <strong>{attribution ?? 'Approval Request'}</strong>
        <p>{request.title}</p>
        <p>{request.redactedContext}</p>
        <p className="approval-timing">
          Requested <time dateTime={request.requestedAt}>{formatApprovalTimestamp(request.requestedAt)}</time>
          {request.expiresAt && (
            <>
              {' · Expires '}
              <time dateTime={request.expiresAt}>{formatApprovalTimestamp(request.expiresAt)}</time>
            </>
          )}
        </p>
        {details.length > 0 && (
          <dl className="approval-details">
            {details.map((row) => (
              <div key={row.label} className="approval-detail">
                <dt>{row.label}</dt>
                <dd>{row.value}</dd>
              </div>
            ))}
          </dl>
        )}
        {grant !== null && <p className="approval-grant">{grant}</p>}
        {pending ? (
          <>
            {request.expiresInSeconds !== null && (
              <p className="approval-expiry" aria-live="polite">
                Expires in {request.expiresInSeconds}s
              </p>
            )}
            <div className="toast-actions">
              <button type="button" onClick={() => onDecision(request.id, 'deny')}>
                Deny
              </button>
              <button type="button" onClick={() => onDecision(request.id, 'approve')}>
                Approve
              </button>
            </div>
          </>
        ) : (
          <p className={`approval-resolution ${request.status}`}>
            {approvalStatusLabel(request.status)}
          </p>
        )}
      </div>
    </article>
  );
}

/** "Parent · Shard" heading when server-resolved attribution is present. */
function approvalAttributionLabel(request: ApprovalRequestView): string | null {
  const attribution = request.attribution;
  if (!attribution) return null;
  return attribution.shardLabel
    ? `${attribution.parentLabel} · ${attribution.shardLabel}`
    : attribution.parentLabel;
}

/** Exact server-offered grant mode; never client-invented. */
function approvalGrantModeLabel(request: ApprovalRequestView): string | null {
  const grant = request.grantMode;
  if (!grant) return null;
  return grant.kind === 'once'
    ? 'Grants one-time access'
    : `Grants access for ${grant.ttlSeconds}s`;
}

/** Redacted action/scope/reason/source rows, in stable order. */
function approvalDetailRows(request: ApprovalRequestView): Array<{ label: string; value: string }> {
  const rows: Array<{ label: string; value: string }> = [];
  if (request.attribution) {
    rows.push({ label: 'Parent ID', value: request.attribution.parentId });
    if (request.attribution.shardId) {
      rows.push({ label: 'Shard ID', value: request.attribution.shardId });
    }
  }
  if (request.action) rows.push({ label: 'Action', value: request.action });
  if (request.scope) rows.push({ label: 'Scope', value: request.scope });
  if (request.reason) rows.push({ label: 'Reason', value: request.reason });
  if (request.sourceSystem) rows.push({ label: 'Source', value: request.sourceSystem });
  return rows;
}

function formatApprovalTimestamp(timestamp: string): string {
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(Date.parse(timestamp));
}

function ArtifactCard({ item }: { item: ArtifactShelfItem }) {
  return (
    <article className="context-toast artifact-toast">
      <FileText aria-hidden />
      <div>
        <strong>Artifact Created</strong>
        <p>{item.label} · {item.mediaType}</p>
        <p className="artifact-provenance">{item.provenance}</p>
        {item.picture
          ? <ArtifactPicture address={item.picture} label={item.label} />
          : <p className="artifact-preview-note">Preview unavailable</p>}
      </div>
    </article>
  );
}

function ArtifactPicture({ address, label }: { address: string; label: string }) {
  const [state, setState] = useState<'closed' | 'loading' | 'shown' | 'failed'>('closed');
  return (
    <>
      {(state === 'loading' || state === 'shown') && (
        <img
          className="artifact-preview-image"
          src={address}
          alt={`Preview of ${label}`}
          onLoad={() => setState('shown')}
          onError={() => setState('failed')}
        />
      )}
      {state === 'failed' && (
        <p className="artifact-preview-note error">This picture could not be opened. It may no longer be available here.</p>
      )}
      {state !== 'shown' && (
        <div className="toast-actions">
          <button type="button" onClick={() => setState('loading')} disabled={state === 'loading'}>
            {state === 'loading' ? 'Loading…' : state === 'failed' ? 'Retry' : 'View'}
          </button>
        </div>
      )}
    </>
  );
}

function approvalStatusLabel(status: ApprovalRequestView['status']): string {
  switch (status) {
    case 'approved':
      return 'Approved';
    case 'denied':
      return 'Denied';
    case 'expired':
      return 'Expired';
    case 'blocked':
      return 'Blocked';
    case 'pending':
      return 'Pending';
  }
}

export function AttachmentMenu({ sight, onChosen }: {
  /** Undefined where she cannot look. */
  sight?: SightController | undefined;
  onChosen: () => void;
}) {
  if (sight) {
    return (
      <div className="attachment-menu" role="group" aria-label="What she can see">
        <SightNote />
        <SightChoices sight={sight} onChosen={onChosen} />
      </div>
    );
  }
  return (
    <div className="attachment-menu" role="menu" aria-label="Attachments unavailable">
      <p>File and photo sharing is not available yet. You can paste text into your message.</p>
      <button type="button" role="menuitem" disabled><Paperclip aria-hidden />Upload file</button>
      <button type="button" role="menuitem" disabled><Image aria-hidden />Upload image</button>
      <button type="button" role="menuitem" disabled><Camera aria-hidden />Take photo</button>
    </div>
  );
}
