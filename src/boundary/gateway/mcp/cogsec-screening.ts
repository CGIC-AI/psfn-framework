import type {
  IntakeScreeningResult,
  IntakeScreeningService,
} from '../../../core/cogsec/intake/screening.js';
import type { McpCogSecScreeningPort } from './broker.js';

/** A layer that could not finish leaves no result, whatever the layers before it said. */
function readFinding(finished: IntakeScreeningResult | null): 'passed' | 'flagged' | null {
  if (!finished) return null;
  const { l2, l3 } = finished.observability.semanticTrace;
  if (l2.status === 'failed_closed' || l3.status === 'failed_closed') return null;
  return finished.action === 'pass' ? 'passed' : 'flagged';
}

export function createMcpCogSecScreeningPort(
  screeningFor: (companionId: string) => IntakeScreeningService | null,
): McpCogSecScreeningPort {
  function resolve(companionId: string): IntakeScreeningService {
    const screening = screeningFor(companionId);
    if (!screening) {
      throw new Error(`MCP CogSec screening is unavailable for companion '${companionId}'`);
    }
    return screening;
  }

  return {
    async screenStaticMetadata(input) {
      const screening = resolve(input.companionId);
      const result = await screening.screen(input.text, {
        sourceClass: 'mcp_tool_description',
        origin: { ref: `mcp:${input.serverId}:metadata:${input.sha256}` },
        scope: 'strict',
      });
      return {
        effectiveText: result.effectiveText,
        withheld: result.withheld,
        ...(result.observation ? { observation: result.observation.then(readFinding) } : {}),
      };
    },
    async screenDynamicOutput(input) {
      const screening = resolve(input.companionId);
      const result = await screening.screen(input.text, {
        sourceClass: 'tool_output',
        origin: { ref: `mcp:${input.serverId}:tool:${input.toolName}` },
        scope: 'strict',
      });
      return {
        effectiveText: result.effectiveText,
        withheld: result.withheld,
      };
    },
  };
}
