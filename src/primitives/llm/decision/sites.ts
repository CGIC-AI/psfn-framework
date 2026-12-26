// Code-owned privacy class of every decision site (epic 4lf3r), and what it
// means for who answers a call.
//
// The class is deliberately NOT an owner-file setting: whether a site's state
// may go to the remote backend is a property of the data the site handles, not
// an operator preference. Neither a call of a `companion_private` site nor a
// call of any other site marked companion-private goes there, even when settings
// select `jev` or `shadow`. It is answered locally, or by nobody where the owner
// chose `jev` and the caller goes on without an answer. "Locally" means with the
// companion's own background model. Where that model is hosted, the state does
// leave the process, but only to the provider that already does the companion's
// background work.
//
// One exception is the owner's to make: `privateMemorySearch: configured` lets
// Jev answer the two steps of a search the companion makes for herself.
//
// Cogsec blind review, introspection and values audits are not decision sites
// at all and never reach decide().
// Deliberately NOT decision sites (epic 4lf3r .8): the free-time chooser (the
// companion's private personal projects), ICP initiation consent (carries the
// companion's private reason) and the automata reviewer (its envelope writes a
// reason and replacement text).

import type { TelemetryVisibility } from '../../../shared/contracts/runtime.js';
import {
  resolveDecisionSiteMode,
  type DecisionBackendMode,
  type DecisionBackendSettings,
  type DecisionSiteId,
} from '../../../system/config/decision-backend-config.js';
import type { DecisionSitePrivacy } from './types.js';

const SITE_PRIVACY: Readonly<Record<DecisionSiteId, DecisionSitePrivacy>> = {
  // Group-room appraisal: quoted room lines only, no private history.
  'participation.appraise': 'shareable',
  // Private companion-dm (ICP) appraisal carries the conversation's own recent
  // turns (psfn-framework-p6s1f); private DM content never goes to Jev.
  'participation.appraise_dm': 'companion_private',
  'room.ambiguity': 'shareable',
  'memory.rerank': 'shareable',
  'memory.query_intent': 'shareable',
  'memory.episodic_themes': 'shareable',
  'intake.l2': 'shareable',
  'memory.extraction_pregate': 'shareable',
  // The post-turn appraisal payload is the companion's own inner state.
  'intention.post_turn_pregate': 'companion_private',
};

export function decisionSitePrivacy(siteId: DecisionSiteId): DecisionSitePrivacy {
  return SITE_PRIVACY[siteId];
}

/** The two steps of a memory search (`retrieval/decision-routing.ts`). */
const MEMORY_SEARCH_SITES: ReadonlySet<DecisionSiteId> = new Set(['memory.query_intent', 'memory.rerank']);

/**
 * The backend that answers one call: the mode of its site, or `local` where
 * privacy forbids Jev. The agent and the gateway each ask this of their own
 * settings. A private call is never shadowed: a comparison is no reason to show
 * private content to a second model.
 */
export function resolveDecisionCallMode(
  settings: DecisionBackendSettings | undefined,
  siteId: DecisionSiteId,
  visibility: TelemetryVisibility | undefined,
): DecisionBackendMode {
  if (decisionSitePrivacy(siteId) === 'companion_private') return 'local';
  const mode = resolveDecisionSiteMode(settings, siteId);
  if (visibility !== 'companion_private') return mode;
  const released = settings?.privateMemorySearch === 'configured' && MEMORY_SEARCH_SITES.has(siteId);
  return released && mode === 'jev' ? 'jev' : 'local';
}
