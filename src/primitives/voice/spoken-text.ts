/** Longer than any name of a link, and short enough that a hostile text cannot keep us busy. */
const PHRASE = '{1,300}?';

const LINK_TARGET = String.raw`\((?:[^()\n]|\([^()\n]${PHRASE}\))${PHRASE}\)`;
const IMAGE = new RegExp(String.raw`!\[[^\]\n]{0,300}\]${LINK_TARGET}`, 'gu');
const LINK = new RegExp(String.raw`\[([^\]\n]{0,300})\]${LINK_TARGET}`, 'gu');
/** One pair of single asterisks and what is between them, within one paragraph. */
const ASIDE = /(?<![*\p{L}\p{N}\\])\*(?![\s*])((?:[^*\n]|\n(?!\s*\n))+?)(?<![\s\\])\*(?![*\p{L}\p{N}])/gu;

/** What people write of themselves, alone or with more words: "*giggles*", "*smiles softly*". */
const GESTURES = [
  'beams', 'blinks', 'blushes', 'bounces', 'bows', 'chuckles', 'claps', 'coughs', 'cries', 'cuddles', 'exhales', 'fidgets',
  'flinches', 'frowns', 'gasps', 'giggles', 'glances', 'glares', 'grimaces', 'grins', 'groans', 'growls', 'grumbles', 'gulps',
  'hisses', 'huffs', 'hugs', 'hums', 'inhales', 'kisses', 'laughs', 'leans', 'meows', 'moans', 'mumbles', 'murmurs', 'mutters',
  'nods', 'nuzzles', 'pauses', 'pouts', 'purrs', 'scoffs', 'shivers', 'shrugs', 'shudders', 'sighs', 'smiles', 'smirks',
  'sneezes', 'snickers', 'sniffles', 'sniffs', 'snorts', 'snuggles', 'sobs', 'squeaks', 'squeals', 'squints', 'squirms',
  'stammers', 'stretches', 'stutters', 'tilts', 'trembles', 'twirls', 'twitches', 'waves', 'whimpers', 'whines', 'whispers',
  'whistles', 'wiggles', 'winces', 'winks', 'wriggles', 'yawns', 'yelps',
];
/** The same, but only with {@link WHERE}: "*looks up*" is one, "*looks like rain*" is not. */
const MOVES = [
  'adjusts', 'bites', 'breathes', 'brushes', 'bumps', 'buries', 'caresses', 'catches', 'climbs', 'clings', 'closes',
  'collapses', 'covers', 'crawls', 'crosses', 'cups', 'curls', 'dances', 'drags', 'draws', 'drops', 'flicks', 'flops', 'folds',
  'gazes', 'gestures', 'grabs', 'hides', 'holds', 'hops', 'jumps', 'kneels', 'lays', 'licks', 'lies', 'lifts', 'listens',
  'looks', 'lowers', 'melts', 'moves', 'nestles', 'nibbles', 'nudges', 'opens', 'pats', 'peeks', 'peers', 'perks', 'picks',
  'places', 'plays', 'plops', 'points', 'pokes', 'presses', 'props', 'pulls', 'pushes', 'puts', 'raises', 'reaches', 'rests',
  'rises', 'rocks', 'rolls', 'rubs', 'ruffles', 'runs', 'scoots', 'scratches', 'sets', 'settles', 'shakes', 'shifts',
  'shuffles', 'sinks', 'sips', 'sits', 'skips', 'slides', 'slips', 'snaps', 'spins', 'squeezes', 'stands', 'stares', 'steps',
  'stirs', 'strokes', 'sways', 'swings', 'takes', 'taps', 'throws', 'tickles', 'tosses', 'touches', 'traces', 'trails',
  'tucks', 'tugs', 'turns', 'walks', 'watches', 'wipes', 'wraps',
];
/** And of these only alone: "*thinks*", but not "*thinks so too*". */
const ALONE = [
  'breathes', 'dances', 'drinks', 'jumps', 'listens', 'melts', 'ponders', 'settles', 'spins', 'stares', 'stays', 'thinks',
  'waits',
];
const WHERE = String.raw`\s+(?:up|down|away|around|back|close|closer|over|into|onto|on|off|in|at|against|across|through|towards?|under|`
  + String.raw`behind|beside|next to|out of|for (?:your|her|his|the)|to (?:you|her|him|the)|you|your|her|his|him|them|their|my|the|a|an|`
  + String.raw`one|both|(?!lovely|lonely|friendly|silly|ugly|likely|early|only)\p{L}+ly)`;
