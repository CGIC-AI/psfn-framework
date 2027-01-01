import { Component, lazy, Suspense, type ComponentType, type ReactNode } from 'react';
import type { EditorProps } from './editors/props.js';
import { Interact } from './interact.js';
import type { Panel } from './engine.js';
import { useEngine } from './context.js';
import type { OpenProject } from './open-project.js';
import { said } from './words.js';

/** Each editor is fetched when somebody opens it. */
const PANELS: Readonly<Record<Panel, ComponentType<EditorProps>>> = {
  interact: Interact,
  pose: lazy(async () => ({ default: (await import('./editors/pose.js')).PosePanel })),
  room: lazy(async () => ({ default: (await import('./editors/room.js')).RoomPanel })),
  motion: lazy(async () => ({ default: (await import('./editors/motion.js')).MotionPanel })),
  look: lazy(async () => ({ default: (await import('./editors/look.js')).LookPanel })),
};

export function Panels({ panel, project }: { readonly panel: Panel; readonly project: OpenProject }) {
  const engine = useEngine();
  if (!engine.stage) return <p className="panel soft">This needs a picture. Your world can still be exported under Worlds.</p>;
  const Chosen = PANELS[panel];
  return (
    <Guard report={(error) => { engine.fail(error, 'This panel has stopped working. Your world is safe.'); }}>
      <Suspense fallback={<p className="panel soft">Loading …</p>}><Chosen key={project.id} project={project} stage={engine.stage} stopped={engine.stopped} /></Suspense>
    </Guard>
  );
}

/** A panel that breaks takes nothing else with it. */
class Guard extends Component<{ readonly report: (error: unknown) => void; readonly children: ReactNode }, { readonly why: string | null }> {
  override state = { why: null };
  static getDerivedStateFromError(error: unknown): { readonly why: string } { return { why: said(error) }; }
  override componentDidCatch(error: unknown): void { this.props.report(error); }
  override render(): ReactNode {
    return this.state.why === null ? this.props.children : <div className="panel"><p>This panel has stopped working.</p><button type="button" onClick={() => { this.setState({ why: null }); }}>Try again</button></div>;
  }
}
