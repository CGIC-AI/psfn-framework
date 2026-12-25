// What the admission of wiki pages keeps from her, through the whole runtime:
// start-up pass, tool, retrieval and world notes. The check behind it is a
// double that never answers, fails, or answers late.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentTool } from '../../boundary/pi-agent/index.js';
import {
  createObservingArtifactAdmission,
  type CogSecArtifactAdmissionPort,
} from '../../core/cogsec/intake/durable-admission.js';
import { createObservationQueue } from '../../core/cogsec/observation-queue.js';
import { INTAKE_FIREWALL_OFF_SELF_AUTHORED_MUTATION_RUNTIME } from '../../core/session/intake-sink-gating.js';
import { wireWikiRuntime, type WikiRuntimeWiring } from './runtime-wiring.js';
import { WikiStore } from './store.js';

type Check = CogSecArtifactAdmissionPort['admit'];

const NEVER = new Promise<never>(() => undefined);
const never: Check = () => NEVER;
const fails: Check = async () => ({
  admitted: false,
  reason: 'admission_unavailable',
  detail: 'receipt store unavailable',
  riskLabels: [],
});
const passes: Check = async ({ content }) => (
  { admitted: true, content, via: 'screening', receiptId: 'receipt-1' }
);

const TRAM = { id: 'tram-28', title: 'Tram 28', body: 'Tram 28 starts at Martim Moniz.' };
const FERRY = { id: 'ferry', title: 'Ferry', body: 'The ferry leaves from Cais do Sodre.' };
const FUNICULAR = { id: 'funicular', title: 'Funicular', body: 'The Bica funicular is closed.' };

/** The semantic mirror: it finds everything that was handed to it. */
const projection = vi.hoisted(() => {
  const held = new Map<string, { id: string; title: string; body: string }>();
  type Page = Parameters<typeof held.set>[1];
  return {
    held,
    rebuild: vi.fn(async (documents: readonly Page[]) => {
      held.clear();
      for (const document of documents) held.set(document.id, document);
      return { reembedded: [], deleted: [], failed: [] };
    }),
    syncDocument: vi.fn(async (document: Page) => { held.set(document.id, document); }),
    removeDocument: vi.fn(async (id: string) => { held.delete(id); }),
    search: vi.fn(async () => [...held.values()].map(document => ({
      documentId: document.id,
      title: document.title,
      path: `documents/${document.id}.md`,
      sourceClass: 'companion_authored_note',
      sensitivity: 'personal',
      scope: 'personal',
      chunkIndex: 0,
      chunkText: document.body,
      score: 0.9,
    }))),
    close: async () => undefined,
  };
});

vi.mock('./pgvector-projection.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./pgvector-projection.js')>()),
  createWikiPgvectorProjectionStore: async () => projection,
}));

let workspace = '';

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), 'wiki-runtime-admission-'));
  projection.held.clear();
  projection.rebuild.mockClear();
  const pages = new WikiStore(workspace);
  for (const page of [TRAM, FERRY, FUNICULAR]) pages.upsert(page);
});

afterEach(() => {
  rmSync(workspace, { recursive: true, force: true });
});

/** Room for one page: more than one at a time would be dropped. */
const roomForOne = () => createObservationQueue({ maxItems: 1, maxBytes: 1_000_000 });

async function start(mode: 'shadow' | 'strict', check: Check, observations = roomForOne()) {
  const admit = vi.fn(check);
  const tools = new Map<string, AgentTool>();
  const wiki = await wireWikiRuntime({
    registerTool: (tool) => { tools.set(tool.name, tool); },
  }, workspace, {
    databaseUrl: 'postgresql://unused/unused',
    embedding: {
      dims: 1,
      embed: async () => new Float32Array([1]),
      embedBatch: async texts => texts.map(() => new Float32Array([1])),
    },
    getConfig: () => ({ wikiRetrievalEnabled: true }),
    intake: INTAKE_FIREWALL_OFF_SELF_AUTHORED_MUTATION_RUNTIME,
    admission: mode === 'shadow'
      ? createObservingArtifactAdmission({ admit }, observations)
      : { admit },
  });
  const use = async (params: Record<string, unknown>): Promise<string> => (
    JSON.stringify((await tools.get('wiki')!.execute('call-1', params)).content)
  );
  return { wiki, use, admit, observations };
}

