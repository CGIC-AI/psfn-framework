// The gateway resolves the OpenRouter key through its own credential custody.
import { resolveConfiguredProviderCredential } from '../../primitives/llm/provider-runtime.js';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import {
  createJevDecisionService,
  type JevDecisionService,
  type JevDecisionServiceOptions,
} from '../decisions/jev-decision-service.js';

export { JevDecisionRefusedError } from '../decisions/jev-decision-service.js';
export type { JevDecisionService as GatewayJevDecisionService } from '../decisions/jev-decision-service.js';

export interface GatewayJevDecisionServiceOptions extends Omit<JevDecisionServiceOptions, 'resolveApiKey'> {
  config: JevDecisionServiceOptions['config'] & Pick<SubstrateConfig, 'openRouterApiKeyRef' | 'credentialVault' | 'providerRegistry'>;
}

export function createGatewayJevDecisionService(options: GatewayJevDecisionServiceOptions): JevDecisionService {
  return createJevDecisionService({
    ...options,
    resolveApiKey: () => resolveConfiguredProviderCredential('openrouter', options.config),
  });
}