/** "smiling" for "smiles", "hugging" for "hugs", "crying" for "cries". */
const going = (verbs: string[]): string => verbs.map(verb => verb.replace(
  /ies$|es$|(\p{L})s$/u, (end, last?: string) => (last ? `${last}${last}?ing` : end === 'ies' ? 'ying' : 'ing'),
)).join('|');
const DOES = new RegExp(
  String.raw`^(?:\p{L}+ly\s+)?(?:${GESTURES.join('|')}|(?:${MOVES.join('|')})${WHERE})(?!\p{L})`
  + String.raw`|^(?:${ALONE.join('|')})[.!~…]*$`, 'iu',
);
/** Noted down like a sound: "*giggle*". */
const SOUNDS = 'blush|chuckle|cough|gasp|giggle|grin|groan|gulp|hug|nod|pout|purr|shrug|sigh|smirk|sniff|sniffle|snort|sob|wink|yawn';
const SOUND = new RegExp(`^(?:${SOUNDS})[.!~…]*$`, 'iu');
const DOING = new RegExp(
  String.raw`^(?:\p{L}+ly\s+)?(?:${going(GESTURES)}|(?:${going(MOVES)})${WHERE})(?!\p{L})`
  + String.raw`|^(?:${going(ALONE)}|${SOUNDS})[.!~…]*$`, 'iu',
);
/** With what follows they are a thing: "*Waves* of it", "*Hugs* and *kisses*". */
const THING = new RegExp(
  String.raw`^(?:${GESTURES.join('|')})\s+(?:of(?!\s+course)|for|from|(?:are|were)(?!\s+(?:you|we|they|there))|(?:and|or)(?!\s+\p{L}+s(?!\p{L})))(?!\p{L})`
  + String.raw`|^(?:hugs|kisses|cuddles)\s+(?:and|or|to)(?!\p{L})`, 'iu',
);
/** The sentence goes on with them: "*Crying* is allowed", "*Hug* your sister". */
const CARRIES_ON = /^\s+(?:and|or|of|for|from|to|with|in|on|at|by|like|if|when|as|me|him|her|them|us|your|my|his|the|an?|(?:are|were|can|will|may|might|would|should|could|\p{L}+s(?<!yes|always|this|perhaps))(?!\s+(?:i|you|we|it|s?he|they|that|this|there)(?!\p{L})))(?!\p{L})/iu;

