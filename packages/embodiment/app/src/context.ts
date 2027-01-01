import { createContext, use, useSyncExternalStore } from 'react';
import type { Engine } from './engine.js';

export const EngineContext = createContext<Engine | null>(null);

/** The engine. Whoever asks is drawn again when something that a panel shows is different. */
export function useEngine(): Engine {
  const engine = use(EngineContext)!;
  useSyncExternalStore(engine.subscribe, engine.getVersion);
  return engine;
}
