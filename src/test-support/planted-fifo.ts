import { spawn, spawnSync } from 'node:child_process';

export function plantFifo(path: string): void {
  const created = spawnSync('sh', ['-c', 'mkfifo "$0"', path]);
  if (created.status !== 0) throw new Error('mkfifo is required for FIFO containment tests');
}

/**
 * Plant a FIFO where a regular file is expected and measure how long `open`
 * takes to reject it. A blocking open would hang the test worker forever, so a
 * helper process opens the write end after `releaseAfterMs`: a regression then
 * shows up as an elapsed time past that release instead of a stuck suite.
 */
export function measurePlantedFifoRejection(
  fifoPath: string,
  attempt: () => unknown,
  releaseAfterMs = 2_000,
): { error: unknown; elapsedMs: number } {
  plantFifo(fifoPath);
  const release = spawn('sh', ['-c', `sleep ${releaseAfterMs / 1_000}; exec 3>"$0"`, fifoPath], {
    stdio: 'ignore',
  });
  const started = Date.now();
  try {
    attempt();
    return { error: undefined, elapsedMs: Date.now() - started };
  } catch (error) {
    return { error, elapsedMs: Date.now() - started };
  } finally {
    release.kill('SIGKILL');
  }
}
