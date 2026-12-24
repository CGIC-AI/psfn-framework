import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  maybeCreateIntakeScreeningService,
  type IntakeScreeningService,
} from '../core/cogsec/intake/screening.js';
import { validateIntakePolicy } from '../system/config/intake-policy-config.js';

/** The Garden's tests use this too, from a directory of their own. */
const repositoryFile = (path: string): string => fileURLToPath(new URL(`../../${path}`, import.meta.url));

let shadowScreening: IntakeScreeningService | undefined;

/** Canonical, real L1-only intake service for gateway fixtures. */
export function testShadowIntakeScreening(): IntakeScreeningService {
  if (shadowScreening) return shadowScreening;

  const seed = JSON.parse(
    readFileSync(repositoryFile('config/intake-policy.seed.json'), 'utf8'),
  ) as Record<string, unknown>;
  const screening = maybeCreateIntakeScreeningService({
    policy: validateIntakePolicy({ ...seed, mode: 'shadow' }, 'test-shadow-intake-policy'),
    actor: 'test:gateway-intake-screening',
    l1Config: {
      rulesPath: repositoryFile('config/intake-l1-rules.json'),
    },
  });
  if (!screening) throw new Error('Shadow intake screening must be available in tests');
  shadowScreening = screening;
  return screening;
}
