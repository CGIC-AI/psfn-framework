// Typed ports GatewayServer hands to its lifecycle modules. The facade owns the
// connection registry state and passes the same Map/Set instances (never
// copies) plus narrow callbacks; modules pick only the members they need and
// never import GatewayServer itself.
import type { JSONRPCServerAndClient } from 'json-rpc-2.0';
import type { SharedCompanionWorkspaceReader } from '../../../persistence/workspaces/shared-workspace-reader.js';
import type { WyomingShardRoutingConfig } from '../../../system/config/runtime-config-contracts.js';
import type { CompanionId } from '../../../shared/routing/companion-id.js';
import type {
  AuthenticatedGatewayAccountRoute,
  GatewayChannelSurface,
  GatewayMultiCompanionConfig,
} from '../multi-companion.js';
import type { GatewayOperatorAlertDispatcher } from '../operator-alert-dispatcher.js';
import type { GatewayRpcConnection } from '../transport.js';
import type { GatewayPolicyDecision, RuntimeHealthResult } from '../protocol.js';
import type { GatewayNtfyNotifier } from '../ntfy-notifier.js';
import type { GatewayFleetPostureCache } from '../fleet-posture-cache.js';
import type { GatewayIcpAutonomyBroker } from '../icp-autonomy-broker.js';
import type { CanaryEgressGuard } from '../canary-egress-guard.js';
import type { GatewayRuntimeHealthTracker } from '../runtime-health.js';
import type { ApprovalBoundaryService } from '../approval-boundary.js';
import type { GatewayInlineImageRetention } from '../inline-image-retention.js';
import type { GatewayLLMRequestCancellation } from '../llm-request-cancellation.js';
import type { GatewayMcpRequestCancellation } from '../methods/mcp.js';
import type { FilesystemSearchCancellation } from '../../integrations/filesystem/search-cancellation.js';
import type { GatewayMcpInvocationAuthority } from '../mcp/invocation-authority.js';
import type { GatewayShardWorkloadRegistrar } from '../shard-workload-registrar.js';
import type { SessionHmacKeyring } from '../../../persistence/journals/journal-utils.js';
import type { CapabilityTier } from '../../../system/config/runtime-config-contracts.js';
import type { ShardApprovalGrantAuthority } from '../../../system/capabilities/shard-approval-grants.js';
import type { GatewayServerOptions } from './options.js';
import type { GatewayConnectionRole, GatewayConnectionStatus } from './connection-status.js';

export interface GatewayServerPorts {
  readonly connections: Set<GatewayRpcConnection>;
  readonly rpcClients: Map<GatewayRpcConnection, JSONRPCServerAndClient>;
  readonly connectionStatuses: Map<GatewayRpcConnection, GatewayConnectionStatus>;
  readonly companionConnections: Map<CompanionId, GatewayRpcConnection>;
  readonly companionLastSeen: Map<CompanionId, number>;
  readonly options: GatewayServerOptions;
  readonly multiCompanion: GatewayMultiCompanionConfig;
  readonly fleetCompanionIds: ReadonlySet<CompanionId>;
  readonly companionPostures: GatewayFleetPostureCache<GatewayRpcConnection>;
  readonly fatigueFencedCompanionIds: Set<string>;
  readonly removeConnection: (conn: GatewayRpcConnection) => void;
  readonly companionDisplayLabel: (companionId: string) => string;
  readonly ntfyNotifier: GatewayNtfyNotifier;
  readonly operatorAlertDispatcher: GatewayOperatorAlertDispatcher;
  readonly canaryEgressGuard: CanaryEgressGuard | undefined;
  readonly runtimeHealthTracker: GatewayRuntimeHealthTracker;
  readonly inlineImageRetentionByConnection: Map<GatewayRpcConnection, GatewayInlineImageRetention>;
  readonly llmRequestCancellationByConnection: Map<GatewayRpcConnection, GatewayLLMRequestCancellation>;
  readonly mcpRequestCancellationByConnection: Map<GatewayRpcConnection, GatewayMcpRequestCancellation>;
  readonly filesystemSearchCancellationByConnection: Map<GatewayRpcConnection, FilesystemSearchCancellation>;
  readonly mcpInvocationAuthorityByConnection: Map<GatewayRpcConnection, GatewayMcpInvocationAuthority>;
  readonly sessionHmacKeyring: SessionHmacKeyring;
  readonly capabilityTierProvider: (companionId?: string) => CapabilityTier;
  readonly approvalBoundary: ApprovalBoundaryService;
  readonly shardApprovalGrants: ShardApprovalGrantAuthority | undefined;
  readonly shardWorkloadRegistrar: GatewayShardWorkloadRegistrar | undefined;
  readonly getRuntimeHealth: (companionId?: string) => RuntimeHealthResult;
  readonly identifyConnection: (
    conn: GatewayRpcConnection,
    params: unknown,
  ) => Promise<{ success: true; role: GatewayConnectionRole; companionId?: CompanionId }>;
  readonly markConnectionReady: (conn: GatewayRpcConnection, params: unknown) => { success: true };
  readonly recordConnectionPosture: (
    conn: GatewayRpcConnection,
    params: unknown,
  ) => Promise<{ success: true }>;
  readonly icpAutonomyBroker: GatewayIcpAutonomyBroker | null;
  readonly wyomingShardRouting: WyomingShardRoutingConfig;
  readonly nextStreamRequestCounter: () => number;
  readonly inspectAgentReply: <T>(method: string, result: T) => Promise<T>;
  readonly requestCompanionAgent: <T = unknown>(
    companionId: string,
    method: string,
    params: unknown,
    timeoutMs?: number,
  ) => Promise<T>;
  readonly requireReadyCompanionRoute: (surface: string, companionId: CompanionId) => {
    conn: GatewayRpcConnection;
    client: JSONRPCServerAndClient;
    companionId: CompanionId;
  };
  readonly resolveConnectionWorkspacePath: (conn: GatewayRpcConnection) => string;
  readonly sharedWorkspaceReader: SharedCompanionWorkspaceReader | null;
  readonly discordAccountRoutingActive: () => boolean;
  readonly onAgentReady: (companionId: CompanionId | undefined) => void;
  readonly refreshConnectionHealth: (now?: number) => void;
  readonly alarmCompanionViolation: (
    event: string,
    message: string,
    details: Record<string, unknown>,
  ) => void;
  readonly recordCompanionViolation: (event: string, details: Record<string, unknown>) => void;
  readonly resolveReadyCompanionConnection: (companionId: CompanionId) => GatewayRpcConnection | null;
  readonly resolveListeningSoleAgentConnection: () => GatewayRpcConnection | null;
  readonly resolveRoutedCompanionId: (
    surface: GatewayChannelSurface,
    route?: AuthenticatedGatewayAccountRoute,
  ) => CompanionId;
  readonly notifyAll: (method: string, params: unknown) => number;
  readonly notifyOne: (conn: GatewayRpcConnection, method: string, params: unknown) => boolean;
  readonly audit: (
    method: string,
    decision: GatewayPolicyDecision,
    params?: Record<string, unknown>,
  ) => Promise<number>;
  readonly auditComplete: (id: number, startTime: number, error?: string) => Promise<void>;
}
