// ── Quarantined files in global shadow: the answer first, the look beside it ──
//
// Global shadow withholds no file, so no file or shell call waits for the
// quarantine stores. Every access is let through at once and compared beside it
// with what the stores hold. Only a match goes to the unchanged guard, which
// takes the store's cross-process lock, records the access on the entry and logs
// it. Boundary and strict never use this module: there the caller waits for the
// verdict.

import type { ObservationQueue } from '../../../core/cogsec/observation-queue.js';
import type { IntakeQuarantineStore } from '../../../core/cogsec/intake/quarantine-store.js';
import {
  createQuarantinedArtifactAccessGuard,
  lookupEntries,
  type QuarantinedArtifactAccessGuard,
} from '../../../core/cogsec/intake/quarantined-artifact-guard.js';
import { isIntakeSinkConsumableState } from '../../../shared/contracts/intake-envelope.js';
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

interface FileAccess {
  path: string;
  /** Known where the caller has already opened or statted the file. */
  physicalIdentity: string | undefined;
  /** The seam the access came through. */
  via: string;
}

/** Paths and identities of every file the store has not released. */
function listHeldFiles(store: IntakeQuarantineStore): ReadonlySet<string> {
  const held = new Set<string>();
  for (const { envelope, artifactPaths = [], artifactIdentities = [] } of store.list()) {
    if (isIntakeSinkConsumableState(envelope.state)) continue;
    for (const name of [...artifactPaths, ...artifactIdentities]) held.add(name);
    // The store counts the file that lies at a registered path today as well.
    for (const { lookupIdentities } of lookupEntries(artifactPaths).requests) {
      for (const identity of lookupIdentities) held.add(identity);
    }
  }
  return held;
}

/** The paths and identities a store may know the accessed files by. */
function resolveNames(
  accesses: readonly FileAccess[],
): Array<{ access: FileAccess; names: string[] }> {
  const { requests, requestIndexes, errors } = lookupEntries(
    accesses.map(access => access.path),
    accesses.map(access => access.physicalIdentity),
  );
  if (errors.size > 0) {
    log.error('Accessed files could not be resolved for the quarantine look', {
      files: errors.size,
      error: toErrorMessage([...errors.values()][0]),
    });
  }
  return requests.map((request, index) => ({
    access: accesses[requestIndexes[index]!]!,
    names: [...request.lookupPaths, ...request.lookupIdentities],
  }));
}

export function createObservingArtifactGuard(options: {
  /** Every companion-owned quarantine store served by this gateway. */
  stores: readonly IntakeQuarantineStore[];
  observations: ObservationQueue<'file_access'>;
  now?: () => number;
}): QuarantinedArtifactAccessGuard {
  const now = options.now ?? Date.now;

  const looks = options.stores.map((store) => {
    const guard = createQuarantinedArtifactAccessGuard({ store, mode: 'shadow', now });
    let last: { revision: string; atMs: number; held: ReadonlySet<string> } | undefined;
    const readHeldFiles = async (): Promise<ReadonlySet<string>> => {
      if (last?.revision === store.readRevisionToken()
        && now() - last.atMs < LOOK_COUNTS_FOR_MS) return last.held;
      // Listing writes down every entry whose time is up.
      await store.untilWritable();
      last = { revision: store.readRevisionToken(), atMs: now(), held: listHeldFiles(store) };
      return last.held;
    };
    return async (accessed: () => ReturnType<typeof resolveNames>): Promise<void> => {
      const held = await readHeldFiles();
      if (held.size === 0) return;
      const matches = accessed().filter(({ names }) => names.some(name => held.has(name)));
      if (matches.length === 0) return;
      await store.untilWritable();
      for (const [via, files] of Map.groupBy(matches, ({ access }) => access.via)) {
        guard.checkMany(
          files.map(({ access }) => access.path),
          { via },
          { physicalIdentities: files.map(({ access }) => access.physicalIdentity) },
        );
      }
    };
  });

  // One shell call names up to 128 paths; they share one look.
  let gathering: FileAccess[] | undefined;
  const observe = (
    paths: readonly string[],
    via: string,
    physicalIdentities?: readonly (string | undefined)[],
  ): void => {
    if (!gathering) {
      const accesses: FileAccess[] = [];
      const close = (): void => {
        if (gathering === accesses) gathering = undefined;
      };
      gathering = accesses;
      void options.observations.run('file_access', async () => {
        close();
        // Resolved for the first store that holds something, then shared.
        let names: ReturnType<typeof resolveNames> | undefined;
        await Promise.all(looks.map(async (look) => {
          try {
            await look(() => names ??= resolveNames(accesses));
          } catch (error) {
            // One store that cannot be read must not hide what the others hold.
            log.error('File access could not be looked up in a quarantine store', {
              error: toErrorMessage(error),
            });
          }
        }));
      }).then(close);
    }
    for (const [index, path] of paths.entries()) {
      gathering.push({ path, physicalIdentity: physicalIdentities?.[index], via });
    }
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
