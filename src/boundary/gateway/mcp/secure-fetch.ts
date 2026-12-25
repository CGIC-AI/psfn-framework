import { fetch as undiciFetch, type Agent, type Dispatcher } from 'undici';
import { createPinnedAddressAgent } from '../pinned-address-agent.js';
import {
  checkResolvedIP,
  evaluateUrlPolicy,
  type DnsResolver,
} from '../url-policy.js';

export interface McpSecureFetchTarget {
  url: string;
  allowInternalNetwork: boolean;
  /** Optional operator-supplied PEM bundle for a private TLS authority. */
  tlsCa?: string;
}

type McpFetchInit = RequestInit & { dispatcher?: Dispatcher };
export type McpNetworkFetch = (
  input: string | URL | Request,
  init?: McpFetchInit,
) => Promise<Response>;

export interface McpSecureFetchController {
  fetch: typeof fetch;
  close(): Promise<void>;
}

function normalizedUrl(input: string | URL | Request): string {
  const raw = input instanceof Request ? input.url : input.toString();
  const parsed = new URL(raw);
  parsed.hash = '';
  return parsed.toString();
}

interface OwnedDispatcher {
  address: string;
  agent: Agent;
}

interface DispatcherRetirement {
  completion: Promise<void>;
}

interface TargetState {
  target: McpSecureFetchTarget;
  current?: OwnedDispatcher;
  retiring?: DispatcherRetirement;
  retirementFailures: unknown[];
}

type Settlement = 'fulfilled' | 'rejected' | 'timed-out';

