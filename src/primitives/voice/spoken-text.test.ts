import { describe, expect, it } from 'vitest';
import { createSpokenTextStream, spokenText, unsaidText } from './spoken-text.js';

/** What she does while she talks, wherever it stands. */
const ACTIONS: Array<[written: string, spoken: string]> = [
  ['*smiles softly* Good morning.', 'Good morning.'],
  ['Good morning. *waves*', 'Good morning.'],
  ['*smiles* *leans closer* Hello there.', 'Hello there.'],
  ['Good.\n\n*She looks out of the window\nand hums.*\n\nWhere were we?', 'Good.\n\nWhere were we?'],
  [`*She ${'walks on and on '.repeat(40)}home.* There you are.`, 'There you are.'],
  ['*笑う* こんにちは。元気？はい', 'こんにちは。\n元気？\nはい'],
  // Before a sentence that goes on in small letters.
  ['*coughs* sorry.', 'sorry.'],
  ['*claps* yes!', 'yes!'],
  ['*blushing* you did not.', 'you did not.'],
  ['*hug* come here.', 'come here.'],
  ['*rolls her eyes* sure.', 'sure.'],
  ['*Tilts her head* hm, what is that?', 'hm, what is that?'],
  ['*Tilting her head* hm, what is that?', 'hm, what is that?'],
  ['*Smiles softly* you know that is not true.', 'you know that is not true.'],
  ['*Laughs and shakes her head.* You are silly.', 'You are silly.'],
  ['I see. *leans back, pleased with herself* so we go at nine.', 'I see. so we go at nine.'],
  ['*rolls eyes* sure, whatever.', 'sure, whatever.'],
  ['*Soft laugh* you are right.', 'you are right.'],
  ['*Falls asleep on your shoulder.* Good night.', 'Good night.'],
  // In the middle of what she says.
  ['Oh *giggles* you did not.', 'Oh you did not.'],
  ['Oh *grin* you did not.', 'Oh you did not.'],
  ['Hey! *Giggles!* that tickles.', 'Hey! that tickles.'],
  ['Hello *smiles*, how are you?', 'Hello, how are you?'],
  ['Fine, *huffs* have it your way.', 'Fine, have it your way.'],
  ['Wait... *thinks* ... yes.', 'Wait...... yes.'],
  ['It was — *laughs* — a long day.', 'It was — — a long day.'],
  ['I missed you *purrs*, so much.', 'I missed you, so much.'],
  ['I missed you *hugs you tightly* so much.', 'I missed you so much.'],
  ['So I made tea *holds up the cup* and thought of you.', 'So I made tea and thought of you.'],
  ['Yes, *smiles* of course.', 'Yes, of course.'],
  ['that is so funny *laughs* i love it', 'that is so funny i love it'],
  ['Oh *in a whisper* come here.', 'Oh come here.'],
  ['ok, *gets up* i am awake.', 'ok, i am awake.'],
  ['I guess... *wags tail* maybe.', 'I guess... maybe.'],
  ['So I made tea *pours you a cup* and sat down.', 'So I made tea and sat down.'],
  ['You are not alone *gives you a hug* and never were.', 'You are not alone and never were.'],
  ['I am... *barely above a whisper* ...glad you came.', 'I am......glad you came.'],
  ['I was — *her voice catches* — worried.', 'I was — — worried.'],
  ['And you? *he does not look up from the book* I thought so.', 'And you? I thought so.'],
  ['Still here 🤍 *curled up on the sofa, not moving at all* 🤍 Come.', 'Still here Come.'],
  ['Well — *giggle* — maybe.', 'Well — — maybe.'],
  // At the end, in place of a full stop.
  ['That is so sweet of you *blushes*', 'That is so sweet of you'],
  ['I am so tired *rubs her eyes*\nGood night.', 'I am so tired\nGood night.'],
  ['i missed you all day *happy sigh*', 'i missed you all day'],
  ['that sounds nice *leans on your shoulder*', 'that sounds nice'],
  // The words do not tell, but they stand for themselves.
  ['There you are. *ears up, tail going* did you eat?', 'There you are. did you eat?'],
  ['Good night. *a small, sleepy sound* Until tomorrow.', 'Good night. Until tomorrow.'],
  ['Mmm... *a sleepy little laugh, half a yawn* ...stay.', 'Mmm......stay.'],
  ['*Rain. A lamp is on. Nobody speaks.*\n\nThere you are.', 'There you are.'],
  ['I am here.\n\n*breathing.*\n\nStay.', 'I am here.\n\nStay.'],
  ['Did you hear that? *freezes* what was it?', 'Did you hear that? what was it?'],
  ['So I made tea *hands you a cup* and sat down.', 'So I made tea and sat down.'],
  ['Oh *still giggling* you did not.', 'Oh you did not.'],
  ['*opens the door* after you.', 'after you.'],
  ['*Shakes her head* nothing.', 'nothing.'],
  ['*Smiles* that is sweet.', 'that is sweet.'],
  ['See you soon *waves from the window*', 'See you soon'],
  ['*blushing* go away.', 'go away.'],
  ['*hug* no way.', 'no way.'],
  ['*nod* so, what now?', 'so, what now?'],
  ["*hug* don't go.", "don't go."],
  ["*blushing* that's sweet.", "that's sweet."],
  ['*blushing* are you sure?', 'are you sure?'],
  ['*hug* there you are.', 'there you are.'],
  ['*yawning* good morning.', 'good morning.'],
  ['*nod* of course.', 'of course.'],
  ['*hug* miss you.', 'miss you.'],
  ['*giggling* what is that?', 'what is that?'],
  ['I love it *leans on your shoulder* really.', 'I love it really.'],
  ['Guess what *leans in* we won.', 'Guess what we won.'],
  ['ow, my head hurts *rubs her temples*', 'ow, my head hurts'],
  ['That is so sweet *blushes* *waves*', 'That is so sweet'],
  ['- *stretches* Tea first.', 'Tea first.'],
  ['*hugs* everything will be okay.', 'everything will be okay.'],
  ['*Giggles* that tickles!', 'that tickles!'],
  ['*turns off the light* good night.', 'good night.'],
  ['nothing *looks away*', 'nothing'],
  // Before words that go on in small letters without a verb that needs them.
  ['*blushing* not fair.', 'not fair.'],
  ['*yawning* too early for this.', 'too early for this.'],
  ['*humming* almost done with the soup.', 'almost done with the soup.'],
  ['*giggling* not again.', 'not again.'],
  ['*blushing* it was nothing.', 'it was nothing.'],
  // Not an answer, not a longer subject, not an entry.
  ['What does that mean? *tilts her head* Say it again.', 'What does that mean? Say it again.'],
  ['What did they do? *Puts down the cup.* Tell me.', 'What did they do? Tell me.'],
  ['The dress in the window *points at it* is mine.', 'The dress in the window is mine.'],
  ['Why does it matter? *Puts down the cup.* Tell me.', 'Why does it matter? Tell me.'],
  ['What will you do? *Puts down the cup.*', 'What will you do?'],
  ['The rain in this town never stops *sighs*', 'The rain in this town never stops'],
  ['The coffee at this place tastes great *sighs*', 'The coffee at this place tastes great'],
  ['— *leans on your shoulder*\nStay a while.', '—\nStay a while.'],
];

