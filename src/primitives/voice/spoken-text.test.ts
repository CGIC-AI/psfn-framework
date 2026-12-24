import { describe, expect, it } from 'vitest';
import { spokenText } from './spoken-text.js';

describe('spokenText', () => {
  it.each([
    ['plain words stay as they are', 'It costs 3.50, I think. Really?', 'It costs 3.50, I think. Really?'],
    ['bold, underscored, struck and inline code words', 'A **very** __big__ _old_ ~~red~~ `kettle`.', 'A very big old red kettle.'],
    ['headings, quotes and rules', '# Today\n> We walk.\n---\nThen tea.', 'Today\nWe walk.\n\nThen tea.'],
    ['bullets, tasks and numbers', '- tea\n* milk\n- [x] bread\n1. Boil water\n2) Pour', 'tea\nmilk\nbread\n1, Boil water\n2, Pour'],
    ['tables', '| Tea | 3 |\n|---|:-:|\n| Milk | 1 |', 'Tea, 3\n\nMilk, 1'],
    ['tags', 'One<br/>two <b>three</b>, and 2 < 3 > 1.', 'One two three, and 2 < 3 > 1.'],
    ['escaped signs', 'Five \\* two and \\_so\\_ on.', 'Five * two and _so_ on.'],
    ['names with underscores and products', 'Set max_frame_bytes to 5 * 3.', 'Set max_frame_bytes to 5 * 3.'],
  ])('reads %s', (_name, written, spoken) => {
    expect(spokenText(written)).toBe(spoken);
  });

  it.each([
    ['fenced', 'Try this:\n```ts\nconst a = "x";\n```\nDone.', 'Try this:\n\nDone.'],
    ['fenced with tildes', 'Try this:\n~~~\nrm\n~~~\nDone.', 'Try this:\n\nDone.'],
    ['never closed', 'Try this:\n```\nconst a = 1;', 'Try this:'],
  ])('leaves out a code block that is %s', (_name, written, spoken) => {
    expect(spokenText(written)).toBe(spoken);
  });

  it.each([
    ['See https://example.test/x?y=1, it is good.', 'See, it is good.'],
    ['Read it here: https://example.test/a.', 'Read it here.'],
    ['It is there (www.example.test/a) and <https://example.test>.', 'It is there and.'],
    ['Read [the letter](https://example.test/a_(b)) now.', 'Read the letter now.'],
    ['![a cat](https://example.test/cat.png "Cat") Look at her.', 'Look at her.'],
    ['[https://example.test](https://example.test)', ''],
  ])('names what a link says and never its address: %s', (written, spoken) => {
    expect(spokenText(written)).toBe(spoken);
  });

  it.each([
    ['*smiles softly* Good morning.', 'Good morning.'],
    ['Good morning. *waves*', 'Good morning.'],
    ['*smiles* *leans closer* Hello there.', 'Hello there.'],
    ['I missed you *hugs you tightly* so much.', 'I missed you so much.'],
    ['Good.\n\n*She looks out of the window\nand hums.*\n\nWhere were we?', 'Good.\n\nWhere were we?'],
    [`*She ${'walks on and on '.repeat(40)}home.* There you are.`, 'There you are.'],
    ['*笑う* こんにちは。元気？はい', 'こんにちは。\n元気？\nはい'],
  ])('leaves out what she does: %s', (written, spoken) => {
    expect(spokenText(written)).toBe(spoken);
  });

  it.each([
    ['Do *not* touch it.', 'Do not touch it.'],
    ['*Never* do that again.', 'Never do that again.'],
    ['I said *no*.', 'I said no.'],
    ['Have you read *The Quiet Garden* yet?', 'Have you read The Quiet Garden yet?'],
    ['Un*believ*able, and one * alone.', 'Unbelievable, and one * alone.'],
  ])('keeps a stressed word, which can turn a sentence around: %s', (written, spoken) => {
    expect(spokenText(written)).toBe(spoken);
  });

  it.each([
    ['Hi 👋🏽 there 👨‍👩‍👧!', 'Hi there!'],
    ['To Lisbon 🇵🇹 at 1️⃣0️⃣ ❤️', 'To Lisbon at 10'],
    ['🎉🎉', ''],
    ['', ''],
    ['\n \n', ''],
  ])('says no emoji: %j', (written, spoken) => {
    expect(spokenText(written)).toBe(spoken);
  });

  it.each([
    ...['*', '* a', '[', '](', '`', '<a ', '_a', '| ', '~~', '\\', '![', '**a ', 'a*b '],
    ...['.', ',', ':', '!?', 'a.', ' ,', '```\n'],
  ])('is done at once with a long row of %j', piece => {
    const text = `So ${piece.repeat(20_000 / piece.length)}`;
    const started = performance.now();
    spokenText(text);
    expect(performance.now() - started).toBeLessThan(300);
  });
});
