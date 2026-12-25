import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('gateway shutdown order', () => {
  it('lets no agent in any more before it does anything that takes time', () => {
    const mainSource = readFileSync(new URL('./main.ts', import.meta.url), 'utf8');
    const steps = mainSource.slice(mainSource.indexOf('await runShutdownSequence(['));

    expect(/\{\s*step: '([^']+)', action: (.+?) \}/u.exec(steps)?.slice(1)).toEqual([
      'stop accepting agent connections', '() => gateway.stopAcceptingAgents()',
    ]);
  });
});