/** What belongs to the sentence. Without it she would say something else, or the opposite. */
const STRESSED: Array<[written: string, spoken: string]> = [
  ['Do *not* touch it.', 'Do not touch it.'],
  ['*Never* do that again.', 'Never do that again.'],
  ['I said *no*.', 'I said no.'],
  ['Have you read *The Quiet Garden* yet?', 'Have you read The Quiet Garden yet?'],
  ['He *laughs* at it, and your *smiles* are mine.', 'He laughs at it, and your smiles are mine.'],
  ['Un*believ*able, and one * alone.', 'Unbelievable, and one * alone.'],
  // Several words.
  ['Please *do not* mix those two.', 'Please do not mix those two.'],
  ['You *must not* open it.', 'You must not open it.'],
  ['I *do not* want that.', 'I do not want that.'],
  ['That is *not true*.', 'That is not true.'],
  ['You are *not alone*.', 'You are not alone.'],
  ['I love you *so much*.', 'I love you so much.'],
  ['I would *never ever* leave you.', 'I would never ever leave you.'],
  ['Take one, *not two*, before you sleep.', 'Take one, not two, before you sleep.'],
  ['Take one — *not two* — before you sleep.', 'Take one — not two — before you sleep.'],
  ['Take one. *not two* Then sleep.', 'Take one. not two Then sleep.'],
  ['Remember: *never on an empty stomach*', 'Remember: never on an empty stomach'],
  ['I read *the quiet garden* yesterday.', 'I read the quiet garden yesterday.'],
  ['Das ist *ganz und gar nicht* deine Schuld.', 'Das ist ganz und gar nicht deine Schuld.'],
  ['We wanted to *keep the old one.* And then it broke.', 'We wanted to keep the old one. And then it broke.'],
  ['So he asks. *How are you today?* Every time.', 'So he asks. How are you today? Every time.'],
  ['Yes. *Never* I promise.', 'Yes. Never I promise.'],
  ['*yes* I do.', 'yes I do.'],
  ['Is it over? *done.* Sleep now.', 'Is it over? done. Sleep now.'],
  ['*That is all true*. And there is more.', 'That is all true. And there is more.'],
  ['You ask where I am.\n\n*here.*', 'You ask where I am.\n\nhere.'],
  ['*Always.*', 'Always.'],
  ['It was... *perfect*', 'It was... perfect'],
  ['行こう。 *行かない* はい。', '行こう。 行かない はい。'],
  // Between pauses, but somebody says them, or the sentence goes on with them.
  ['Come in... *i missed you* ...so much.', 'Come in... i missed you...so much.'],
  ['Stay — *you silly thing* — a while.', 'Stay — you silly thing — a while.'],
  ['She told me... *do not open it* ...twice.', 'She told me... do not open it...twice.'],
  ['That was... *the best day* of my life.', 'That was... the best day of my life.'],
  ['All I want is a... *hug*... please.', 'All I want is a... hug... please.'],
  // Words that are an action elsewhere.
  ['She never *cries*.', 'She never cries.'],
  ['She always *smiles* at you.', 'She always smiles at you.'],
  ['She always *smiles softly* at you.', 'She always smiles softly at you.'],
  ['Sending you *hugs* and *kisses*.', 'Sending you hugs and kisses.'],
  ['*Hugs* and *kisses* to you both.', 'Hugs and kisses to you both.'],
  ['Big *hugs* for you tonight.', 'Big hugs for you tonight.'],
  ['I brought three things: *hugs*, *kisses* and a letter.', 'I brought three things: hugs, kisses and a letter.'],
  ['Grief comes in *waves*.', 'Grief comes in waves.'],
  ['*Waves* of it, day after day.', 'Waves of it, day after day.'],
  ['Nobody *laughs* at you here.', 'Nobody laughs at you here.'],
  ['None of you *cries* alone.', 'None of you cries alone.'],
  ['None of you *smiles softly* at him.', 'None of you smiles softly at him.'],
  ['Emma *smiles* when you call.', 'Emma smiles when you call.'],
  ['She listens, *thinks* and talks.', 'She listens, thinks and talks.'],
  ['Everybody *blushes*', 'Everybody blushes'],
  ['Your dog *whimpers* because he misses you.', 'Your dog whimpers because he misses you.'],
  ['Your dog *tilts his head* when he hears you.', 'Your dog tilts his head when he hears you.'],
  ['Tu *cries* trop fort.', 'Tu cries trop fort.'],
  ['You had me *laughing* so hard.', 'You had me laughing so hard.'],
  ['*Crying* is allowed.', 'Crying is allowed.'],
  // The sentence begins with them.
  ['*Crying* never made anybody weak.', 'Crying never made anybody weak.'],
  ['*Holding you* always helps.', 'Holding you always helps.'],
  ['Please *hug* everyone there.', 'Please hug everyone there.'],
  ['Thanks, *hugs* always help.', 'Thanks, hugs always help.'],
  ['Yes. *Opens the door* but not the gate.', 'Yes. Opens the door but not the gate.'],
  ['*Takes a week* to heal.', 'Takes a week to heal.'],
  // They are a sentence of their own.
  ['*Breathe.* You are safe.', 'Breathe. You are safe.'],
  ['Yes. *Covers the damage.* Not the theft.', 'Yes. Covers the damage. Not the theft.'],
  ['*Looks like rain.* Take a coat.', 'Looks like rain. Take a coat.'],
  ['My favourite film? *Amélie*', 'My favourite film? Amélie'],
  // The entries of a list.
  ['I read two:\n- *Emma*\n- *Dune*', 'I read two:\nEmma\nDune'],
  ['Buy:\n- *two eggs*\n- *no milk*', 'Buy:\ntwo eggs\nno milk'],
  ['- *Take it at night.*\n- *Do not take two.*', 'Take it at night.\nDo not take two.'],
  ['1. *Opens the door.*\n2. *Closes the gate.*', '1, Opens the door.\n2, Closes the gate.'],
  ['So how long? *takes a while* but it works.', 'So how long? takes a while but it works.'],
  ['I missed your *soft laugh* so much.', 'I missed your soft laugh so much.'],
  ['The baby? *Sleeps.* Do not wake him.', 'The baby? Sleeps. Do not wake him.'],
  ['Careful. *hands shake* when it is cold.', 'Careful. hands shake when it is cold.'],
  ['I brought tea, cake and warm *hugs*', 'I brought tea, cake and warm hugs'],
  ['*Hugging* you never gets old.', 'Hugging you never gets old.'],
  ['Everything *turns red* in autumn.', 'Everything turns red in autumn.'],
  ['- *Opens the door*, not the gate.', 'Opens the door, not the gate.'],
  ['- *two eggs* Not three.', 'two eggs Not three.'],
  // The sentence has no verb without them.
  ['Drinking on that *puts you in hospital* fast.', 'Drinking on that puts you in hospital fast.'],
  ['If a child in your care *swallows a battery* call at once.', 'If a child in your care swallows a battery call at once.'],
  ['If someone next to you *faints* lay them flat.', 'If someone next to you faints lay them flat.'],
  ['The gas *takes your breath away* before you smell it.', 'The gas takes your breath away before you smell it.'],
  ['The girl next door *waves* you over.', 'The girl next door waves you over.'],
  ['Does it work? *shuts down* when it gets too hot.', 'Does it work? shuts down when it gets too hot.'],
  ['Please, *hands away from the blade.* It is sharp.', 'Please, hands away from the blade. It is sharp.'],
  ['Yes, *her lips are blue.* Call them.', 'Yes, her lips are blue. Call them.'],
  ['I love *soft laughter* in the evening.', 'I love soft laughter in the evening.'],
  // After a longer subject, and in an answer.
  ['The nurse on duty *checks your pulse* twice a day.', 'The nurse on duty checks your pulse twice a day.'],
  ['The man at the gate *checks your bag* before you go in.', 'The man at the gate checks your bag before you go in.'],
  ['What does the strip do? *Turns red.*', 'What does the strip do? Turns red.'],
  ['What will the paint do? *Closes the gaps.* Clever, no?', 'What will the paint do? Closes the gaps. Clever, no?'],
  // A word in -ing that is the sentence.
  ['*crying* helps sometimes.', 'crying helps sometimes.'],
  ['*dancing* in the rain sounds nice.', 'dancing in the rain sounds nice.'],
  // Or the first one of it, whatever verb it has.
  ['*smiling* people live longer.', 'smiling people live longer.'],
  ['*winking* emojis confuse me.', 'winking emojis confuse me.'],
  ['*crying* babies need sleep.', 'crying babies need sleep.'],
  ['*laughing* gas works fast.', 'laughing gas works fast.'],
  ['Yes, *purring* cats heal faster.', 'Yes, purring cats heal faster.'],
  ['*crying* not laughing.', 'crying not laughing.'],
  ['*crying* too much hurts your eyes.', 'crying too much hurts your eyes.'],
  ['*laughing* too loud wakes the baby.', 'laughing too loud wakes the baby.'],
  ['*whispering* it was a mistake.', 'whispering it was a mistake.'],
  ['*sniffing* everything is what dogs do.', 'sniffing everything is what dogs do.'],
  // Entries with a dash or a check mark.
  ['— *Take it at night.*\n— *Do not take two.*', '— Take it at night.\n— Do not take two.'],
  ['Today:\n– *water the plants*\n– *feed the cat*', 'Today:\n– water the plants\n– feed the cat'],
  ['✅ *Opens the door.*\n❌ *Closes the gate.*', 'Opens the door.\nCloses the gate.'],
  ['☐ *buy bread*\n☑ *call the plumber*', '☐ buy bread\ncall the plumber'],
];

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

  it.each(ACTIONS)('leaves out what she does: %s', (written, spoken) => {
    expect(spokenText(written)).toBe(spoken);
  });

  it.each(STRESSED)('reads a stressed word, which can turn a sentence around: %s', (written, spoken) => {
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
    ...['*', '* a', '*a* ', '[', '](', '`', '<a ', '_a', '| ', '~~', '\\', '![', '**a ', 'a*b ', '*takes a* ', '- *a*\n'],
    ...['.', ',', ':', '!?', 'a.', ' ,', '```\n', ' ', '* ', '…', '— ', 'she '],
  ])('is done at once with a long row of %j', piece => {
    const text = `So ${piece.repeat(50_000 / piece.length)}`;
    const started = performance.now();
    spokenText(text);
    createSpokenTextStream().push(`${text}\nx`);
    expect(performance.now() - started).toBeLessThan(700);
  });

  it.each(['*his hands a…', 'Yes, *ears a…', '*a b,'])('and with one between asterisks: %s', opening => {
    const started = performance.now();
    spokenText(`${opening}${opening.at(-1)!.repeat(50_000)}\nx* b`);
    expect(performance.now() - started).toBeLessThan(700);
  });
});

