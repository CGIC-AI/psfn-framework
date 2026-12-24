import {
  MODEL_THINKING_EFFORT_VALUES,
  type ModelThinkingLevelMap,
} from '../../shared/contracts/runtime.js';
import { isRecord } from '../../shared/utils/types.js';

const OPTIONAL_LEVEL_KEYS = ['off'] as const;

/**
 * Validate models.json `capabilities.thinkingLevelMap` (psfn-framework-rb7v1).
 *
 * Every effort level must be listed, so no level reaches the provider under
 * its framework name by omission; a provider that rejects a name it does not
 * know (z.ai glm-5.3 takes only low / high / max) is then never sent one. A
 * value is the provider's effort string, or null for a level the model does
 * not take. `off` is optional. Unknown keys and an all-null map reject.
 */
export function normalizeModelThinkingLevelMap(value: unknown, fieldPath: string): ModelThinkingLevelMap {
  if (!isRecord(value)) {
    throw new Error(`Invalid model registry at ${fieldPath}: expected object`);
  }
  const allowed = new Set<string>([...MODEL_THINKING_EFFORT_VALUES, ...OPTIONAL_LEVEL_KEYS]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw new Error(
        `Invalid model registry at ${fieldPath}.${key}: unknown level (expected ${[...allowed].join(', ')})`,
      );
    }
  }
  const map: ModelThinkingLevelMap = {};
  for (const level of [...MODEL_THINKING_EFFORT_VALUES, ...OPTIONAL_LEVEL_KEYS]) {
    if (!Object.hasOwn(value, level)) {
      if ((MODEL_THINKING_EFFORT_VALUES as readonly string[]).includes(level)) {
        throw new Error(
          `Invalid model registry at ${fieldPath}.${level}: every effort level must be listed `
          + '(a provider effort name, or null when the model does not take it)',
        );
      }
      continue;
    }
    const mapped = value[level];
    if (mapped === null) {
      map[level] = null;
      continue;
    }
    if (typeof mapped !== 'string' || mapped.trim().length === 0) {
      throw new Error(`Invalid model registry at ${fieldPath}.${level}: expected a non-empty string or null`);
    }
    map[level] = mapped.trim();
  }
  if (!MODEL_THINKING_EFFORT_VALUES.some(level => typeof map[level] === 'string')) {
    throw new Error(`Invalid model registry at ${fieldPath}: at least one effort level must name a provider value`);
  }
  return map;
}