type Started = Awaited<ReturnType<typeof start>>;

async function retrieved(wiki: WikiRuntimeWiring) {
  return (await wiki.retrievalService!.refreshWikiContextBlock({
    channelId: 'thread-1',
    queryText: 'Which way into town?',
    isDirectMessage: true,
    focusActive: false,
  }))!;
}

async function inContext(wiki: WikiRuntimeWiring): Promise<string> {
  return (await retrieved(wiki)).block;
}

/** The hash her context names for the bytes of the tram page. */
async function namedHash(wiki: WikiRuntimeWiring): Promise<string | undefined> {
  return (await retrieved(wiki)).disclosureWikiSources
    ?.find(source => source.ref === `wiki:${TRAM.id}`)?.contentSha256;
}

/** Every way the text of a page reaches her that answers without a new check. */
async function everywhere({ wiki, use }: Started): Promise<Record<string, string>> {
  return {
    list: await use({ action: 'list' }),
    search: await use({ action: 'search', query: 'tram' }),
    semanticSearch: await use({ action: 'semantic_search', query: 'tram' }),
    context: await inContext(wiki),
  };
}

describe('wiki pages in global shadow', () => {
  it.each([['has not ended', never], ['has failed', fails]])(
    'are served everywhere although their check %s',
    async (_case, check) => {
      const started = await start('shadow', check);

      await vi.waitFor(() => { expect(started.admit).toHaveBeenCalled(); });
      await vi.waitFor(() => { expect(projection.rebuild).toHaveBeenCalledOnce(); });
      for (const [way, text] of Object.entries(await everywhere(started))) {
        expect(text, way).toContain('Martim Moniz');
        expect(text, way).not.toContain('withheld');
      }
      expect(await started.use({ action: 'read', id: TRAM.id })).toContain('Martim Moniz');
    },
  );

  it('are checked one after the other', async () => {
    const answers: Array<() => void> = [];
    const { admit } = await start('shadow', ({ content }) => new Promise((resolve) => {
      answers.push(() => { resolve({ admitted: true, content, via: 'screening' }); });
    }));

    for (const checked of [1, 2, 3]) {
      await vi.waitFor(() => { expect(answers).toHaveLength(checked); });
      expect(admit).toHaveBeenCalledTimes(checked);
      answers.at(-1)!();
    }
    expect(new Set(admit.mock.calls.map(([request]) => request.artifactRef)))
      .toEqual(new Set([TRAM.id, FERRY.id, FUNICULAR.id]));
  });

  it('are checked on when there was no room for one of them', async () => {
    const observations = roomForOne();
    const other = Promise.withResolvers<void>();
    void observations.run('other', () => other.promise);
    const given = vi.spyOn(observations, 'run');
    const { admit } = await start('shadow', passes, observations);
    await vi.waitFor(() => { expect(given).toHaveBeenCalledOnce(); });

    other.resolve();

    await vi.waitFor(() => { expect(admit).toHaveBeenCalledTimes(2); });
    expect(given).toHaveBeenCalledTimes(3);
  });

  it('are given to the check no longer once the agent stops', async () => {
    const observations = roomForOne();
    const given = vi.spyOn(observations, 'run');
    await observations.close(0);
    await start('shadow', passes, observations);
    await new Promise(resolve => { setImmediate(resolve); });

    expect(given).toHaveBeenCalledOnce();
  });

  it('are served at once after a write, and also when the gate was not told of it', async () => {
    const started = await start('shadow', never);
    started.wiki.store.upsert({ ...TRAM, body: 'Tram 28 now starts at Graca.' });
    await vi.waitFor(async () => { expect(await inContext(started.wiki)).toContain('Graca'); });

    new WikiStore(workspace).upsert({ ...FERRY, body: 'The ferry now leaves from Belem.' });
    expect(await started.use({ action: 'list' })).toContain('Belem');
    expect(await started.use({ action: 'search', query: 'ferry' })).toContain('Belem');

    started.wiki.worldNotes.observeMove({
      world: 'commons',
      to: 'eidoverse:commons:plaza',
      at: '2026-09-10T18:00:00.000Z',
    });
    expect(started.wiki.worldNotes.summarize('commons')).toContain('places you have walked to');
  });

  it('stay in her context when the page behind them cannot be read for the check', async () => {
    const { wiki, use } = await start('shadow', passes);
    await vi.waitFor(async () => { expect(await namedHash(wiki)).toBeDefined(); });
    const before = await inContext(wiki);
    writeFileSync(join(wiki.store.getRootInfo().documentsDir, `${TRAM.id}.md`), 'half a page');

    expect(await inContext(wiki)).toBe(before);
    expect(await namedHash(wiki)).toBeUndefined();
    expect(await use({ action: 'semantic_search', query: 'tram' })).toContain('Martim Moniz');
  });

  it('are not named by the hash of a version the check has not been given', async () => {
    const { wiki } = await start('shadow', passes);
    await vi.waitFor(async () => { expect(await namedHash(wiki)).toBeDefined(); });
    new WikiStore(workspace).upsert({ ...TRAM, body: 'Tram 28 now starts at Graca.' });

    expect(await inContext(wiki)).toContain('Martim Moniz');
    expect(await namedHash(wiki)).toBeUndefined();
  });

  it('leave her context with the page itself', async () => {
    const { wiki } = await start('shadow', passes);
    await vi.waitFor(() => { expect(projection.held.size).toBe(3); });
    const { metadataDir } = wiki.store.getRootInfo();
    rmSync(join(metadataDir, `${TRAM.id}.json`));

    const context = await inContext(wiki);
    expect(context).toContain('Cais do Sodre');
    expect(context).not.toContain('Martim Moniz');
  });
});

