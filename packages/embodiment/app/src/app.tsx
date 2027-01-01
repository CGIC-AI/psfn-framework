import { useEffect, useRef, useState } from 'react';
import { createEmbodimentStage } from '@cgic/psfn-embodiment';
import { STUDIO } from '@cgic/psfn-embodiment/worlds';
import { readSample } from './sample.js';

export function App() {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [status, setStatus] = useState('Loading …');
  useEffect(() => {
    const life = new AbortController();
    const failed = (error: unknown): void => {
      if (life.signal.aborted) return;
      console.error(error);
      setStatus(error instanceof Error ? error.message : 'Something went wrong.');
    };
    let stage: ReturnType<typeof createEmbodimentStage> | undefined;
    const open = async (): Promise<void> => {
      stage = createEmbodimentStage(canvas.current!, { onFailed: failed });
      stage.setShot('full');
      const { avatar, motions } = await readSample();
      await stage.load({ data: avatar.model, avatar, motions }, life.signal);
      await stage.setScene(STUDIO);
      if (!life.signal.aborted) setStatus('');
    };
    open().catch(failed);
    return () => { life.abort(); stage?.dispose(); };
  }, []);
  return (
    <main>
      <canvas ref={canvas} tabIndex={0} role="img" aria-label="The figure in her room" />
      <p role="status">{status}</p>
    </main>
  );
}
