import type {
  ModelRegistryCapabilityMetadata,
  ModelThinkingLevelMap,
} from '../../shared/contracts/runtime.js';

export interface DeclaredReasoningCapability {
  supportsReasoning?: boolean;
  thinkingLevelMap?: ModelThinkingLevelMap;
}

/**
 * The reasoning capability a models.json card declares: an explicit
 * `supportsReasoning`, and the provider effort names in `thinkingLevelMap`.
 * A level map states that the model reasons, so it implies
 * `supportsReasoning: true` (the schema rejects it next to false). Every
 * reader of a card (routing, hinted routing, the provider catalogue) takes the
 * capability from here. (psfn-framework-rb7v1)
 */
export function resolveDeclaredReasoningCapability(
  capabilities: ModelRegistryCapabilityMetadata | undefined,
): DeclaredReasoningCapability {
  const thinkingLevelMap = capabilities?.thinkingLevelMap;
  const supportsReasoning = typeof capabilities?.supportsReasoning === 'boolean'
    ? capabilities.supportsReasoning
    : thinkingLevelMap ? true : undefined;
  return {
    ...(supportsReasoning !== undefined ? { supportsReasoning } : {}),
    ...(thinkingLevelMap && supportsReasoning ? { thinkingLevelMap: { ...thinkingLevelMap } } : {}),
  };
}

/**
 * True when reasoning on this card cannot be switched off (`off: null`), so a
 * call that names no effort must send no reasoning control at all and keep the
 * provider's default.
 */
export function reasoningCannotBeDisabled(thinkingLevelMap: ModelThinkingLevelMap | undefined): boolean {
  return thinkingLevelMap?.off === null;
}
