const PRESENCE_ROUTE = '/presence';
const RELOADED_KEY = 'garden.presence.reloaded';
/** The smallest WebAssembly module there is. */
const EMPTY_MODULE = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);

type RouteTarget = { readonly route: { readonly id: string | null }; readonly url: URL } | null;

/**
 * Presence has a wider page policy than the rest of the Garden, and a document
 * keeps the policy it was loaded with. So going there and leaving again are
 * both page loads.
 */
export function loadDocumentAcrossPresence(
  { from, to, willUnload, cancel }: { from: RouteTarget; to: RouteTarget; willUnload: boolean; cancel: () => void },
  load: (url: URL) => void = (url) => { window.location.assign(url); },
): void {
  if (willUnload || !to || (from?.route.id === PRESENCE_ROUTE) === (to.route.id === PRESENCE_ROUTE)) return;
  cancel();
  load(to.url);
}

/** Whether this document may compile the decoder of her model. */
export function mayCompileWasm(): boolean {
  try {
    new WebAssembly.Module(EMPTY_MODULE);
    return true;
  } catch {
    return false;
  }
}

/**
 * `reload` once when the document came without the policy, then `refused`: a
 * server that does not send it must not keep the page reloading.
 */
export function checkPagePolicy(
  allowed: boolean = mayCompileWasm(),
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> = sessionStorage,
): 'ready' | 'reload' | 'refused' {
  try {
    if (allowed) {
      storage.removeItem(RELOADED_KEY);
      return 'ready';
    }
    if (storage.getItem(RELOADED_KEY) !== null) return 'refused';
    storage.setItem(RELOADED_KEY, '1');
    return 'reload';
  } catch {
    // Without a memory it could not tell a second try from the first.
    return allowed ? 'ready' : 'refused';
  }
}
