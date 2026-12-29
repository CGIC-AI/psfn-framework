import { Download } from 'lucide-react';
import { useSyncExternalStore } from 'react';
import { appInstallation } from '../lib/app-installation.js';

export function InstallAppSection({ store = appInstallation }: { store?: typeof appInstallation }) {
  const { state, platform, detail } = useSyncExternalStore(store.subscribe, store.getSnapshot);
  if (state === 'installed' || (state === 'manual' && platform !== 'ios' && !detail)) return null;
  return (
    <section className="settings-section" aria-label="Install companion app">
      {state === 'manual' ? (
        detail ? <p role="status">{detail}</p> : <p>Safari → Share → Add to Home Screen</p>
      ) : (
        <button className="primary-action" type="button" disabled={state === 'prompting'} onClick={() => { void store.install(); }}>
          <Download aria-hidden /> {state === 'prompting' ? 'Opening installer…' : 'Install PSFN Chat'}
        </button>
      )}
    </section>
  );
}
