import type { SubstrateAgent } from '../../core/agent/substrate-agent.js';
import type { SessionPrivacyLookup } from '../../core/session/session-viewer-access.js';
import { JournalOps } from '../../boundary/integrations/journal/ops.js';
import { registerJournalTools } from '../../boundary/integrations/journal/runtime-wiring.js';
import { JournalAutoPublisher } from '../../boundary/integrations/journal/auto-publish.js';
import { resolvePersonalJournalDir } from '../../persistence/layout.js';
import { createComponentLogger } from '../../shared/logger.js';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';

const log = createComponentLogger('JournalRuntime');

export function registerMarkdownJournalTools(
  agentLoop: SubstrateAgent,
  workspaceRoot: string,
  sessions: SessionPrivacyLookup,
): JournalOps {
  const journalRoot = resolvePersonalJournalDir(workspaceRoot);
  const journalOps = new JournalOps(journalRoot);
  registerJournalTools(agentLoop, journalOps, sessions);
  log.info('Markdown journal tool enabled', { journalRoot });
  return journalOps;
}

export function createOptionalJournalAutoPublisher(
  workspaceRoot: string,
  _config?: SubstrateConfig,
): JournalAutoPublisher {
  // Local workspace markdown journal publishing writes strictly to
  // <workspace>/journal/reflections/ via JournalOps (no Obsidian CLI), so it is
  // always enabled; no setting gates it (psfn-framework-au0oz).
  const journalRoot = resolvePersonalJournalDir(workspaceRoot);
  const publisher = new JournalAutoPublisher(new JournalOps(journalRoot));
  log.info('Local markdown journal auto-publish enabled for reflections', { journalRoot });
  return publisher;
}