describe('wiki pages in strict', () => {
  it('are kept back while their check has not ended', async () => {
    const started = await start('strict', never);

    await vi.waitFor(() => { expect(started.admit).toHaveBeenCalledTimes(3); });
    expect(projection.rebuild).not.toHaveBeenCalled();
    for (const [way, text] of Object.entries(await everywhere(started))) {
      expect(text, way).not.toContain('Martim Moniz');
    }
    const answered = vi.fn();
    void started.use({ action: 'read', id: TRAM.id }).then(answered);
    await new Promise(resolve => { setImmediate(resolve); });
    expect(answered).not.toHaveBeenCalled();
  });

  it('are kept back when their check has failed', async () => {
    const started = await start('strict', fails);

    await vi.waitFor(() => { expect(projection.rebuild).toHaveBeenCalledExactlyOnceWith([]); });
    const ways = {
      ...await everywhere(started),
      read: await started.use({ action: 'read', id: TRAM.id }),
    };
    for (const [way, text] of Object.entries(ways)) {
      expect(text, way).not.toContain('Martim Moniz');
    }
  });

  it('leave her context when the page behind them cannot be read for the check', async () => {
    const { wiki } = await start('strict', passes);
    await vi.waitFor(() => { expect(projection.held.size).toBe(3); });
    expect(await inContext(wiki)).toContain('Martim Moniz');
    writeFileSync(join(wiki.store.getRootInfo().documentsDir, `${TRAM.id}.md`), 'half a page');

    expect(await inContext(wiki)).not.toContain('Martim Moniz');
  });
});