const SENTENCE_BEGINS = /(?:^|\n|(?:(?<!\.)\.|[!?。！？])["”'’»)\]]*)\s*$/u;
const SENTENCE_GOES_ON = /^(?:[ \t]*(?:\p{Ll}|[,;:!?'’—–-])|\.(?!\.))/u;
const PAUSE = /(?:[,:;…—–]|\.\.|\s-|["”»)\]]\s|\p{Extended_Pictographic}\uFE0F?)\s*$/u;
const MARK = /^(?:[,;:!?]|\.(?!\.))/u;
/** After a pause it is the next of several: "she listens, *thinks* and talks". */
const LIST_GOES_ON = /^(?:[,;:!?]|\.(?!\.)|\s+(?:and|or)\s+\p{L}+s(?!\p{L}))/iu;
const ENDS = /^(?:[^\S\n]|\p{Extended_Pictographic}|\uFE0F)*(?:$|\n)/u;
/** Somebody new does something: "that is so funny *laughs* i love it". */
const NEXT_CLAUSE = /^\s+(?:i|we|he|she|they|(?:i|you|we|he|she|it|they|that|there|let)['’]\p{L}+)(?!\p{L})/iu;
const INTERJECTION = /(?<![\p{L}'’-])(?:o+h+|a+h+|a+w+|e+h+|hey+|hi+|hello|hm+|m{2,}|mhm|(?:ha){1,9}h?|(?:he){2,9}|heh|hu+h|u+h+|u+m+|er+m*|ugh|wow|whoa|well|yes|yeah|yep|ok|okay|alright|fine|sorry|thanks|please|ach|na|tja)[,.!?…]*\s+$/iu;
/** Nothing has to follow: "I missed you", "come here". But "sending you *hugs*", "none of you *cries*". */
const COMPLETE = /(?:(?<!(?<!\p{L})(?:giv|gave|send|sent|bring|brought|blow|blew|ow|wish|offer|throw|threw|get|got|show|leav|left|promis|sav)\p{L}*\s+(?:(?:all|both) of )?|(?<!\p{L})(?:one|none|each|any|either|neither|some|all) of )(?<!\p{L})(?:you|me|us|him|them)|(?<!\p{L})(?:good (?:night|morning|evening)|come (?:here|on|closer)|so much|too|again|today|tonight|tomorrow|right now))\s+$/iu;
/** Something has to follow: "everybody *blushes*", "it comes in *waves*". */
const INCOMPLETE = /(?<!\p{L})(?:i|you|he|she|it|we|they|me|us|him|them|who|that|this|which|what|\p{L}*(?:body|one)|each|every|never|always|often|still|just|only|also|even|really|sometimes|usually|hardly|ever|and|or|but|if|when|as|than|like|to|of|in|on|at|by|with|for|from|about|between|into|over|through|after|before|during|until|without|the|an?|my|your|his|her|its|our|their|these|those|some|any|no|not|more|many|few)\s+$/iu;
/** So it does after a name, and after "your dog" at the beginning. */
const NAME = /(?<!\p{L})\p{Lu}\p{L}*\s+$/u;
const SUBJECT = /(?:^|[.!?,;:\n—–]|(?<!\p{L})(?:and|but|or|if|when|because|that|while|how|where|as))\s*(?:the|an?|my|your|his|her|its|our|their|this|that|these|those|each|every|some|no|one)\s+(?:\p{L}+\s+)?\p{L}+\s+$/iu;

/** Set off from the words before: "… *a deep breath* …", "I was— *her voice catches* —there". */
const SET_OFF = /(?:…|\.\.|[—–]|\s-|\p{Extended_Pictographic}\uFE0F?)\s*$/u;
const RESUMES = /^(?:[^\S\n]*(?:\p{Ll}|[,;:!?])|\.(?!\.))/u;
/** How words begin that somebody says: "… *i missed you* …", "stay — *you silly thing* — a while". */
const SAYS = /^(?:i|you|we|it|that|this|there|here|what|who|why|how|when|where|and|but|or|so|because|if|do|don|does|did|can|could|will|would|should|let|is|are|was|oh|ah|hey|hi|yes|yeah|please|thanks?|(?:my )?god)(?!\p{L})/iu;
const TELLS = /^(?:s?he|they|her|his|their)(?!\p{L})/iu;

const LINE_BEGINS = /(?:^|\n)[^\p{L}\p{N}\n"“”„«»‘(]*$/u;
const LINE_ENDS = /^(?:[^\p{L}\p{N}\n"“”„«»‘(*]|\*[^*\n]+\*)*(?:$|\n)/u;
const ONE_WORD = /^[\p{Lu}\p{Ll}\p{M}'’-]+[.!?~…]*$/u;
const DENIES_OR_ASKS = /(?<!\p{L})(?:not|no|never|none|nobody|nothing|neither|nor|without|cannot|nicht|nichts|kein\p{L}*|nie|niemals|ohne|pas|jamais|rien|nunca|nada|non|mai|não|niet|geen|nooit|inte|ikke|не|нет|никогда)(?!\p{L})|n['’]t(?!\p{L})|ない|だめ|[不没沒別别無无勿않못?？]/iu;

/**
 * Single asterisks hold what she does ("*smiles*") or words she stresses. Only
 * the first may go: "do *not*" means the opposite without its word. Known
 * actions go unless the sentence needs them, other words only where they stand
 * for themselves. What is not clear is read.
 */
function isAction(words: string, before: string, after: string): boolean {
  const begins = SENTENCE_BEGINS.test(before);
  const goesOn = SENTENCE_GOES_ON.test(after);
  const interrupts = begins || INTERJECTION.test(before);
  if (DOES.test(words) && !THING.test(words + after)) {
    if (interrupts || COMPLETE.test(before) || (PAUSE.test(before) && !LIST_GOES_ON.test(after))) return true;
    const aside = /\s/u.test(words) ? !MARK.test(after)
      : (ENDS.test(after) || NEXT_CLAUSE.test(after)) && !/^(?:hugs|kisses|cuddles)$/iu.test(words);
    if (aside && !INCOMPLETE.test(before) && !NAME.test(before) && !SUBJECT.test(before)) return true;
  }
  if (DOING.test(words) && interrupts && !CARRIES_ON.test(after)) return true;
  if (begins && !goesOn && DOES.test(words.replace(/^(?:s?he|they)\s+/iu, ''))) return true;
  // A line of its own is a stage direction, unless it is a name or what was announced before it.
  if (LINE_BEGINS.test(before) && LINE_ENDS.test(after) && !ONE_WORD.test(words) && !/:\s*$/u.test(before)) return true;
  if (SOUND.test(words) && /[—–]\s*$/u.test(before) && /^\s*[—–]/u.test(after)) return true;
  // So are several words in small letters that stand between two pauses or two sentences.
  if (/^\p{Ll}\S*\s+\S/u.test(words) && !/[?？]/u.test(words) && !SAYS.test(words)
    && (TELLS.test(words) || !DENIES_OR_ASKS.test(words.split(/\s/u, 1)[0]!))
    && ((begins && !goesOn) || (SET_OFF.test(before) && !RESUMES.test(after)))) return true;
  // A title, a denial, or one word that is a whole sentence.
  if (/^\p{Lu}/u.test(words) || DENIES_OR_ASKS.test(words) || (ONE_WORD.test(words) && /[.!?]$/u.test(words))) return false;
  if (begins && !goesOn && !/^\s+I(?!\p{L})/u.test(after)) return true;
  return (begins || /(?:…|\.\.)\s*$/u.test(before)) && /[.,;:…—–].*\p{L}/su.test(words);
}

/**
 * What of a written reply is said when it is read aloud: her words, without
 * markup, code blocks, web addresses, emoji and stage directions. A new line
 * stays one, and is a pause. Empty when nothing is left to say.
 */
export function spokenText(reply: string): string {
  return createSpeaker()(reply);
}

/** {@link spokenText} for the parts of one reply, one after another: what an action is depends on what was before it. */
function createSpeaker(): (part: string) => string {
  let before = '';
  const add = (text: string): string => {
    before = (before + text).slice(-80);
    return text;
  };
  return (part) => {
    const prose = withoutMarkup(part);
    let said = '';
    let at = 0;
    for (const { 0: span, 1: words, index } of prose.matchAll(ASIDE)) {
      said += add(prose.slice(at, index));
      at = index + span.length;
      if (!isAction(words!, before, prose.slice(at, at + 300))) said += add(words!);
    }
    return tidy(said + add(prose.slice(at)));
  };
}

/** The text without markup, except for single asterisks. */
function withoutMarkup(reply: string): string {
  return reply
    .replace(/\r\n?/gu, '\n')
    // A code block that is never closed runs to the end.
    .replace(/^[ \t]*(```|~~~)[^\n]*(?:\n(?![ \t]*\1)[^\n]*)*(?:\n[ \t]*\1[^\n]*)?/gmu, '')
    .replace(/`+/gu, '')
    .replace(IMAGE, '')
    .replace(LINK, '$1')
    .replace(/<(?:https?:|mailto:|www\.)[^<>\s]*>/giu, '')
    .replace(/\b(?:https?:\/\/|www\.)[^\s<>]*[^\s<>.,;:!?)\]}'"»”’*_]/giu, '')
    .replace(/<\/?[a-z][^<>\n]{0,300}>/giu, ' ')
    // Line by line: quotes, rules, headings, bullets, numbers, tables.
    .replace(/^[ \t]*(?:>[ \t]?)+/gmu, '')
    .replace(/^[ \t]*([-*_=])(?:[ \t]*\1){2,}[ \t]*$/gmu, '')
    .replace(/^[ \t]*#{1,6}[ \t]+/gmu, '')
    .replace(/^[ \t]*[-*+•][ \t]+(?:\[[ xX]\][ \t]+)?/gmu, '')
    .replace(/^[ \t]*(\d{1,3})[.)][ \t]+/gmu, '$1, ')
    .replace(/^[ \t]*\|(?:[ \t]*:?-+:?[ \t]*\|)+[ \t]*$/gmu, '')
    .replace(/^[ \t]*\|(.*)\|[ \t]*$/gmu, (_, cells: string) => (
      cells.split('|').map(cell => cell.trim()).filter(Boolean).join(', ')
    ))
    .replace(/\*{2,}|~~/gu, '')
    .replace(/(?<![\p{L}\p{N}\\])_{1,3}(?=\S)|(?<=[^\s\\])_{1,3}(?![\p{L}\p{N}])/gu, '');
}

function tidy(prose: string): string {
  const said = prose
    .replace(/(?<=[^\s\\])\*|(?<!\\)\*(?=\S)/gu, '')
    .replace(/\\([\\`*_{}[\]()#+\-.!>~|])/gu, '$1')
    .replace(/[\p{Extended_Pictographic}\p{Regional_Indicator}][\p{Extended_Pictographic}\p{Emoji_Modifier}\u200D\uFE0E\uFE0F]*/gu, ' ')
    .replace(/[\uFE0E\uFE0F\u20E3]/gu, '')
    .replace(/(?<=^|\s)[:;]-?[)(DP](?=$|[\s.,!?])/gmu, '')
    // What was cut out leaves gaps, and signs with nothing before them.
    .replace(/[([]\s*[)\]]/gu, '')
    .replace(/[^\S\n]+/gu, ' ')
    .replace(/ (?=[\n,.;:!?])|(?<=\n) /gu, '')
    .replace(/(?<![,;:])[,;:]+(?=[.!?])|^[,;:]+ */gmu, '')
    // The sentence splitter looks for a space, which these languages do not write.
    .replace(/([。！？])(?=[\p{L}\p{N}])/gu, '$1\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
  return /[\p{L}\p{N}]/u.test(said) ? said : '';
}

/** Whether an action, a code block or a link has begun in this text and not ended, or nothing tells yet what comes after the action. */
function isOpen(text: string): boolean {
  let fence: string | null = null;
  let after = 0;
  for (const line of text.matchAll(/^[ \t]*(```|~~~)[^\n]*\n?/gmu)) {
    if (fence !== null && fence !== line[1]) continue;
    fence = fence === null ? line[1]! : null;
    after = line.index + line[0].length;
  }
  if (fence !== null) return true;
  // An action or a link ends with its paragraph at the latest.
  const paragraph = text.slice(after).split(/\n\s*\n/u).at(-1)!.replace(/\*{2,}/gu, '');
  const line = paragraph.slice(paragraph.lastIndexOf('\n') + 1);
  return /(?<![\p{L}\p{N}\\])\*(?![\s*])/u.test(paragraph.replace(ASIDE, ''))
    || line.lastIndexOf('[') > line.lastIndexOf(']') || line.lastIndexOf('](') > line.lastIndexOf(')')
    || /(?<=[^\s\\])\*[ \t]*(?:[^\s.,;:!?…*]+[ \t]*)?$/u.test(paragraph)
    || /(?:^|\n)[^\p{L}\p{N}\n]*\*[^*]+\*[^\p{L}\p{N}\n]*$/u.test(paragraph);
}

export interface SpokenTextStream {
  /** Takes the next whole sentences as written; returns what can be said by now, or an empty text. */
  push(sentences: string): string;
  /** The reply is complete: what is said of the rest. */
  flush(): string;
}

/** {@link spokenText} for a reply that is still being written. Holds back what has begun and not ended. */
export function createSpokenTextStream(): SpokenTextStream {
  const speak = createSpeaker();
  let held = '';
  const say = (): string => {
    const said = speak(held);
    const gap = held.slice(held.trimEnd().length);
    held = '';
    return said && said + gap;
  };
  return {
    push(sentences) {
      held += sentences;
      return isOpen(held) ? '' : say();
    },
    flush: say,
  };
}

/**
 * What of a complete spoken text is left to say after `said`. Pieces she said
 * early may be missing from it, such as words before a tool was used. Null when
 * it does not go on from anything she said: it is another reply.
 */
export function unsaidText(text: string, said: readonly string[]): string | null {
  const letters = (part: string): string => part.replace(/[^\p{L}\p{N}]/gu, '');
  if (said.length === 0) return text;
  const whole = letters(text);
  const pieces = said.map(letters);
  const from = pieces.findIndex((_, index) => whole.startsWith(pieces.slice(index).join('')));
  if (from === -1) return null;
  let left = pieces.slice(from).join('').length;
  let at = 0;
  while (left > 0) {
    if (/[\p{L}\p{N}]/u.test(String.fromCodePoint(text.codePointAt(at)!))) left -= text.codePointAt(at)! > 0xffff ? 2 : 1;
    at += text.codePointAt(at)! > 0xffff ? 2 : 1;
  }
  return text.slice(at).replace(/^[^\p{L}\p{N}\s]+/u, '').trimStart();
}
