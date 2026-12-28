import { useEffect, useState } from 'react';
import { AvatarSource, type AvatarManifest } from '../lib/embodiment/avatar-source.js';
import { openWithFleetSession } from '../lib/fleet-session.js';
import { retainAvatarOwner } from '../lib/embodiment/avatar-cache.js';

/** The body a companion brings along herself, kept by the gateway for the signed-in person. */
export interface OwnAvatar {
  readonly source: AvatarSource;
  readonly manifest: AvatarManifest;
}

/** `unknown` until the gateway has answered. */
type Finding = { readonly state: 'unknown' | 'none' | 'failed'; readonly avatar: null }
  | { readonly state: 'ready'; readonly avatar: OwnAvatar };

const UNKNOWN: Finding = { state: 'unknown', avatar: null };

/** Asks once per companion, when `connected`, whether she has a body of her own. Pass null while signed out. */
export function useCompanionAvatar(companionId: string | null, connected: boolean, owner?: string | null): Finding & { retry: () => void } {
  const [found, setFound] = useState<{ companionId: string; owner?: string | null; finding: Finding } | null>(null);
  const finding = found?.companionId === companionId && found.owner === owner ? found.finding : UNKNOWN;
  const asking = connected && finding.state === 'unknown';

  useEffect(() => {
    if (owner !== undefined) void retainAvatarOwner(owner).catch(() => undefined);
  }, [owner]);

  useEffect(() => {
    if (!companionId || !asking) return;
    const life = new AbortController();
    const source = new AvatarSource(companionId, openWithFleetSession, owner ?? undefined);
    const settle = (next: Finding): void => { if (!life.signal.aborted) setFound({ companionId, owner, finding: next }); };
    source.manifest(life.signal).then(
      manifest => { settle(manifest ? { state: 'ready', avatar: { source, manifest } } : { state: 'none', avatar: null }); },
      () => { settle({ state: 'failed', avatar: null }); },
    );
    return () => { life.abort(); };
  }, [companionId, owner, asking]);

  // Nothing of her stays behind after signing out or choosing another companion.
  useEffect(() => () => { setFound(null); }, [companionId, owner]);

  return { ...finding, retry: () => { setFound(null); } };
}
