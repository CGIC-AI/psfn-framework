import { SaxesParser } from 'saxes';
import { readZipEntryData, type ZipEntry } from './zip-container.js';

type Elements = {
  open?(tag: string, attributes: Record<string, string>): void;
  text?(tag: string, text: string): void;
  close?(tag: string): void;
};

/** Stream the XML. No document tree, DTDs, formula evaluation, or external resources. */
function walk(xml: string, elements: Elements): void {
  const stack: string[] = [];
  const parser = new SaxesParser();
  parser.on('doctype', () => { throw new Error('Office XML must not have a DTD'); });
  parser.on('opentag', tag => {
    if (stack.length >= 128) throw new Error('Office XML is too deeply nested');
    const name = tag.name.split(':').at(-1)!;
    stack.push(name);
    elements.open?.(name, tag.attributes);
  });
  const text = (part: string): void => { elements.text?.(stack.at(-1) ?? '', part); };
  parser.on('text', text);
  parser.on('cdata', text);
  parser.on('closetag', () => { elements.close?.(stack.pop()!); });
  parser.write(xml).close();
}

function sharedStrings(xml: string): string[] {
  const strings: string[] = [];
  let item = '';
  walk(xml, {
    text(tag, part) { if (tag === 't') item += part; },
    close(tag) { if (tag === 'si') { strings.push(item); item = ''; } },
  });
  return strings;
}

/** Keep cell addresses so missing cells do not move a value under another heading. */
function sheet(xml: string, strings: readonly string[], append: (text: string) => void): void {
  let cell: { type?: string; address?: string; value: string } | undefined;
  walk(xml, {
    open(tag, attrs) {
      if (tag === 'c') cell = { type: attrs.t, address: attrs.r, value: '' };
    },
    text(tag, part) {
      if (cell && (tag === 'v' || (cell.type === 'inlineStr' && tag === 't'))) cell.value += part;
    },
    close(tag) {
      if (tag === 'row') append('\n');
      if (tag !== 'c' || !cell) return;
      const { type, address, value } = cell;
      cell = undefined;
      if (!value) return;
      const content = type === 's' ? strings[Number(value)] : type === 'b' ? (value === '1' ? 'TRUE' : 'FALSE') : value;
      if (content === undefined) throw new Error('Unknown Excel shared string');
      if (address) append(address + '=');
      append(content);
      append('\t');
    },
  });
}

/** Follow only numbered local worksheet and slide entries, in the user's page order. */
export function readOfficePages(
  bytes: Uint8Array, entries: readonly ZipEntry[], kind: 'xlsx' | 'pptx', xmlBytes: number, enoughChars: number,
): { text: string; cutOff: boolean } {
  const parts = new Map(entries.map(entry => [entry.name.toLowerCase(), entry]));
  let remaining = xmlBytes;
  function read(path: string): string {
    const entry = parts.get(path);
    if (!entry) throw new Error('Missing Office document part');
    const data = readZipEntryData({ bytes, entry, maxUncompressedBytes: remaining });
    remaining -= data.length;
    return new TextDecoder('utf-8', { fatal: true }).decode(data);
  }
  const workbook = kind === 'xlsx';
  const root = workbook ? 'xl/' : 'ppt/';
  const main = workbook ? 'workbook.xml' : 'presentation.xml';
  const allowed = workbook ? /^xl\/worksheets\/sheet\d+\.xml$/u : /^ppt\/slides\/slide\d+\.xml$/u;
  const pages = new Map<string, string>();
  const links = root + '_rels/' + main + '.rels';
  if (parts.has(links)) {
    walk(read(links), { open(tag, { Id, Target, TargetMode }) {
      if (tag !== 'Relationship' || !Target || !Id || (TargetMode && TargetMode !== 'Internal')) return;
      const name = (Target.startsWith('/') ? Target.slice(1) : root + Target).toLowerCase();
      if (allowed.test(name)) pages.set(Id, name);
    } });
  }
  const list: Array<{ name: string; title?: string }> = [];
  let references = false;
  walk(read(root + main), { open(tag, attrs) {
    if (tag !== (workbook ? 'sheet' : 'sldId')) return;
    references = true;
    const name = pages.get(attrs['r:id'] ?? '');
    if (name && (!attrs.state || attrs.state === 'visible')) list.push({ name, title: attrs.name });
  } });
  if (!references) {
    const numbered = [...parts.keys()].filter(name => allowed.test(name));
    const number = (name: string): number => Number(name.match(/\d+/u)?.[0]);
    for (const name of numbered.sort((a, b) => number(a) - number(b))) list.push({ name });
  }
  if (!list.length) throw new Error('No readable Office pages');
  const strings = workbook && parts.has('xl/sharedstrings.xml') ? sharedStrings(read('xl/sharedstrings.xml')) : [];
  // Referencing a single shared string many times can expand well beyond the XML itself.
  const full = new Error('Office text complete');
  const room = Math.min(enoughChars, xmlBytes);
  let text = '';
  function append(value: string): void {
    if (text.length + value.length > room) {
      text += value.slice(0, room - text.length);
      throw full;
    }
    text += value;
  }
  try {
    for (const [index, page] of list.entries()) {
      const xml = read(page.name);
      append('\n' + (workbook ? 'Sheet ' : 'Slide ') + (page.title || index + 1) + '\n');
      if (workbook) sheet(xml, strings, append);
      else walk(xml, {
        text(tag, value) { if (tag === 't') append(value); },
        close(tag) { if (tag === 'p' || tag === 'br') append('\n'); },
      });
    }
    return { text, cutOff: false };
  } catch (error) {
    if (error !== full) throw error;
    return { text, cutOff: true };
  }
}
