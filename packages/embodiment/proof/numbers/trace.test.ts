import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { begin } from './workshop.js';

afterEach(() => { vi.unstubAllEnvs(); });

it('keeps what led to the first number that is too large, and nothing after it', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'trace-'));
  vi.stubEnv('PROOF_OUT', folder);
  try {
    const { shop, trace } = await begin('G04', 'broken on purpose', 30);
    let looks = 0;
    trace.watch({ looks: { most: 20, of: () => looks += 1 } });
    trace.ask({ wave: true });
    trace.play(2, { stall: true });
    expect(() => { trace.end(); }).toThrow(/looks was 21 and may be 20/u);
    const [metrics, kept] = readdirSync(folder).sort().map(file => JSON.parse(readFileSync(join(folder, file), 'utf8')) as Record<string, never>);
    expect(metrics).toMatchObject({ rate: 30, seed: 7, metrics: { looks: { most: 20 }, 'most steps in one picture': { worst: 6 } } });
    expect(kept).toMatchObject({ rate: 30, seed: 7, broken: { what: 'looks', value: 21 }, inputs: [{ picture: 0, input: { wave: true } }] });
    expect((kept as unknown as { steps: unknown[] }).steps).toHaveLength(21);
    expect((kept as unknown as { pictures: unknown[] }).pictures.length).toBeLessThan(shop.companion.steps);
  } finally { rmSync(folder, { recursive: true }); }
});
