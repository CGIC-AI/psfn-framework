import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { deflateSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import {
  appendDocumentIngestToContent,
  ingestDocumentAttachments,
  parseDocumentBytes,
  resolveDocumentIngestLimits,
  toDocumentAttachmentCandidate,
  type DocumentResourceFetch,
} from './document-ingest.js';
import { classifyAttachmentQuarantineRisk } from './quarantine.js';
import { DOCM_CONTENT_TYPE, DOCX_CONTENT_TYPE, PPTX_CONTENT_TYPE, XLSX_CONTENT_TYPE } from './office-document.js';
import { fetchRemoteResource } from '../../channels/backplane/safe-remote-fetch.js';

// The SSRF-guarded attachment fetch path (safe-fetch.ts) resolves hostnames
// before fetching. Pin DNS to a public address so tests never touch the live
// resolver network.
vi.mock('node:dns/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:dns/promises')>();
  return {
    ...actual,
    lookup: vi.fn(async () => ({ address: '93.184.216.34', family: 4 })),
  };
});

function fetchResourceUsing(fetchImpl: typeof fetch): DocumentResourceFetch {
  return (url, options) => fetchRemoteResource(url, { ...options, fetchImpl });
}

/** A PDF whose list of pages names each of these page contents `timesListed` times. */
function buildPdf(contents: string[], timesListed = 1): Buffer {
  const kids = contents.map((_content, index) => `${4 + index * 2} 0 R`);
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Count ${kids.length * timesListed} /Kids [${kids.map(kid => `${kid} `.repeat(timesListed)).join('')}] >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    ...contents.flatMap((content, index) => {
      const packed = deflateSync(content).toString('latin1');
      return [
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + index * 2} 0 R >>`,
        `<< /Filter /FlateDecode /Length ${packed.length} >>\nstream\n${packed}\nendstream`,
      ];
    }),
  ];

  let body = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = body.length;
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return `${String(offset).padStart(10, '0')} 00000 n \n`;
  });
  return Buffer.from(
    `${body}xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.join('')}`
    + `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${body.length}\n%%EOF\n`,
    'latin1',
  );
}

/** Page contents that show these lines below one another. */
function pdfLines(lines: string[]): string {
  return `BT /F1 6 Tf 72 760 Td ${lines.map(line => `(${line}) Tj 0 -7 Td `).join('')}ET`;
}

function buildZip(entries: Record<string, Buffer | string>): Buffer {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  const records: Array<{
    nameBytes: Buffer;
    data: Buffer;
    localHeaderOffset: number;
  }> = [];
  let offset = 0;

  for (const [name, content] of Object.entries(entries)) {
    const nameBytes = Buffer.from(name, 'utf8');
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const localHeaderOffset = offset;
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x0800, 6);
    header.writeUInt16LE(0, 8);
    header.writeUInt16LE(0, 10);
    header.writeUInt16LE(0, 12);
    header.writeUInt32LE(0, 14);
    header.writeUInt32LE(data.byteLength, 18);
    header.writeUInt32LE(data.byteLength, 22);
    header.writeUInt16LE(nameBytes.byteLength, 26);
    header.writeUInt16LE(0, 28);
    localChunks.push(header, nameBytes, data);
    records.push({ nameBytes, data, localHeaderOffset });
    offset += header.byteLength + nameBytes.byteLength + data.byteLength;
  }

  const centralDirectoryOffset = offset;
  for (const record of records) {
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(20, 6);
    header.writeUInt16LE(0x0800, 8);
    header.writeUInt16LE(0, 10);
    header.writeUInt16LE(0, 12);
    header.writeUInt16LE(0, 14);
    header.writeUInt32LE(0, 16);
    header.writeUInt32LE(record.data.byteLength, 20);
    header.writeUInt32LE(record.data.byteLength, 24);
    header.writeUInt16LE(record.nameBytes.byteLength, 28);
    header.writeUInt16LE(0, 30);
    header.writeUInt16LE(0, 32);
    header.writeUInt16LE(0, 34);
    header.writeUInt16LE(0, 36);
    header.writeUInt32LE(0, 38);
    header.writeUInt32LE(record.localHeaderOffset, 42);
    centralChunks.push(header, record.nameBytes);
    offset += header.byteLength + record.nameBytes.byteLength;
  }

  const centralDirectorySize = offset - centralDirectoryOffset;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(records.length, 8);
  eocd.writeUInt16LE(records.length, 10);
  eocd.writeUInt32LE(centralDirectorySize, 12);
  eocd.writeUInt32LE(centralDirectoryOffset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localChunks, ...centralChunks, eocd]);
}

function xmlEscape(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** A Word file with these paragraphs, or with this XML as its body. */
function buildDocx(content: string[] | string, options: {
  macroEnabled?: boolean;
  extraEntries?: Record<string, Buffer | string>;
} = {}): Buffer {
  const mainDocumentContentType = options.macroEnabled
    ? 'application/vnd.ms-word.document.macroEnabled.main+xml'
    : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml';
  const macroOverride = options.macroEnabled
    ? '<Override PartName="/word/vbaProject.bin" ContentType="application/vnd.ms-office.vbaProject"/>'
    : '';
  const contentTypesXml = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
    '<Default Extension="xml" ContentType="application/xml"/>',
    `<Override PartName="/word/document.xml" ContentType="${mainDocumentContentType}"/>`,
    macroOverride,
    '</Types>',
  ].join('');
  const bodyXml = typeof content === 'string' ? content : content
    .map(paragraph => `<w:p><w:r><w:t>${xmlEscape(paragraph)}</w:t></w:r></w:p>`)
    .join('');
  const documentXml = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
    `<w:body>${bodyXml}</w:body>`,
    '</w:document>',
  ].join('');

  return buildZip({
    '[Content_Types].xml': contentTypesXml,
    '_rels/.rels': [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>',
      '</Relationships>',
    ].join(''),
    'word/document.xml': documentXml,
    ...(options.extraEntries ?? {}),
  });
}

describe('document file ingest faculty (extracted from Discord, htm9.9)', () => {
  it('places failure and quarantine metadata behind the derived attachment boundary', () => {
    const promptText = appendDocumentIngestToContent('Please summarize this file.', {
      results: [],
      quarantined: [],
      failures: [{
        name: 'Call memory .txt',
        contentType: 'text/plain',
        reason: 'document parsing failed',
      }],
    });

    expect(promptText.indexOf('[Runtime note] The following attachment context was derived'))
      .toBeLessThan(promptText.indexOf('[Attached file parse failed: Call memory .txt]'));
  });

  it('parses UTF-8 text and markdown attachment bytes', async () => {
    await expect(
      parseDocumentBytes(Buffer.from('# Notes\n\nhello purr', 'utf8'), 'text/markdown'),
    ).resolves.toEqual({ text: '# Notes\n\nhello purr', cutOff: false });
  });

  it('parses PDF attachment text', async () => {
    const parsed = await parseDocumentBytes(buildPdf([pdfLines(['Hello PDF'])]), 'application/pdf');

    expect(parsed).toEqual({ text: 'Hello PDF', cutOff: false });
  });

  it('reads cached Excel cells and shared and inline text, never formulas or embedded programs', async () => {
    const entries = {
      '[Content_Types].xml': `<Types><Override ContentType="${XLSX_CONTENT_TYPE}.main+xml"/></Types>`,
      'xl/workbook.xml': '<workbook><sheets><sheet name="Autumn" r:id="rId8"/></sheets></workbook>',
      'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId8" Target="/xl/worksheets/sheet2.xml"/></Relationships>',
      'xl/sharedStrings.xml': '<sst><si><r><t>Apple</t></r><r><t>s &amp; pears</t></r></si></sst>',
      'xl/worksheets/sheet2.xml': '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c>'
        + '<c r="C1" t="inlineStr"><is><t>Local</t></is></c><c r="D1"><f>DO_NOT_EVALUATE()</f><v>17</v></c></row></sheetData></worksheet>',
    };
    const bytes = buildZip(entries);
    const name = 'Harvest.XLSX';
    expect(toDocumentAttachmentCandidate({ name, url: 'inline:file:1', bytes })?.contentType).toBe(XLSX_CONTENT_TYPE);
    expect(classifyAttachmentQuarantineRisk({ name, contentType: XLSX_CONTENT_TYPE, bytes }).quarantined).toBe(false);
    const parsed = await parseDocumentBytes(bytes, XLSX_CONTENT_TYPE);
    expect(parsed.text.trim()).toBe('Sheet Autumn\nA1=Apples & pears\tC1=Local\tD1=17');
    expect((await parseDocumentBytes(bytes, XLSX_CONTENT_TYPE, 12)).cutOff).toBe(true);
    await expect(parseDocumentBytes(bytes, PPTX_CONTENT_TYPE)).rejects.toThrow('unsafe');
    for (const part of ['xl/vbaProject.bin', 'xl/macrosheets/sheet.xml', 'xl/embeddings/embedded.bin']) {
      const bad = buildZip({ ...entries, [part]: 'ignored' });
      expect(classifyAttachmentQuarantineRisk({ name, contentType: XLSX_CONTENT_TYPE, bytes: bad }).quarantined).toBe(true);
      await expect(parseDocumentBytes(bad, XLSX_CONTENT_TYPE)).rejects.toThrow('unsafe');
    }
  });

  it('reads slide text in presentation order and leaves out notes and external links', async () => {
    const entries = {
      '[Content_Types].xml': `<Types><Override ContentType="${PPTX_CONTENT_TYPE}.main+xml"/></Types>`,
      'ppt/presentation.xml': '<p:presentation><p:sldIdLst><p:sldId r:id="b"/><p:sldId r:id="a"/></p:sldIdLst></p:presentation>',
      'ppt/_rels/presentation.xml.rels': '<Relationships><Relationship Id="a" Target="slides/slide1.xml"/>'
        + '<Relationship Id="b" Target="slides/slide10.xml"/><Relationship Id="url" TargetMode="External" Target="https://example.com"/></Relationships>',
      'ppt/slides/slide1.xml': '<a:p><a:r><a:t>Second</a:t></a:r></a:p>',
      'ppt/slides/slide10.xml': '<a:p><a:r><a:t>First</a:t></a:r></a:p>',
      'ppt/notesSlides/notesSlide1.xml': '<a:t>Not a slide</a:t>',
    };
    const bytes = buildZip(entries);
    expect(classifyAttachmentQuarantineRisk({ name: 'talk.pptx', contentType: PPTX_CONTENT_TYPE, bytes }).quarantined).toBe(false);
    expect((await parseDocumentBytes(bytes, PPTX_CONTENT_TYPE)).text.trim()).toBe('Slide 1\nFirst\n\nSlide 2\nSecond');
    const dtd = buildZip({ ...entries, 'ppt/slides/slide10.xml': '<!DOCTYPE slide><slide/>' });
    await expect(parseDocumentBytes(dtd, PPTX_CONTENT_TYPE)).rejects.toThrow('DTD');
  });

  it('parses DOCX attachment text', async () => {
    const { text } = await parseDocumentBytes(
      buildDocx(['Hello DOCX', 'Second paragraph & more']),
      DOCX_CONTENT_TYPE,
    );

    expect(text).toContain('Hello DOCX');
    expect(text).toContain('Second paragraph & more');
  });

  it('reads what a Word file says, whatever way its elements are written', async () => {
    const { text } = await parseDocumentBytes(buildDocx([
      '<w:p><w:r><w:t xml:space="preserve">One </w:t></w:r><w:r><w:tab/><w:t>two</w:t><w:br w:type="page"/></w:r></w:p>',
      '<w:p><w:r><w:t/><w:t></w:t><w:t><![CDATA[a<b]]></w:t><w:tbl/><w:t\n>&#x33;</w:t></w:r></w:p>',
    ].join('')), DOCX_CONTENT_TYPE);

    expect(text).toBe('One \ttwo\n\n<![CDATA[a<b]]>3\n');
  });

  it.each([
    ['a Word file whose elements never end', 'open.docx', DOCX_CONTENT_TYPE, () => buildDocx('<w:t>'.repeat(200_000))],
    ['a text with a long run of blanks', 'notes.txt', 'text/plain', () => Buffer.from(`a${' '.repeat(200_000)}b`)],
    ['a PDF that names a page of text ten thousand times', 'pages.pdf', 'application/pdf',
      () => buildPdf([pdfLines(Array.from({ length: 40 }, () => 'She looked up, and smiled at him.'))], 10_000)],
  ])('is done with %s at once', async (_what, name, contentType, build) => {
    // The gateway serves everybody on one thread, and anybody in a room can send a file.
    const personalFilesDir = mkdtempSync(join(tmpdir(), 'psfn-discord-slow-'));
    const bytes = build();
    try {
      const started = performance.now();
      await ingestDocumentAttachments([{
        id: 'att-slow',
        name,
        url: `https://cdn.discordapp.com/attachments/a/b/${name}`,
        contentType,
        declaredContentType: contentType,
        sizeBytes: bytes.byteLength,
      }], {
        channel: 'discord' as const,
        fetchResource: fetchResourceUsing(async () => new Response(bytes, { headers: { 'content-type': contentType } })),
        personalFilesDir,
        channelId: 'discord-channel',
        messageId: 'message-slow',
        authorId: 'user-1',
        createdAt: new Date('2026-06-29T12:00:00.000Z'),
      });
      expect(performance.now() - started).toBeLessThan(2_000);
    } finally {
      rmSync(personalFilesDir, { recursive: true, force: true });
    }
  });

  it('serves everybody else while it reads a small PDF that never ends, and keeps what it had read', async () => {
    const personalFilesDir = mkdtempSync(join(tmpdir(), 'psfn-discord-endless-'));
    // One line of 100,000 letters that runs out of the page, on a page that is named 1,000 times.
    const bytes = buildPdf([`BT /F1 12 Tf 72 700 Td ${'(a) Tj '.repeat(100_000)}ET`], 1_000);
    let lastTurn = performance.now();
    let longestWait = 0;
    const turns = setInterval(() => {
      longestWait = Math.max(longestWait, performance.now() - lastTurn);
      lastTurn = performance.now();
    }, 10);
    try {
      const summary = await ingestDocumentAttachments([{
        id: 'att-endless',
        name: 'report.pdf',
        url: 'inline:file:att-endless',
        contentType: 'application/pdf',
        declaredContentType: 'application/pdf',
        sizeBytes: bytes.byteLength,
        bytes,
      }], {
        channel: 'api' as const,
        personalFilesDir,
        channelId: 'api-channel',
        messageId: 'message-endless',
        authorId: 'user-1',
        createdAt: new Date('2026-06-29T12:00:00.000Z'),
      });
      longestWait = Math.max(longestWait, performance.now() - lastTurn);

      expect(longestWait).toBeLessThan(2_000);
      const result = summary.results[0]!;
      expect(result.parsedText).toMatch(/^a{50,}\n\na{50,}/u);
      expect(result.truncatedForPrompt).toBe(true);
      expect(result.promptText).toBe(
        `${result.parsedText}\n\n[Parsed attachment truncated for prompt; reading the file took too much time or`
        + ` memory and was stopped; parsed sidecar up to there: ${result.parsedTextPath}]`,
      );
      expect(readFileSync(result.parsedTextPath, 'utf8')).toBe(result.parsedText);
    } finally {
      clearInterval(turns);
      rmSync(personalFilesDir, { recursive: true, force: true });
    }
  }, 30_000);

  it('reads every page of a PDF, and no more of it than is kept', async () => {
    const line = (number: number) => `Line ${number} says   nothing new.`;
    const lines = Array.from({ length: 300 }, (_value, index) => line(index + 1));
    const pages = [lines.slice(0, 100), [], ...[1, 2].map(part => lines.slice(part * 100, part * 100 + 100))];
    const bytes = buildPdf(pages.map(pdfLines));
    const whole = pages
      .filter(page => page.length > 0)
      .map(page => page.join(' ').replace(/ +/g, ' '))
      .join('\n\n');

    await expect(parseDocumentBytes(bytes, 'application/pdf')).resolves.toEqual({ text: whole, cutOff: false });
    const begun = await parseDocumentBytes(bytes, 'application/pdf', 1_000);
    expect(begun.cutOff).toBe(false);
    expect(begun.text.length).toBeGreaterThan(1_000);
    expect(begun.text.length).toBeLessThan(whole.length);
    expect(whole.startsWith(begun.text)).toBe(true);
  });

  it('infers supported document type from filename when Discord sends octet-stream', () => {
    expect(toDocumentAttachmentCandidate({
      id: 'att-1',
      name: 'briefing.md',
      url: 'https://cdn.discordapp.com/attachments/a/b/briefing.md',
      contentType: 'application/octet-stream',
      size: 42,
    })).toEqual(expect.objectContaining({
      id: 'att-1',
      name: 'briefing.md',
      contentType: 'text/markdown',
    }));

    expect(toDocumentAttachmentCandidate({
      id: 'att-docx',
      name: 'briefing.docx',
      url: 'https://cdn.discordapp.com/attachments/a/b/briefing.docx',
      contentType: 'application/octet-stream',
      size: 128,
    })).toEqual(expect.objectContaining({
      id: 'att-docx',
      name: 'briefing.docx',
      contentType: DOCX_CONTENT_TYPE,
    }));
  });

  it('saves DOCX originals and parsed sidecars for prompt context', async () => {
    const personalFilesDir = mkdtempSync(join(tmpdir(), 'psfn-discord-docx-'));
    const originalFetch = globalThis.fetch;
    const docx = buildDocx(['Office briefing', 'DOCX text enters prompt safely']);
    const fetchMock = vi.fn(async () => new Response(docx, {
      headers: { 'content-type': DOCX_CONTENT_TYPE },
    }));
    vi.stubGlobal('fetch', fetchMock);

    try {
      const summary = await ingestDocumentAttachments([{
        id: 'att-docx',
        name: 'briefing.docx',
        url: 'https://cdn.discordapp.com/attachments/a/b/briefing.docx',
        contentType: DOCX_CONTENT_TYPE,
        declaredContentType: DOCX_CONTENT_TYPE,
        sizeBytes: docx.byteLength,
      }], {
        channel: 'discord' as const,
        fetchResource: fetchResourceUsing(fetchMock as typeof fetch),
        personalFilesDir,
        channelId: 'discord-channel',
        messageId: 'message-docx',
        authorId: 'user-1',
        createdAt: new Date('2026-06-29T12:00:00.000Z'),
      });

      expect(summary.quarantined).toHaveLength(0);
      expect(summary.failures).toHaveLength(0);
      expect(summary.results).toHaveLength(1);
      const result = summary.results[0]!;
      expect(result.parsedText).toContain('Office briefing');
      expect(result.parsedText).toContain('DOCX text enters prompt safely');
      expect(result.truncatedForPrompt).toBe(false);
      expect(result.attachment.localPath).toContain(join(personalFilesDir, 'downloads', 'discord', '2026-06-29'));
      const localPath = result.attachment.localPath!;
      expect(readFileSync(localPath)).toEqual(docx);
      expect(result.parsedTextPath).toBe(`${localPath}.parsed.txt`);
      expect(readFileSync(result.parsedTextPath, 'utf8')).toContain('DOCX text enters prompt safely');

      const promptText = appendDocumentIngestToContent('please inspect this', summary);
      expect(promptText).toContain('[Attached file: briefing.docx]');
      expect(promptText).toContain('Office briefing');
      expect(promptText).toContain('DOCX text enters prompt safely');
    } finally {
      vi.stubGlobal('fetch', originalFetch);
      rmSync(personalFilesDir, { recursive: true, force: true });
    }
  });

  it('allows clean DOCX containers through quarantine inspection', () => {
    const decision = classifyAttachmentQuarantineRisk({
      name: 'briefing.docx',
      contentType: DOCX_CONTENT_TYPE,
      declaredContentType: DOCX_CONTENT_TYPE,
      bytes: buildDocx(['Clean Office text']),
    });

    expect(decision.quarantined).toBe(false);
    expect(decision.sniffedContentType).toBe(DOCX_CONTENT_TYPE);
  });

  // ── Sprint-10 6ny2: inbound attachment downloads are SSRF-guarded ──
  it('refuses attachment downloads from internal addresses', async () => {
    const personalFilesDir = mkdtempSync(join(tmpdir(), 'psfn-discord-ssrf-'));
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn(async () => new Response('should never be fetched', {
      headers: { 'content-type': 'text/plain' },
    }));
    vi.stubGlobal('fetch', fetchMock);

    try {
      const summary = await ingestDocumentAttachments([{
        id: 'att-internal',
        name: 'notes.txt',
        url: 'https://192.168.1.10/notes.txt',
        contentType: 'text/plain',
        declaredContentType: 'text/plain',
        sizeBytes: 24,
      }], {
        channel: 'discord' as const,
        fetchResource: fetchRemoteResource,
        personalFilesDir,
        channelId: 'discord-channel',
        messageId: 'message-ssrf',
        authorId: 'user-1',
        createdAt: new Date('2026-06-29T12:00:00.000Z'),
      });

      expect(summary.results).toHaveLength(0);
      expect(summary.quarantined).toHaveLength(0);
      expect(summary.failures).toHaveLength(1);
      expect(summary.failures[0]!.reason).toMatch(/blocked/);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.stubGlobal('fetch', originalFetch);
      rmSync(personalFilesDir, { recursive: true, force: true });
    }
  });

  it('quarantines shebang scripts and withholds the body from prompt context', async () => {
    const personalFilesDir = mkdtempSync(join(tmpdir(), 'psfn-discord-quarantine-'));
    const originalFetch = globalThis.fetch;
    const script = '#!/bin/sh\necho SHOULD_NOT_ENTER_PROMPT\n';
    const fetchMock = vi.fn(async () => new Response(script, {
      headers: { 'content-type': 'text/plain' },
    }));
    vi.stubGlobal('fetch', fetchMock);

    try {
      const summary = await ingestDocumentAttachments([{
        id: 'att-script',
        name: 'notes.txt',
        url: 'https://cdn.discordapp.com/attachments/a/b/notes.txt',
        contentType: 'text/plain',
        declaredContentType: 'text/plain',
        sizeBytes: script.length,
      }], {
        channel: 'discord' as const,
        fetchResource: fetchResourceUsing(fetchMock as typeof fetch),
        personalFilesDir,
        channelId: 'discord-channel',
        messageId: 'message-1',
        authorId: 'user-1',
        createdAt: new Date('2026-06-29T12:00:00.000Z'),
      });

      expect(summary.results).toHaveLength(0);
      expect(summary.failures).toHaveLength(0);
      expect(summary.quarantined).toHaveLength(1);
      const quarantined = summary.quarantined[0]!;
      expect(quarantined.status).toBe('quarantined_pending_review');
      expect(quarantined.reasons).toEqual(expect.arrayContaining([
        'shebang',
        'mime_sniff_mismatch:declared=text/plain;sniffed=text/x-shellscript',
      ]));
      expect(quarantined.quarantinePath).toContain(join(personalFilesDir, 'downloads', 'quarantine', 'discord'));
      expect(existsSync(quarantined.quarantinePath)).toBe(true);
      expect(readFileSync(quarantined.quarantinePath, 'utf8')).toBe(script);

      const metadata = JSON.parse(readFileSync(quarantined.metadataPath, 'utf8')) as {
        status: string;
        review: { status: string };
        reasons: string[];
      };
      expect(metadata.status).toBe('quarantined_pending_review');
      expect(metadata.review.status).toBe('quarantined_pending_review');
      expect(metadata.reasons).toContain('shebang');

      const promptText = appendDocumentIngestToContent('please inspect this', summary);
      expect(promptText).toContain('[Attached file quarantined: notes.txt]');
      expect(promptText).toContain(`SHA-256: ${quarantined.sha256}`);
      expect(promptText).toContain('Quarantine reasons:');
      expect(promptText).not.toContain('SHOULD_NOT_ENTER_PROMPT');
      expect(promptText).not.toContain(quarantined.quarantinePath);
    } finally {
      vi.stubGlobal('fetch', originalFetch);
      rmSync(personalFilesDir, { recursive: true, force: true });
    }
  });

  it('detects extension spoofing and MIME/sniff mismatch before parsing', () => {
    const decision = classifyAttachmentQuarantineRisk({
      name: 'release-notes.md',
      contentType: 'text/markdown',
      declaredContentType: 'text/markdown',
      bytes: buildZip({
        'scripts/install.sh': '#!/bin/sh\nexit 0\n',
      }),
    });

    expect(decision.quarantined).toBe(true);
    expect(decision.sniffedContentType).toBe('application/zip');
    expect(decision.reasons).toEqual(expect.arrayContaining([
      'archive_signature:application/zip',
      'extension_sniff_mismatch:expected=text/markdown;sniffed=application/zip',
      'mime_sniff_mismatch:declared=text/markdown;sniffed=application/zip',
    ]));
    expect(decision.reasons.some(reason => reason.includes('archive_contains_risky_entry:scripts/install.sh'))).toBe(true);
  });

  it('allows Discord image subtype disagreements when extension and bytes are still images', () => {
    const decision = classifyAttachmentQuarantineRisk({
      name: 'image.png',
      contentType: 'image/webp',
      declaredContentType: 'image/webp',
      bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    });

    expect(decision.quarantined).toBe(false);
    expect(decision.sniffedContentType).toBe('image/png');
    expect(decision.reasons).toEqual([]);
  });

  it.each([
    {
      name: 'image.webp',
      contentType: 'image/webp',
      bytes: Buffer.from('RIFF\x00\x00\x00\x00WEBP', 'binary'),
    },
    {
      name: 'image.bmp',
      contentType: 'image/bmp',
      bytes: Buffer.from('BM', 'ascii'),
    },
    {
      name: 'image.tiff',
      contentType: 'image/tiff',
      bytes: Buffer.from([0x49, 0x49, 0x2a, 0x00]),
    },
  ])('uses the shared raster signature classifier for $contentType', ({
    name,
    contentType,
    bytes,
  }) => {
    const decision = classifyAttachmentQuarantineRisk({
      name,
      contentType,
      declaredContentType: contentType,
      bytes,
    });

    expect(decision.quarantined).toBe(false);
    expect(decision.sniffedContentType).toBe(contentType);
    expect(decision.reasons).toEqual([]);
  });

  it('allows metadata-only image subtype disagreements before byte sniffing', () => {
    const decision = classifyAttachmentQuarantineRisk({
      name: 'image.png',
      contentType: 'image/webp',
      declaredContentType: 'image/webp',
    });

    expect(decision.quarantined).toBe(false);
    expect(decision.reasons).toEqual([]);
  });

  it('detects archives containing skill and plugin manifests', () => {
    const decision = classifyAttachmentQuarantineRisk({
      name: 'bundle.zip',
      contentType: 'application/zip',
      declaredContentType: 'application/zip',
      bytes: buildZip({
        'skills/ops/SKILL.md': '# Ops skill\n',
        '.codex-plugin/plugin.json': '{"name":"demo","version":"0.1.0"}\n',
      }),
    });

    expect(decision.quarantined).toBe(true);
    expect(decision.reasons).toEqual(expect.arrayContaining([
      'archive_extension:.zip',
      'archive_mime:application/zip',
      'archive_signature:application/zip',
    ]));
    expect(decision.reasons.some(reason => reason.includes('skills/ops/SKILL.md(skill_manifest_name)'))).toBe(true);
    expect(decision.reasons.some(reason => reason.includes('.codex-plugin/plugin.json(plugin_manifest_name)'))).toBe(true);
  });

  it('terminates and flags tar archives whose headers declare a negative entry size', () => {
    // A -512 octal size makes the naive scan offset stall in place; the
    // classifier must finish and treat the archive as malformed.
    const block = new Uint8Array(512);
    const encoder = new TextEncoder();
    block.set(encoder.encode('-0001000\0'), 124);
    block.set(encoder.encode('ustar'), 257);

    const decision = classifyAttachmentQuarantineRisk({
      name: 'data.tar',
      contentType: 'application/x-tar',
      declaredContentType: 'application/x-tar',
      bytes: block,
    });

    expect(decision.quarantined).toBe(true);
    expect(decision.sniffedContentType).toBe('application/x-tar');
    expect(decision.reasons).toEqual(expect.arrayContaining([
      'archive_signature:application/x-tar',
      'archive_malformed_entry:negative_tar_size',
    ]));
  });

  it('stops enumerating tar entries at the first negative-size header', () => {
    const encoder = new TextEncoder();
    const block = new Uint8Array(1024);
    block.set(encoder.encode('notes/readme.txt'), 0);
    block.set(encoder.encode('-7777777\0'), 124);
    block.set(encoder.encode('ustar'), 257);
    // An entry after the malformed header must not be trusted or reported.
    block.set(encoder.encode('payload.sh'), 512);
    block.set(encoder.encode('00000001\0'), 512 + 124);
    block.set(encoder.encode('ustar'), 512 + 257);

    const decision = classifyAttachmentQuarantineRisk({
      name: 'data.tar',
      contentType: 'application/x-tar',
      declaredContentType: 'application/x-tar',
      bytes: block,
    });

    expect(decision.quarantined).toBe(true);
    expect(decision.reasons).toContain('archive_malformed_entry:negative_tar_size');
    expect(decision.reasons.some(reason => reason.includes('payload.sh'))).toBe(false);
  });

  it('quarantines macro-enabled Office containers and withholds parsed body text', async () => {
    const personalFilesDir = mkdtempSync(join(tmpdir(), 'psfn-discord-docm-quarantine-'));
    const originalFetch = globalThis.fetch;
    const docm = buildDocx(['MACRO_BODY_SHOULD_NOT_ENTER_PROMPT'], {
      macroEnabled: true,
      extraEntries: {
        'word/vbaProject.bin': Buffer.from([0, 1, 2, 3]),
      },
    });
    const fetchMock = vi.fn(async () => new Response(docm, {
      headers: { 'content-type': DOCM_CONTENT_TYPE },
    }));
    vi.stubGlobal('fetch', fetchMock);

    try {
      const summary = await ingestDocumentAttachments([{
        id: 'att-docm',
        name: 'macro.docm',
        url: 'https://cdn.discordapp.com/attachments/a/b/macro.docm',
        contentType: DOCM_CONTENT_TYPE,
        declaredContentType: DOCM_CONTENT_TYPE,
        sizeBytes: docm.byteLength,
      }], {
        channel: 'discord' as const,
        fetchResource: fetchResourceUsing(fetchMock as typeof fetch),
        personalFilesDir,
        channelId: 'discord-channel',
        messageId: 'message-docm',
        authorId: 'user-1',
        createdAt: new Date('2026-06-29T12:00:00.000Z'),
      });

      expect(summary.results).toHaveLength(0);
      expect(summary.failures).toHaveLength(0);
      expect(summary.quarantined).toHaveLength(1);
      const quarantined = summary.quarantined[0]!;
      expect(quarantined.sniffedContentType).toBe(DOCM_CONTENT_TYPE);
      expect(quarantined.reasons).toEqual(expect.arrayContaining([
        'office_macro_enabled',
        'office_macro_entry:word/vbaProject.bin',
        'office_macro_or_legacy_extension:.docm',
        `office_macro_or_legacy_mime:${DOCM_CONTENT_TYPE}`,
      ]));
      expect(quarantined.reasons).not.toContain('archive_signature:application/zip');
      expect(existsSync(quarantined.quarantinePath)).toBe(true);

      await expect(parseDocumentBytes(docm, DOCX_CONTENT_TYPE)).rejects.toThrow(
        'unsupported or unsafe Office document container',
      );
      const promptText = appendDocumentIngestToContent('please inspect this', summary);
      expect(promptText).toContain('[Attached file quarantined: macro.docm]');
      expect(promptText).not.toContain('MACRO_BODY_SHOULD_NOT_ENTER_PROMPT');
      expect(promptText).not.toContain(quarantined.quarantinePath);
    } finally {
      vi.stubGlobal('fetch', originalFetch);
      rmSync(personalFilesDir, { recursive: true, force: true });
    }
  });

  it('detects plugin manifest content and executable mode bits', () => {
    const pluginDecision = classifyAttachmentQuarantineRisk({
      name: 'plugin.json',
      contentType: 'application/json',
      declaredContentType: 'application/json',
      bytes: Buffer.from(JSON.stringify({
        name: 'demo-plugin',
        version: '0.1.0',
        skills: './skills',
        interface: { displayName: 'Demo' },
      })),
    });
    expect(pluginDecision.quarantined).toBe(true);
    expect(pluginDecision.reasons).toEqual(expect.arrayContaining([
      'plugin_manifest_name',
      'plugin_manifest_content',
    ]));

    const executableDecision = classifyAttachmentQuarantineRisk({
      name: 'README.txt',
      contentType: 'text/plain',
      declaredContentType: 'text/plain',
      bytes: Buffer.from('plain text\n'),
      mode: 0o755,
    });
    expect(executableDecision.quarantined).toBe(true);
    expect(executableDecision.reasons).toContain('executable_mode_bits');
  });

  // ── zet.7: owner-file backed ingest caps ──
  describe('document ingest limits (zet.7 settings wiring)', () => {
    it('resolves operator settings and preserves compiled defaults exactly', () => {
      const resolved = resolveDocumentIngestLimits({
        documentIngestMaxBytes: 1_048_576,
        documentIngestTextMaxBytes: 65_536,
        documentIngestPromptChars: 5_000,
        documentIngestSidecarChars: 50_000,
      });
      expect(resolved).toEqual({
        documentMaxBytes: 1_048_576,
        textDocumentMaxBytes: 65_536,
        parsedPromptChars: 5_000,
        parsedSidecarChars: 50_000,
      });

      // Compiled defaults preserved exactly when unset.
      expect(resolveDocumentIngestLimits()).toEqual({
        documentMaxBytes: 16 * 1024 * 1024,
        textDocumentMaxBytes: 4 * 1024 * 1024,
        parsedPromptChars: 24_000,
        parsedSidecarChars: 240_000,
      });
    });

    it('enforces an operator-lowered byte cap at ingest (wiring proof)', async () => {
      const personalFilesDir = mkdtempSync(join(tmpdir(), 'psfn-ingest-limits-'));
      try {
        const text = Buffer.from('short but over the tiny operator cap', 'utf8');
        const summary = await ingestDocumentAttachments([{
          id: 'att-capped',
          name: 'notes.txt',
          url: 'https://cdn.discordapp.com/attachments/a/b/notes.txt',
          contentType: 'text/plain',
          declaredContentType: 'text/plain',
          sizeBytes: text.byteLength,
          bytes: text,
        }], {
          channel: 'discord' as const,
          personalFilesDir,
          channelId: 'discord-channel',
          messageId: 'message-capped',
          authorId: 'user-1',
          createdAt: new Date('2026-06-29T12:00:00.000Z'),
          limits: resolveDocumentIngestLimits({
            documentIngestMaxBytes: 8_192,
            documentIngestTextMaxBytes: 16,
          }),
        });

        expect(summary.results).toHaveLength(0);
        expect(summary.failures).toHaveLength(1);
        expect(summary.failures[0]!.reason).toContain('max 16');
      } finally {
        rmSync(personalFilesDir, { recursive: true, force: true });
      }
    });

    it('applies an operator-lowered prompt char cap to parsed text (wiring proof)', async () => {
      const personalFilesDir = mkdtempSync(join(tmpdir(), 'psfn-ingest-prompt-cap-'));
      try {
        const text = Buffer.from(`long parsed body ${'x'.repeat(200)}`, 'utf8');
        const summary = await ingestDocumentAttachments([{
          id: 'att-prompt-cap',
          name: 'notes.txt',
          url: 'https://cdn.discordapp.com/attachments/a/b/notes.txt',
          contentType: 'text/plain',
          declaredContentType: 'text/plain',
          sizeBytes: text.byteLength,
          bytes: text,
        }], {
          channel: 'discord' as const,
          personalFilesDir,
          channelId: 'discord-channel',
          messageId: 'message-prompt-cap',
          authorId: 'user-1',
          createdAt: new Date('2026-06-29T12:00:00.000Z'),
          limits: resolveDocumentIngestLimits({ documentIngestPromptChars: 32 }),
        });

        expect(summary.failures).toHaveLength(0);
        expect(summary.results).toHaveLength(1);
        expect(summary.results[0]!.truncatedForPrompt).toBe(true);
        expect(summary.results[0]!.promptText).toContain('[Parsed attachment truncated for prompt');
      } finally {
        rmSync(personalFilesDir, { recursive: true, force: true });
      }
    });
  });
});
