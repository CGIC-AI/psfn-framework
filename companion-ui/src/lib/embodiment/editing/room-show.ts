import { disposeScenes } from '../resources.js';
import { displaced } from '../world/displaced.js';
import { bulkOf } from '../world/legs.js';
import type { Scene, Transform } from '../world/scene.js';
import type { RoomEditingHost, RoomSubject } from './room-host.js';

/** Shows a room after an edit. She stays as she is unless something new is in her place. */
export class RoomShow {
  /** The newest file that was asked for, by the id of its object. */
  private readonly asked = new Map<string, { readonly path: string; readonly life: AbortController }>();

  constructor(private readonly host: RoomEditingHost) {}

  /** `landed` is what the person has just put somewhere: there it is, also when the room had it there all along. */
  async show(subject: RoomSubject, scene: Scene, landed: { readonly id: string; readonly world: Transform } | null): Promise<void> {
    const { room, view } = subject;
    const changed = room.change(scene);
    if (landed) room.move(landed.id, landed.world);
    view.follow();
    this.host.changed();
    await Promise.all([this.makeWay(subject, landed ? new Set([...changed, landed.id]) : changed), this.bring(subject)]);
  }

  /** Nobody stands inside of something. */
  private async makeWay({ room, inside }: RoomSubject, changed: ReadonlySet<string>): Promise<void> {
    const { host } = this;
    const to = inside && displaced(room, bulkOf(inside.figure), inside.standing, inside.seat, changed);
    if (to === 'full') host.report({ kind: 'noPlace' });
    else if (to) {
      const moved = host.stand(to);
      host.report({ kind: 'movedAside', to });
      await moved;
    }
    await host.takeUp();
  }

  /** Brings the models that are missing, each one once, and says where the plain shape has to do. */
  private async bring({ room, view }: RoomSubject): Promise<void> {
    for (const [id, { path, life }] of this.asked) {
      if (room.scene.objects.some(object => object.id === id && object.asset === path)) continue;
      life.abort();
      this.asked.delete(id);
    }
    // One that failed is not asked for again with every edit.
    const missing = view.wanting.filter(({ id, path }) => this.asked.get(id)?.path !== path);
    await Promise.all(missing.map(async ({ id, path }) => {
      const life = new AbortController();
      this.asked.set(id, { path, life });
      try {
        const model = await this.host.model(path, life.signal);
        if (!model) return;
        if (life.signal.aborted) { disposeScenes([model]); return; }
        view.dress(id, model);
        this.host.changed();
      } catch (error) { if (!life.signal.aborted) this.host.report({ kind: 'plainShape', id, path, error }); }
    }));
  }

  dispose(): void {
    for (const { life } of this.asked.values()) life.abort();
    this.asked.clear();
  }
}
