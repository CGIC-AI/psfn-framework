import { Scene } from 'three';
import type { Backdrop } from '../backdrop.js';
import { loadApartment } from './apartment.js';

export async function createApartment(signal: AbortSignal): Promise<Backdrop> {
  const { root, setLight, look, whole, dispose } = await loadApartment(signal);
  const scene = new Scene();
  scene.add(root);
  return { scene, ground: root, solid: true, depth: 2.6, setLight, look, whole, dispose };
}
