// ── Channel-agnostic message types ──

// 'companion' is the same-cluster inter-companion lane (sprint 10, W6): peer
// messages routed by the gateway enter the receiving agent as ordinary inbound
// channel turns so fatigue/trust apply with zero new mechanism.
// 'companion-ui' is the first-class named channel for the companion-ui PWA
// (bead 8ora): turns of a signed-in browser over the companion-ui WebSocket. The
// turns of an enrolled Hub device, over /v1/chat/completions, share its name.
// The gateway authenticates them by their browser-session or hub-device
// attachment (never a client-supplied channel-type header), and that attachment
// binds a Discord-SSO'd human to their canonical contact.
// 'multica' and 'buzz' are retired channel types (psfn-framework-lef2o): no
// live adapter exists, but persisted session/turn/intention rows and pinned
// migration CHECK constraints still carry them, so they stay readable here.
// 'external' is the generic external channel adapter (psfn-framework-pus8m):
// an out-of-process bridge (SMS, WhatsApp, ...) connected over the versioned
// MCP channel protocol served by the gateway API.
export const CHANNEL_TYPES = ['discord', 'terminal', 'api', 'telegram', 'multica', 'buzz', 'psfn-amica', 'companion', 'companion-ui', 'external'] as const;
export type ChannelType = typeof CHANNEL_TYPES[number];

interface ChannelPolicy {
  scheduledContinuity: boolean;
  liveWakeup: boolean;
  /**
   * The connector carries multi-party group rooms as well as direct
   * conversations (psfn-framework-nfmdd). Group-room participation and group
   * memory detection read this declaration instead of an operator list.
   */
  groupCapable: boolean;
}

/** Central policy authority for channel behavior consumed outside adapters. */
const CHANNEL_BEHAVIOR: Readonly<Record<ChannelType, ChannelPolicy>> = Object.freeze({
  discord: { scheduledContinuity: true, liveWakeup: true, groupCapable: true },
  terminal: { scheduledContinuity: true, liveWakeup: false, groupCapable: false },
  api: { scheduledContinuity: true, liveWakeup: true, groupCapable: false },
  telegram: { scheduledContinuity: true, liveWakeup: true, groupCapable: true },
  multica: { scheduledContinuity: false, liveWakeup: false, groupCapable: false },
  buzz: { scheduledContinuity: false, liveWakeup: false, groupCapable: false },
  'psfn-amica': { scheduledContinuity: true, liveWakeup: true, groupCapable: false },
  companion: { scheduledContinuity: false, liveWakeup: false, groupCapable: false },
  'companion-ui': { scheduledContinuity: false, liveWakeup: true, groupCapable: false },
  // psfn-framework-mgsaf decision: an external bridge receives agent-initiated
  // text only as an appraised, egress-leased room reply (channel.sendRoomReply
  // onto the adapter queue the bridge drains with channel_pull_outbound).
  // Wake notes go through the approved-primary-channel Discord sender, and a
  // long-horizon follow-up becomes a scheduled prompt whose turn runs on the
  // conversation with no sender that can reach a bridge, so its reply would
  // be recorded but never delivered. Neither lane may target a bridge
  // conversation until it has channel-routed, per-contact-authorized
  // delivery (psfn-framework-bjlvo).
  external: { scheduledContinuity: false, liveWakeup: false, groupCapable: true },
});

export function supportsScheduledContinuity(channelType: ChannelType): boolean {
  return CHANNEL_BEHAVIOR[channelType].scheduledContinuity;
}

/** True when the connector declares multi-party group rooms (nfmdd). */
export function isGroupCapableChannelType(channelType: ChannelType): boolean {
  return CHANNEL_BEHAVIOR[channelType].groupCapable;
}

export function supportsLiveWakeup(channelType: string | undefined): boolean {
  if (channelType === undefined) return true;
  if (channelType === 'subagent') return false;
  if (!(CHANNEL_TYPES as readonly string[]).includes(channelType)) return channelType === 'wyoming';
  return CHANNEL_BEHAVIOR[channelType as ChannelType].liveWakeup;
}
