import { isCompanionDmChannel } from '../../shared/contracts/companion-channels.js';
import { getAllowedSensitivities } from '../../system/trust/policy.js';
import { getRequestContext, resolveAudienceChannelId } from '../../primitives/llm/request-context.js';
import { normalizeChannelPrivacy } from '../../system/trust/context-envelope.js';
import type { ChannelDisclosureContext } from '../../system/trust/policy.js';
import type { SensitivityLevel, TrustLevel } from '../../system/trust/types.js';
import type { ActiveConcern } from '../../shared/contracts/intention-contracts.js';

/**
 * Viewer gate for the runtime-attention open threads (psfn-framework-xz8m1).
 *
 * Active concerns are companion state formed in many conversations. The
 * open-threads block rendered them into every turn, so a public stranger in a
 * fresh room saw threads the memory and session tools correctly withheld.
 * A thread renders only when the viewer's trust ceiling and the current
 * room's disclosure envelope admit its sensitivity (the same
 * getAllowedSensitivities policy memory retrieval uses) and, below primary
 * trust, only when it is companion-wide or belongs to the current contact.
 * Redacted threads never render.
 *
 * In a companion DM only the threads of that exchange render, at every trust.
 */

export interface ConcernViewer {
  /** The conversation the threads would be shown in. */
  channelId: string | undefined;
  trustLevel: TrustLevel;
  channelDisclosure: ChannelDisclosureContext;
  /** Canonical contact of the current conversation, when resolved. */
  canonicalContactKey?: string;
}

function isSensitivityLevel(value: string): value is SensitivityLevel {
  return value === 'public' || value === 'personal' || value === 'intimate' || value === 'confidential';
}

/**
 * Whether a thread belongs to the companion DM with `contactKey`
 * (psfn-framework-2dkv1). A thread names the contact it was formed with, not
 * the conversation, and the concerns tool files and closes a thread under any
 * contact from a human's DM. Only the appraisal of a companion exchange stamps
 * the ICP root.
 */
export function isCompanionExchangeThread(concern: ActiveConcern, contactKey: string | undefined): boolean {
  return contactKey !== undefined
    && concern.contactId === contactKey
    && concern.source === 'appraisal'
    && concern.originIcpRootInitiationId !== undefined
    && concern.resolutionOutcome === undefined;
}

export function filterConcernsForViewer(
  concerns: readonly ActiveConcern[],
  viewer: ConcernViewer,
): ActiveConcern[] {
  const allowed = new Set<string>(getAllowedSensitivities(viewer.trustLevel, viewer.channelDisclosure));
  const admits = (sensitivity: string | undefined): boolean => (
    sensitivity === undefined || (isSensitivityLevel(sensitivity) && allowed.has(sensitivity))
  );
  return concerns.filter((concern) => {
    if (!isSensitivityLevel(concern.sensitivity) || !allowed.has(concern.sensitivity)) return false;
    if (!concern.evidenceRefs.every(ref => ref.redacted !== true && admits(ref.sensitivity))) return false;
    if (isCompanionDmChannel(viewer.channelId)) {
      return isCompanionExchangeThread(concern, viewer.canonicalContactKey);
    }
    if (concern.contactId === undefined || viewer.trustLevel === 'primary') return true;
    return concern.contactId === viewer.canonicalContactKey;
  });
}

/**
 * The concern viewer of the current tool call, from the admitted request
 * context. Missing trust is regular and missing room privacy is public, so a
 * call without viewer context sees only public, companion-wide concerns.
 */
export function resolveConcernViewerFromRequest(): ConcernViewer {
  const context = getRequestContext();
  const trustLevel = context?.viewerTrustLevel ?? 'regular';
  const channelPrivacy = normalizeChannelPrivacy(context?.viewerChannelPrivacy) ?? 'public';
  const contactId = typeof context?.viewerMemorySubjectContactId === 'string'
    ? context.viewerMemorySubjectContactId
    : undefined;
  return {
    channelId: resolveAudienceChannelId(context),
    trustLevel,
    channelDisclosure: { channelPrivacy, broadcast: false },
    ...(contactId ? { canonicalContactKey: contactId } : {}),
  };
}