async function settleWithin(operation: Promise<unknown>, timeoutMs: number): Promise<Settlement> {
  let timeout: NodeJS.Timeout | undefined;
  const settled = operation.then(
    () => 'fulfilled' as const,
    () => 'rejected' as const,
  );
  const deadline = new Promise<'timed-out'>(resolve => {
    timeout = setTimeout(() => resolve('timed-out'), timeoutMs);
    timeout.unref();
  });
  try {
    return await Promise.race([settled, deadline]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

function dispatcherIsIdle(agent: Agent): boolean {
  return Object.values(agent.stats).every(stats => stats.size === 0);
}

async function waitForDispatcherIdle(agent: Agent, timeoutMs: number): Promise<boolean> {
  if (dispatcherIsIdle(agent)) return true;
  return new Promise(resolve => {
    let settled = false;
    let timeout: NodeJS.Timeout;
    const finish = (idle: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      agent.off('drain', onDrain);
      resolve(idle);
    };
    const onDrain = (): void => {
      if (dispatcherIsIdle(agent)) finish(true);
    };
    agent.on('drain', onDrain);
    timeout = setTimeout(() => finish(false), timeoutMs);
    timeout.unref();
    if (dispatcherIsIdle(agent)) finish(true);
  });
}

async function closeDispatcher(agent: Agent, timeoutMs: number): Promise<unknown[]> {
  // Undici Agent.close() clears its child-dispatcher registry before waiting,
  // which makes a later Agent.destroy() unable to abort an unread response.
  // Drain without accepting new controller work, then destroy the retained
  // children. A deadline switches that final destroy from quiet to aborting.
  const idle = await waitForDispatcherIdle(agent, timeoutMs);
  const forced = await settleWithin(Promise.resolve().then(() => idle
    ? agent.destroy()
    : agent.destroy(new Error('MCP TLS dispatcher shutdown deadline exceeded'))), timeoutMs);
  if (forced !== 'fulfilled') {
    return [new Error('MCP TLS dispatcher forced destroy failed')];
  }
  return [];
}

export function createMcpSecureFetchController(options: {
  targets: McpSecureFetchTarget[];
  connectTimeoutMs: number;
  requestTimeoutMs: number;
  maxResponseBytes: number;
  dnsResolver?: DnsResolver;
  networkFetch?: McpNetworkFetch;
}): McpSecureFetchController {
  const targets = new Map<string, TargetState>();
  for (const target of options.targets) {
    const url = normalizedUrl(target.url);
    if (targets.has(url)) throw new Error(`Duplicate MCP secure-fetch target '${url}'`);
    targets.set(url, {
      target: { ...target, url },
      retirementFailures: [],
    });
  }
  const networkFetch: McpNetworkFetch = options.networkFetch
    ?? (undiciFetch as unknown as McpNetworkFetch);
  const dispatcherCloseTimeoutMs = Math.min(
    options.connectTimeoutMs,
    options.requestTimeoutMs,
  );
  let closed = false;
  let closePromise: Promise<void> | undefined;

  const beginRetirement = (state: TargetState, agent: Agent): void => {
    let retirement: DispatcherRetirement;
    const completion = closeDispatcher(agent, dispatcherCloseTimeoutMs).then(failures => {
      state.retirementFailures.push(...failures);
      if (state.retiring === retirement) state.retiring = undefined;
    });
    retirement = { completion };
    state.retiring = retirement;
  };

  const dispatcherFor = async (state: TargetState, address: string): Promise<Agent> => {
    for (;;) {
      if (closed) throw new Error('MCP secure fetch is closed');
      if (state.retirementFailures.length > 0) {
        throw new Error('MCP TLS dispatcher retirement failed');
      }

      const current = state.current;
      if (current?.address === address) return current.agent;

      // At most one current and one draining dispatcher exist for a target. A
      // third DNS address waits for the draining transport to release ownership.
      if (state.retiring) {
        await state.retiring.completion;
        continue;
      }

      const agent = createPinnedAddressAgent({
        address,
        connectTimeoutMs: options.connectTimeoutMs,
        requestTimeoutMs: options.requestTimeoutMs,
        maxResponseBytes: options.maxResponseBytes,
        maxOrigins: options.targets.length,
        ...(state.target.tlsCa ? { tlsCa: state.target.tlsCa } : {}),
      });
      state.current = { address, agent };
      if (current) beginRetirement(state, current.agent);
      return agent;
    }
  };

  const secureFetch = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    if (closed) throw new Error('MCP secure fetch is closed');
    const url = normalizedUrl(input);
    const state = targets.get(url);
    if (!state) throw new Error(`MCP request URL is not allowlisted: ${url}`);
    const { target } = state;

    const parsed = new URL(url);
    const policy = evaluateUrlPolicy(url, {
      allowHttp: false,
      allowInternalNetwork: target.allowInternalNetwork,
      hostAllowlist: [parsed.host],
      maxRedirectHops: 0,
    });
    if (!policy.allowed) throw new Error(`MCP request URL blocked: ${policy.reason}`);

    const dns = await checkResolvedIP(parsed.hostname, options.dnsResolver, {
      allowPrivateResolvedIp: target.allowInternalNetwork,
    });
    if (!dns.allowed || !dns.address) {
      throw new Error(`MCP request URL blocked: ${dns.reason ?? 'DNS yielded no usable address'}`);
    }

    const dispatcher = await dispatcherFor(state, dns.address);

    return networkFetch(input, {
      ...init,
      redirect: 'error',
      dispatcher,
    });
  };

  return {
    fetch: secureFetch as typeof fetch,
    close() {
      if (closePromise) return closePromise;
      closed = true;
      closePromise = (async () => {
        const completions: Promise<void>[] = [];
        for (const state of targets.values()) {
          if (state.retiring) completions.push(state.retiring.completion);
          if (state.current) {
            const { agent } = state.current;
            state.current = undefined;
            completions.push(closeDispatcher(agent, dispatcherCloseTimeoutMs).then(failures => {
              state.retirementFailures.push(...failures);
            }));
          }
        }
        await Promise.all(completions);
        const failures = [...targets.values()].flatMap(state => state.retirementFailures);
        if (failures.length > 0) {
          throw new AggregateError(failures, 'Failed to close MCP TLS dispatchers');
        }
      })();
      return closePromise;
    },
  };
}
