import type { ToolRegistrar } from '../../../core/agent/tool-registrar.js';
import type { SessionPrivacyLookup } from '../../../core/session/session-viewer-access.js';
import type { JournalOperations } from './ops.js';
import { createJournalTool } from './tools.js';

export interface JournalRuntimeTarget {
  registerTool: ToolRegistrar;
}

export function registerJournalTools(
  target: JournalRuntimeTarget,
  journalOps: JournalOperations,
  sessions: SessionPrivacyLookup,
): void {
  target.registerTool(createJournalTool(journalOps, sessions), 'core');
}
