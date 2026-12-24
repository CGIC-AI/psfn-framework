import { useEffect, useState } from 'react';
import { AvatarSource, type AvatarManifest } from '../lib/embodiment/avatar-source.js';
import { openWithFleetSession } from '../lib/fleet-session.js';

/** The body a companion brings along herself, kept by the gateway for the signed-in person. */
export interface OwnAvatar {
  readonly source: AvatarSource;
  readonly manifest: AvatarManifest;
}

/** `unknown` until the gateway has answered. */
type Finding = { readonly state: 'unknown' | 'none' | 'failed'; readonly avatar: null }
  | { readonly state: 'ready'; readonly avatar: OwnAvatar };

const UNKNOWN: Finding = { state: 'unknown', avatar: null };

// psfn-framework-h4fp.19: the gateway decides where avatars live; this line is the only one that knows.
const companionBase = (companionId: string): string => `/companion-ui/companions/${companionId}`;

/** Asks once per companion, when `connected`, whether she has a body of her own. Pass null while signed out. */
export function useCompanionAvatar(companionId: string | null, connected: boolean): Finding & { retry: () => void } {
  const [found, setFound] = useState<{ companionId: string; finding: Finding } | null>(null);
  const finding = found?.companionId === companionId ? found.finding : UNKNOWN;
  const asking = connected && finding.state === 'unknown';

  useEffect(() => {
    if (!companionId || !asking) return;
    const life = new AbortController();
    const source = new AvatarSource(companionBase(companionId), openWithFleetSession);
    const settle = (next: Finding): void => { if (!life.signal.aborted) setFound({ companionId, finding: next }); };
    source.manifest(life.signal).then(
      manifest => { settle(manifest ? { state: 'ready', avatar: { source, manifest } } : { state: 'none', avatar: null }); },
      () => { settle({ state: 'failed', avatar: null }); },
    );
    return () => { life.abort(); };
  }, [companionId, asking]);

  // Nothing of her stays behind after signing out or choosing another companion.
  useEffect(() => () => { setFound(null); }, [companionId]);

  return { ...finding, retry: () => { setFound(null); } };
}
