import type { Object3D } from 'three';

/** Safari identifies AR links by their one image child. The label is drawn beside it by CSS. */
export const AR_ICON = 'data:image/svg+xml,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" fill="none" stroke="white" stroke-width="2" stroke-linejoin="round"><path d="M16 3 28 10v13l-12 6-12-6V10zM4 10l12 6 12-6M16 16v13"/></svg>',
);

export interface QuickLookState {
  readonly preparing: boolean;
  readonly href?: string;
  readonly problem?: string;
}

/** Prepare first, then let the person follow a real AR link with a fresh tap. */
export class QuickLook {
  private url?: string;
  private generation = 0;
  private preparing = false;
  private readonly supported = document.createElement('a').relList.supports?.('ar');

  constructor(private readonly changed?: (state: QuickLookState) => void) {
    if (this.supported) changed?.({ preparing: false });
  }

  async prepare(root: Object3D): Promise<void> {
    if (!this.supported || this.preparing) return;
    this.clear();
    const current = this.generation;
    this.preparing = true;
    this.changed?.({ preparing: true });
    try {
      const { exportPose } = await import('./export-pose.js');
      if (current !== this.generation) return;
      const blob = await exportPose(root);
      if (current !== this.generation) return;
      this.url = URL.createObjectURL(blob);
      this.changed?.({ preparing: false, href: this.url + '#allowsContentScaling=0' });
    } catch {
      if (current === this.generation) {
        this.changed?.({ preparing: false, problem: 'Could not prepare this pose for AR. Try again or choose a smaller model.' });
      }
    } finally {
      if (current === this.generation) this.preparing = false;
    }
  }

  clear(reset = false): void {
    this.generation += 1;
    this.preparing = false;
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = undefined;
    if (reset && this.supported) this.changed?.({ preparing: false });
  }
}
