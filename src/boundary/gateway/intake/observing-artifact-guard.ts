// ── Quarantined files in global shadow: the answer first, the look beside it ──
//
// Global shadow withholds no file, so no file or shell call waits for the
// quarantine stores: a look there takes a synchronous cross-process lock and
// parses a whole store file. Every access is let through at once. Beside it the
// unchanged guard looks the file up, records the access on the entry it finds
// and logs it. Boundary and strict never use this module: there the caller
// waits for the verdict.

import type { ObservationQueue } from '../../../core/cogsec/observation-queue.js';
import {
  createQuarantinedArtifactAccessGuard,
  type QuarantinedArtifactAccessGuard,
  type QuarantinedArtifactPathPort,
} from '../../../core/cogsec/intake/quarantined-artifact-guard.js';
import { createComponentLogger } from '../../../shared/logger.js';
import { toErrorMessage } from '../../../shared/utils/errors.js';

const log = createComponentLogger('QuarantinedArtifactObservation');

/** Nothing is withheld, so no caller can hold an outdated verdict. */
const CONSTANT_REVISION = 'shadow';

/**
 * How long a look counts while the revision of the store stays the same. The
 * revision does not show everything: another process moves it before it writes
 * its entry, and an entry whose time is up does not move it at all.
 */
const LOOK_COUNTS_FOR_MS = 60_000;

/** Accesses waiting for the next look, by the seam they came through. */
type FileAccesses = Map<string, {
  paths: string[];
  physicalIdentities: Array<string | undefined>;
}>;

export function createObservingArtifactGuard(options: {
  /** Every companion-owned quarantine store served by this gateway. */
  stores: readonly QuarantinedArtifactPathPort[];
  observations: ObservationQueue<'file_access'>;
  now?: () => number;
}): QuarantinedArtifactAccessGuard {
  const now = options.now ?? Date.now;

  const looks = options.stores.map((store) => {
    const guard = createQuarantinedArtifactAccessGuard({ store, mode: 'shadow', now });
    let last: { revision: string; atMs: number; anyActive: boolean } | undefined;
    return (accesses: FileAccesses): void => {
      const revision = store.readRevisionToken();
      const atMs = now();
      if (last?.revision !== revision || atMs - last.atMs >= LOOK_COUNTS_FOR_MS) {
        last = { revision, atMs, anyActive: store.listActiveArtifactPaths().length > 0 };
      }
      if (!last.anyActive) return;
      for (const [via, files] of accesses) guard.checkMany(files.paths, { via }, files);
    };
  });

  // One shell call names up to 128 paths; they share one look.
  let gathering: FileAccesses | undefined;
  const observe = (
    paths: readonly string[],
    via: string,
    physicalIdentities?: readonly (string | undefined)[],
  ): void => {
    if (!gathering) {
      const accesses: FileAccesses = new Map();
      const close = (): void => {
        if (gathering === accesses) gathering = undefined;
      };
      gathering = accesses;
      void options.observations.run('file_access', async () => {
        close();
        for (const look of looks) {
          try {
            look(accesses);
          } catch (error) {
            // One store that cannot be read must not hide what the others hold.
            log.error('File access could not be looked up in a quarantine store', {
              error: toErrorMessage(error),
            });
          }
        }
      }).then(close);
    }
    const files = gathering.get(via) ?? { paths: [], physicalIdentities: [] };
    paths.forEach((path, index) => {
      files.paths.push(path);
      files.physicalIdentities.push(physicalIdentities?.[index]);
    });
    gathering.set(via, files);
  };

  return {
    check(path, { via }) {
      observe([path], via);
      return { withheld: false };
    },
    checkMany(paths, { via }, checkOptions) {
      observe(paths, via, checkOptions?.physicalIdentities);
      return {
        verdicts: paths.map(() => ({ withheld: false })),
        revisionToken: CONSTANT_REVISION,
      };
    },
    readRevisionToken: () => CONSTANT_REVISION,
    listEnforcedArtifactPaths: () => [],
    listEnforcedArtifactIdentities: () => [],
  };
}
