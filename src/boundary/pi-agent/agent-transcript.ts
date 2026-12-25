// ── Agent Transcript ──
// Part of the pi-agent version-coupling boundary (see ./index.ts).
//
// pi keeps the system prompt as the transcript's leading system message:
// `agent.state.systemPrompt` is a read-only view of it, and assigning
// `agent.state.messages` alone drops the prompt. The runtime therefore
// replaces both through this one function.

import { createInitialSystemMessage } from '@earendil-works/pi-ai';
import type { Agent, AgentMessage } from '@earendil-works/pi-agent-core';

/** Replace the transcript. Without `systemPrompt`, the agent keeps the prompt it has. */
export function replaceAgentTranscript(
  agent: Agent,
  messages: readonly AgentMessage[],
  systemPrompt: string = agent.state.systemPrompt,
): void {
  const systemMessage = createInitialSystemMessage(systemPrompt, undefined);
  agent.state.messages = systemMessage ? [systemMessage, ...messages] : [...messages];
}
