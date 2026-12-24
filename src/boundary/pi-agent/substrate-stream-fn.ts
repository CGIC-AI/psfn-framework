// ── Substrate Stream Contract ──
// pi's `StreamFn` takes a normalized transcript, with the prompt and the tools
// folded into system messages. The gateway contract keeps the three apart: the
// prompt-cache boundaries are offsets into the prompt, and the tool set changes
// per model call. The scheduled loop is the only caller of an agent's stream
// function (./agent-loop-patch.ts replaces pi's own loop), so this repo-owned
// type is what it calls and what the stream adapter implements.

import type {
  AssistantMessageEvent,
  Message,
  Model,
  SimpleStreamOptions,
} from '@earendil-works/pi-ai';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import type { LLMSystemPromptCacheBoundaries } from '../../shared/contracts/runtime.js';

export interface SubstrateStreamContext {
  systemPrompt: string;
  messages: Message[];
  tools?: AgentTool<any>[];
  /** PromptPlan cachePlan boundaries for systemPrompt (E2.4); forwarded to the stream transport. */
  promptCacheBoundaries?: LLMSystemPromptCacheBoundaries;
}

/** The scheduled loop reads the final message from `result` when a stream has one, else from its last event. */
type SubstrateEventStream = AsyncIterable<AssistantMessageEvent> & { result?: unknown };

export type SubstrateStreamFn = (
  model: Model<any>,
  context: SubstrateStreamContext,
  options?: SimpleStreamOptions,
) => SubstrateEventStream | Promise<SubstrateEventStream>;
