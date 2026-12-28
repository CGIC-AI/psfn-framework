import type { CanonicalModelRegistry, ModelRegistryEntry } from './runtime.js';

/** Ephemeral media for one tool-free completion. Never a history message or a remote URL. */
export interface CompanionVideo {
  mimeType: 'video/mp4' | 'video/quicktime' | 'video/webm';
  data: string;
}

/** Both sides select the same explicitly enabled card. Ordinary vision support is insufficient. */
export function companionVideoModel(registry?: CanonicalModelRegistry): ModelRegistryEntry | undefined {
  return registry?.models
    .filter(card => card.enabled !== false && card.capabilities?.supportsVideo && card.capabilities.supportsVision
      && card.identity.provider === 'openrouter' && card.apiKind === 'openai-completions')
    .sort((a, b) => a.rank - b.rank || a.id.localeCompare(b.id))[0];
}
