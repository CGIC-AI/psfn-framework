import { useEffect, useRef, useState } from 'react';
import type { FleetSessionStatus } from '../lib/fleet-session.js';
import { mergeFleetApprovalHistory } from '../lib/fleet-approval-routing.js';
import {
  FleetRosterClient,
  type FleetApprovalEntry,
  type FleetRosterCompanion,
} from '../lib/fleet-roster.js';

type SignedInStatus = Extract<FleetSessionStatus, { state: 'signed_in' }>;

/** The gateway has answered: this person may talk to nobody. */
export class NoCompanionError extends Error {
  constructor() {
    super('Cluster session has no authorized companions');
    this.name = 'NoCompanionError';
  }
}

export function useFleetRouting(input: {
  accessState: string;
  connect: (path: string, expectedAuthorityEpoch?: number) => Promise<boolean>;
  reconnect: () => Promise<void>;
  /** True when it replaced the session the open socket was admitted with. */
  renewSession: () => Promise<boolean>;
  reportError: (message: string) => void;
  verifyAccount: () => Promise<boolean>;
}) {
  const clientRef = useRef<FleetRosterClient | null>(null);
  clientRef.current ??= new FleetRosterClient();
  const connectRef = useRef(input.connect);
  connectRef.current = input.connect;
  const reconnectRef = useRef(input.reconnect);
  reconnectRef.current = input.reconnect;
  const renewSessionRef = useRef(input.renewSession);
  renewSessionRef.current = input.renewSession;
  const reportErrorRef = useRef(input.reportError);
  reportErrorRef.current = input.reportError;
  const verifyAccountRef = useRef(input.verifyAccount);
  verifyAccountRef.current = input.verifyAccount;
  const accessStateRef = useRef(input.accessState);
  accessStateRef.current = input.accessState;
  const routingEpochRef = useRef(0);
  const selectionEpochRef = useRef(0);
  const pollingEpochRef = useRef<number | null>(null);
  const activeCompanionIdRef = useRef<string | null>(null);
  /** The last one whose connection stood. */
  const reachedRef = useRef<FleetRosterCompanion | null>(null);
  const [roster, setRoster] = useState<readonly FleetRosterCompanion[]>([]);
  const [activeCompanionId, setActiveCompanionId] = useState<string | null>(null);
  const [approvals, setApprovals] = useState<readonly FleetApprovalEntry[]>([]);
  const [approvalHistory, setApprovalHistory] = useState<readonly FleetApprovalEntry[]>([]);

  useEffect(() => {
    if (input.accessState !== 'signed_in') return undefined;
    const interval = window.setInterval(() => {
      void refreshApprovals();
    }, 5_000);
    return () => window.clearInterval(interval);
  }, [input.accessState]);

  async function load(
    status: SignedInStatus,
    authorityEpoch: number,
    isCurrent: () => boolean,
    connectWhenAllowed: boolean,
  ): Promise<void> {
    const routingEpoch = routingEpochRef.current;
    const current = () => routingEpoch === routingEpochRef.current && isCurrent();
    const client = clientRef.current;
    if (!client) throw new Error('Cluster roster client is unavailable');
    try {
      await renewSessionRef.current();
    } catch (error) {
      // Status already proved that the browser has a signed-in session. A
      // transient renewal failure must not discard that authority or strand
      // the cockpit offline; the active approvals cadence retries renewal.
      if (current()) reportErrorRef.current(error instanceof Error
        ? error.message
        : 'Cluster session renewal failed');
    }
    if (!current()) return;
    const { roster: nextRoster, approvals: nextApprovals } = await client.readRoutingSnapshot();
    if (!current() || !await verifyAccountRef.current() || !current()) return;
    const selected = nextRoster.companions.find(
      companion => companion.companionId === activeCompanionIdRef.current,
    ) ?? nextRoster.companions.find(
      companion => companion.websocketPath === status.websocketPath,
    ) ?? nextRoster.companions[0];
    if (!selected) throw new NoCompanionError();
    // From here on this load decides who is shown, and no longer a choice that is still connecting.
    selectionEpochRef.current += 1;
    setRoster(nextRoster.companions);
    show(selected.companionId);
    rememberApprovals(nextApprovals.approvals);
    if (connectWhenAllowed && await connectRef.current(selected.websocketPath, authorityEpoch) && current()) {
      reachedRef.current = selected;
    }
  }

  async function refreshApprovals(): Promise<void> {
    const client = clientRef.current;
    const epoch = routingEpochRef.current;
    const current = () => epoch === routingEpochRef.current && accessStateRef.current === 'signed_in';
    if (!client || !current() || pollingEpochRef.current === epoch) return;
    pollingEpochRef.current = epoch;
    try {
      const renewed = await renewSessionRef.current();
      if (!current() || !await verifyAccountRef.current() || !current()) return;
      if (renewed) await reconnectRef.current();
      const next = await client.readApprovals();
      if (current() && await verifyAccountRef.current() && current()) rememberApprovals(next.approvals);
    } catch (error) {
      if (current()) reportErrorRef.current(error instanceof Error ? error.message : 'Cluster approvals refresh failed');
    } finally {
      if (pollingEpochRef.current === epoch) pollingEpochRef.current = null;
    }
  }

  function rememberApprovals(next: readonly FleetApprovalEntry[]): void {
    setApprovals(next);
    setApprovalHistory(current => mergeFleetApprovalHistory(current, next));
  }

  function show(companionId: string | null): void {
    activeCompanionIdRef.current = companionId;
    setActiveCompanionId(companionId);
  }

  async function select(companionId: string): Promise<boolean> {
    if (accessStateRef.current !== 'signed_in') return false;
    const selectionEpoch = ++selectionEpochRef.current;
    const current = () => selectionEpoch === selectionEpochRef.current && accessStateRef.current === 'signed_in';
    const companion = roster.find(entry => entry.companionId === companionId);
    if (!companion) {
      reportErrorRef.current('Selected companion is no longer authorized');
      return false;
    }
    const former = reachedRef.current ?? roster.find(entry => entry.companionId === activeCompanionIdRef.current);
    try {
      if (!await verifyAccountRef.current() || !current()) return false;
      // Connecting drops the former conversation at once. Name, body and words change together.
      show(companion.companionId);
      if (await connectRef.current(companion.websocketPath).catch(() => false)) {
        if (!current()) return false;
        reachedRef.current = companion;
        return true;
      }
      if (!current() || !former) return false;
      show(former.companionId);
      await connectRef.current(former.websocketPath);
      // Said last: a connection that stands takes back what was wrong before it.
      if (current()) reportErrorRef.current(`${companion.displayName} could not be reached`);
    } catch (error) {
      if (current()) reportErrorRef.current(error instanceof Error ? error.message : 'Companion switch failed');
    }
    return false;
  }

  function clear(): void {
    routingEpochRef.current += 1;
    selectionEpochRef.current += 1;
    pollingEpochRef.current = null;
    reachedRef.current = null;
    setRoster([]);
    setApprovals([]);
    setApprovalHistory([]);
    show(null);
  }

  return {
    activeCompanionId,
    activeCompanionIdRef,
    approvalHistory,
    approvals,
    clear,
    load,
    roster,
    select,
  };
}