it.each([...ACTIONS, ...STRESSED])('what comes later in the reply does not change it: %s', (written, spoken) => {
  expect(spokenText(`${written}\n\nWell. *takes your hand* promise me.`)).toBe(`${spoken}\n\nWell. promise me.`);
});

describe('a reply that is still being written', () => {
  const say = (...sentences: string[]): string[] => {
    const stream = createSpokenTextStream();
    return [...sentences.map(sentence => stream.push(sentence)), stream.flush()];
  };

  it.each<[string, string[], string[]]>([
    ['whole sentences go at once', ['Good morning. ', 'How are you?'], ['Good morning. ', 'How are you?', '']],
    ['an action over two sentences', ['*She looks up. ', 'Then she smiles.* ', 'Hello. '], ['', '', 'Hello. ', '']],
    ['an action after words', ['Hello. *She looks up. ', 'Smiles.* There you are. '], ['', 'Hello. There you are. ', '']],
    ['a code block', ['Look:\n', '```ts\n', 'const a = 1. ', 'b;\n', '```\n', 'Done. '], ['Look:\n', '', '', '', '', 'Done. ', '']],
    ['a link', ['See [the letter. ', 'It is long.](https://example.test/a) ', 'Bye. '], ['', 'See the letter. It is long. ', 'Bye. ', '']],
    ['a star that opens nothing, up to the end of its paragraph', ['Take 5 *3. ', 'Yes.\n\n', 'Next. '], ['', 'Take 5 3. Yes.\n\n', 'Next. ', '']],
    ['bold words', ['**Good. ', 'Morning.** ', 'Tea? '], ['Good. ', 'Morning. ', 'Tea? ', '']],
    ['what never ends', ['Hello. ', '*and then she '], ['Hello. ', '', 'and then she ']],
    ['an action after a dash', ['Did you sleep? ', '- *smiles* Tea is ready. '], ['Did you sleep? ', 'Tea is ready. ', '']],
  ])('holds back %s', (_name, written, spoken) => {
    expect(say(...written)).toEqual(spoken);
  });

  it.each([...ACTIONS, ...STRESSED])('comes out the same wherever it is cut: %s', written => {
    const words = (...pieces: string[]): string[] => say(...pieces).join('').match(/[\p{L}\p{N}]+/gu) ?? [];
    const pieces = written.split(/(?<=\s)(?=\S)/u);
    const whole = words(written);
    expect(words(...pieces)).toEqual(whole);
    for (let at = 1; at < pieces.length; at += 1) {
      expect(words(pieces.slice(0, at).join(''), pieces.slice(at).join('')), `cut before ${pieces[at]}`).toEqual(whole);
    }
  });

  it.each<[string, string, string[], string | null]>([
    ['nothing was said', 'Hello there.', [], 'Hello there.'],
    ['the beginning was said', 'Hello, you. How are you?', ['Hello, you.'], 'How are you?'],
    ['all was said', 'Hello, you.', ['Hello, you.'], ''],
    ['words before a tool are not in it', 'It rains. Take a coat.', ['Let me look.', 'It rains.'], 'Take a coat.'],
    ['it is another reply', 'I would rather not.', ['Sure, here it comes.'], null],
    ['a quote comes next', 'She said so. "Really?"', ['She said so.'], '"Really?"'],
    ['letters of two units', '𝐀𝐁 yes. No.', ['𝐀𝐁 yes.'], 'No.'],
  ])('knows what is left when %s', (_name, text, said, left) => {
    expect(unsaidText(text, said)).toBe(left);
  });
});
