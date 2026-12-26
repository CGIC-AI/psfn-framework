import { SPACELESS_BOUNDARY } from './reply-stream/segmenter.js';

/** Longer than any name of a link, and short enough that a hostile text cannot keep us busy. */
const PHRASE = '{1,300}?';

const LINK_TARGET = String.raw`\((?:[^()\n]|\([^()\n]${PHRASE}\))${PHRASE}\)`;
const IMAGE = new RegExp(String.raw`!\[[^\]\n]{0,300}\]${LINK_TARGET}`, 'gu');
const LINK = new RegExp(String.raw`\[([^\]\n]{0,300})\]${LINK_TARGET}`, 'gu');
/** One pair of single asterisks and what is between them, within one paragraph. */
const ASIDE = /(?<![*\p{L}\p{N}\\])\*(?![\s*])((?:[^*\n]|\n(?!\s*\n))+?)(?<![\s\\])\*(?![*\p{L}\p{N}])/gu;

/** What people write of themselves, alone or with more words: "*giggles*", "*smiles softly*". */
const GESTURES = [
  'beams', 'blinks', 'blushes', 'boops', 'bounces', 'bows', 'cackles', 'chuckles', 'claps', 'coughs', 'cries', 'cringes',
  'crouches', 'cuddles', 'curtsies', 'dozes', 'drools', 'embraces', 'exhales', 'facepalms', 'faints', 'fidgets', 'flinches',
  'frowns', 'gapes', 'gasps', 'giggles', 'glances', 'glares', 'glomps', 'grimaces', 'grins', 'groans', 'growls', 'grumbles',
  'grunts', 'gulps', 'headpats', 'hesitates', 'hiccups', 'hisses', 'howls', 'huffs', 'hugs', 'hums', 'inhales', 'kisses',
  'kneels', 'laughs', 'leans', 'meows', 'moans', 'mumbles', 'munches', 'murmurs', 'mutters', 'nods', 'nudges', 'nuzzles',
  'pauses', 'peeks', 'pokes', 'pounces', 'pouts', 'prances', 'purrs', 'quivers', 'salutes', 'scampers', 'scoffs', 'scoots',
  'scowls', 'scurries', 'shivers', 'shrugs', 'shudders', 'shushes', 'sighs', 'slumps', 'smiles', 'smirks', 'smooches', 'snarls',
  'sneezes', 'snickers', 'sniffles', 'sniffs', 'snores', 'snorts', 'snuggles', 'sobs', 'squeaks', 'squeals', 'squints', 'squirms',
  'stammers', 'stomps', 'stretches', 'stumbles', 'stutters', 'sulks', 'swoons', 'tilts', 'trembles', 'twirls',
  'twitches', 'wags', 'wails', 'waves', 'weeps', 'wheezes', 'whimpers', 'whines', 'whispers', 'whistles', 'wiggles', 'winces',
  'winks', 'wriggles', 'yawns', 'yelps',
];
/** The same, but only with {@link WHERE}: "*looks up*" is one, "*looks like rain*" is not. */
const MOVES = [
  'adjusts', 'bends', 'bites', 'braids', 'breathes', 'brushes', 'bumps', 'buries', 'burrows', 'caresses', 'catches', 'chews',
  'clasps', 'clenches', 'climbs', 'clings', 'clinks', 'closes', 'clutches', 'collapses', 'cradles', 'crawls', 'crosses', 'cups',
  'curls', 'dabs', 'dances', 'drags', 'draws', 'drops', 'edges', 'fiddles', 'flicks', 'flips', 'flops', 'flutters', 'folds',
  'freezes', 'fumbles', 'gazes', 'gestures', 'grabs', 'grasps', 'hides', 'holds', 'hops', 'hovers', 'hurries', 'intertwines',
  'jumps', 'laces', 'lays', 'licks', 'lies', 'lifts', 'listens', 'looks', 'lowers', 'marches', 'melts', 'moves', 'nestles',
  'nibbles', 'opens', 'paces', 'pats', 'peers', 'perches', 'perks', 'picks', 'places', 'plays', 'plops', 'points', 'presses',
  'props', 'pulls', 'pushes', 'puts', 'raises', 'reaches', 'rests', 'rises', 'rocks', 'rolls', 'rubs', 'ruffles', 'runs',
  'rushes', 'scoops', 'scratches', 'screams', 'scrolls', 'scrunches', 'sets', 'settles', 'shakes', 'shifts', 'shouts', 'shoves',
  'shuffles', 'shuts', 'sings', 'sinks', 'sips', 'sits', 'skips', 'slaps', 'slides', 'slips', 'smacks', 'snaps', 'snatches',
  'spins', 'sprawls', 'squeezes', 'stands', 'stares', 'steps', 'stifles', 'stirs', 'straightens', 'strides', 'strokes', 'strolls',
  'swats', 'sways', 'swings', 'swirls', 'takes', 'taps', 'teases', 'throws', 'tickles', 'tiptoes', 'tosses', 'touches', 'traces',
  'trails', 'trots', 'tucks', 'tugs', 'tumbles', 'turns', 'types', 'walks', 'wanders', 'watches', 'whirls', 'wipes', 'wraps',
  'yanks', 'yells',
];
/** And of these only alone: "*thinks*", but not "*thinks so too*". */
const ALONE = [
  'breathes', 'dances', 'drinks', 'freezes', 'jumps', 'licks', 'listens', 'melts', 'panics', 'ponders', 'screams', 'settles',
  'sips', 'sits', 'spins', 'stares', 'stays', 'swallows', 'thinks', 'waits', 'yells',
];
/** More often a thing, or what a thing does. So only with whom or what: "*hands you a cup*", "*checks her phone*". */
const THINGS = 'approaches|arches|bats|carries|chases|checks|cocks|covers|cracks|drapes|drums|feeds|fixes|follows|furrows|gathers|grips|guides|'
  + 'hands|kicks|leads|lights|links|massages|mimics|narrows|pinches|puffs|quirks|shields|smooths|sneaks|steals|sticks|sweeps|tightens|twists|wrinkles|zips';
/** Noted down like a sound: "*giggle*". */
const SOUNDS = 'blush|chuckle|cough|gasp|giggle|grin|groan|gulp|hug|nod|pout|purr|shrug|sigh|smirk|sniff|sniffle|snort|sob|wink|yawn';
/** So are these, but only with a word before them: "*gives you a look*", "*long pause*". */
const NOTES = `${SOUNDS}|bow|cuddle|dance|exhale|frown|glance|hum|inhale|kiss|laugh|laughter|look|pat|pause|peck|shiver|smile|snicker|spin|squeak|squeal|squeeze|stare|stretch|twirl|wave|whimper|whisper|wiggle`;
/** Signs that have a name. */
const SIGNS = 'eye roll|finger guns|fist bump|hair flip|head tilt|high five|jazz hands|mic drop|slow clap|thumbs up';
const BODY = 'arms?|breath|brows?|cheeks?|chin|ears?|eyebrows?|eyes?|face|feet|fingers?|foot|forehead|glasses|hair|hands?|head|knees?|lips?|mouth|nose|paws?|shoulders?|tail|throat|toes?|tongue|wings?';
/** No sentence begins like this: "*Shakes her head*", "*Smiles softly*", "*Smiles* that is". */
const SURE = new RegExp(
  String.raw`^[^*]*\s(?:${BODY})\*|^(?:${GESTURES.join('|')})(?:\s+(?:\p{L}+ly|you|your|her|his|my|against|back|closer|into))(?!\p{L})`, 'iu',
);
/** What takes a while, or opens at nine, is no action. */
const NO_TIME = String.raw`(?!\s+(?:(?:\p{L}+\s+(?:of\s+)?)?(?:minute|hour|while|day|week|month|year)s?(?!\p{L})|long time|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|noon|night|midnight|\d|\p{L}+days?(?!\p{L})))`;
const WHERE = String.raw`\s+(?:up|down|away|ahead|along|around|back|close|closer|forward(?!\s+to)|over|(?:deep )?into|onto|(?:on|in|at)${NO_TIME}|off|against|across|through|towards?|under|`
  + String.raw`behind|beside|past|inside|outside|aside|next to|out of|(?<!turns )out (?:at|to|her|his|my|the|an?)|by (?:your|her|his|the)|for (?:your|her|his|the)|to (?:you|your|her|his|him|the)|with (?:you|your|her|his)|`
  + String.raw`it (?:up|down|away|around|over|open|to you)|you|your|her|his|him|them|their|my|our|(?:the|an?)${NO_TIME}|one|both|`
  + String.raw`(?!lovely|lonely|friendly|silly|ugly|likely|early|only)\p{L}+ly|(?:(?!like|as|for|of)\p{L}+\s+)?(?:${BODY}|tea|coffee|wine|water))`;
/** "smiling" for "smiles", "hugging" for "hugs", "crying" for "cries". */
const going = (verbs: string[]): string => verbs.map(verb => verb.replace(
  /ies$|es$|(\p{L})s$/u, (end, last?: string) => (last ? `${last}${last}?ing` : end === 'ies' ? 'ying' : 'ing'),
)).join('|');
/** Whole phrases of verbs that say much else too: "*falls asleep*", but not "*falls into place*". */
const PHRASES = String.raw`blows (?:(?:you )?a kiss|kisses|on)|bursts (?:out (?:cry|laugh)ing|into (?:giggles|laughter|tears))|checks the (?:time|clock|fridge|oven|mirror)|clears (?:(?:her|his|my) )?throat|`
  + String.raw`comes (?:closer|over to you|up (?:to you|behind))|cracks up|dies laughing|(?:draws|traces) (?:\p{L}+ )?(?:circles|hearts|patterns)|drifts off|falls (?:asleep|into your|over laughing)|knocks (?:on|softly)|`
  + String.raw`(?:offers|brings|passes) (?:you )?(?:her|his|my|(?:an?|the|some) (?:blanket|cup|drink|glass|hand|mug|plate|seat|tissue))|pours (?:you|us|him|her|himself|herself|an?|another|some|the|coffee|tea|water|wine)|pretends (?:not )?to|`
  + String.raw`(?:reaches|breathes) out|relaxes (?:into|against)|sneaks (?:closer|up behind)|swallows hard|tackles you|tears up|(?:thinks|waits) for a (?:moment|second|while|bit)|waits (?:patiently|by the door)|turns (?:\p{L}+ )?(?:red|pink)|`
  + String.raw`(?:writes|scribbles) \p{L}+ down|(?:starts|begins|tries|keeps) (?:not )?(?:to )?(?:${SOUNDS}|cry|dance|hum|laugh|sing|smile|(?:blush|cry|danc|giggl|humm|laugh|pac|purr|sing|smil|sniffl|sobb|trembl)ing)`;
const DOES = new RegExp(
  String.raw`^(?:(?:\p{L}+ly|still|then)\s+)?(?:${GESTURES.join('|')}|(?!(?:(?:shuts|turns) (?:down|off|on)|runs on)(?! (?:the|an?|her|his|my|your|some)(?!\p{L}))|freezes over)(?:${MOVES.join('|')})${WHERE}|${PHRASES}|`
  + String.raw`(?:${THINGS}) (?:(?:out|up|(?<!hands )off) )?(?:you|him|them|her|his|your|our|an?|(?:my )?(?:${BODY}))|`
  + String.raw`(?:does(?!.*\?) (?:an?|her|his|jazz|finger)|makes an?|gives(?! me)|lets (?:out|go of))(?:\s+\S+){0,4}?\s+(?:${BODY}|${NOTES}|${SIGNS}))(?!\p{L})|^(?:${ALONE.join('|')})[.!~…]*$`, 'iu',
);
const HOW = 'amused|awkward|big|bright|cheeky|content|contented|crooked|deep|delighted|dramatic|evil|exasperated|faint|fond|gentle|goofy|half|happy|heavy|'
  + 'little|long|lopsided|low|mischievous|muffled|nervous|playful|quiet|relieved|sad|shaky|sharp|sheepish|short|shy|silly|sleepy|slight|sly|'
  + 'small|smug|soft|tender|tight|tiny|tired|toothy|warm|weak|wicked|wistful|wry';
const ARTICLE = 'an?|the|my|your|his|her|its|our|their|this|that|these|those|another|one|every|each|some|any|no|such';
/** Without an article it is a note, not a part of the sentence: "*soft laugh*", but "your *soft laugh*". */
const NOTE = new RegExp(
  String.raw`^(?:(?:(?:${HOW}),?\s+)+(?:${NOTES})|(?:air|cheek|forehead|chef['’]s) kiss|(?:wide|puppy) eyes|${SIGNS})[.!~…]*$`, 'iu',
);
const NAMED = new RegExp(String.raw`(?:(?<!\p{L})(?:${ARTICLE}|with|of|is|are|was|were|(?:love|like|want|need|play|call|hear|get|give)s?|has|have|had|do|does|did|got|gave|said)(?:\s+(?:${HOW}),?)?|['’]s)\s+$`, 'iu');
const SOUND = new RegExp(`^(?:${SOUNDS})[.!~…]*$`, 'iu');
const DOING = new RegExp(
  String.raw`^(?:(?:\p{L}+ly|still)\s+)?(?:${going(GESTURES)}|(?:${going(MOVES)})${WHERE})(?!\p{L})`
  + String.raw`|^(?:${going(ALONE)}|${SOUNDS})[.!~…]*$`, 'iu',
);
/** In small letters, before another sentence: "*in a whisper*", "*softly*", "*ears perk up*", "*gets up*". */
const HINTS = new RegExp(
  String.raw`^(?:(?:(?:quiet|soft|sleepi|shy|nervous|playful|sheepish)ly|(?:in|with|under) (?:an?|her|his) (?:\p{L}+ )?(?:${NOTES}|voice|breath)|`
  + String.raw`brightens|checks on you|comes (?:back|in|over)|gets (?:up|closer|comfortable|comfy|cozy|cosy)|goes (?:quiet|silent|still|pale|over(?: to you)?|to the \p{L}+)|(?:lights|wakes) up|`
  + String.raw`makes (?:room(?: for you)?|(?:you )?(?:(?:some|a cup of) )?(?:tea|coffee))|relaxes|sleeps|softens|stops|takes notes|thinks about it|waits for you)[.!~…]*$|`
  + String.raw`(?:(?:her|his) (?:${BODY})|arms|cheeks|ears|eyes|hands|knees|lips|paws|tail) (?!up|off|on|down|in|to|over|for|of|or|and|first|is|are|was|were)\p{L}.*$)`, 'u',
);
/** What one also gives and gets. */
const GIFTS = 'cuddles|headpats|hugs|kisses|smooches';
const GIFT = new RegExp(`^(?:${GIFTS})$`, 'iu');
/** Whom it is done to follows: "the girl next door *waves* you over". */
const DONE_TO_YOU = /^(?:boops|embraces|nudges|nuzzles|pokes|shushes|waves)\*[^\S\n]+you(?!['’\p{L}])/u;
/** With what follows they are a thing: "*Waves* of it", "*Hugs* and *kisses*", "*Hugging* you". */
const THING = new RegExp(
  String.raw`^(?:${GESTURES.join('|')})\*?\s+(?:of(?!\s+course)|for(?!\s+an?\s)|from(?!\s+(?:the|across|behind|under|ear)(?!\p{L}))|(?:are|were)(?!\s+(?:you|we|they|there))|(?:and|or)(?!\s+\p{L}+s(?!\p{L})))(?!\p{L})`
  + String.raw`|^(?:${GIFTS})\*?\s+(?:and|or|to|for|from)(?!\p{L})|^(?:boop|cuddl|danc|embrac|hugg|kiss|nudg|nuzzl|pok|smooch)ing\*\s+you(?!['’\p{L}])`, 'iu',
);
const SHORT = 'o+h+|a+h+|a+w+|e+h+|hey+|hi+|hello|hm+|m{2,}|mhm|(?:ha){1,9}h?|(?:he){2,9}|heh|hu+h|u+h+|u+m+|er+m*|ugh|wow|whoa|yay|oops|phew|psst|sh{2,}|yes|yeah|yep|ok|okay|alright|fine|sorry|thanks|ach|na|tja';
/** Another sentence begins after them: "*blushing* you did not", "*hug* come here". But "*Crying* never hurt anyone". */
const NEW_SENTENCE = new RegExp(
  String.raw`^\s+(?:(?:i|you|we|he|she|they|what|why|how|who|guess|let|listen|look|stay|stop|tell|wait|nope|maybe|darling|sweetheart|babe|${SHORT})|(?:no|so|sure|well)(?=[,.!?…])|no (?:way|idea|need|problem|worries)|`
  + String.raw`come (?:here|back|on|over|closer|home|sit)|go (?:away|on|to|ahead|back|home)|don['’]t (?:be|cry|forget|go|leave|let|look|move|say|stop|tell|worry|you)|`
  + String.raw`(?:it|that|there|here|where)['’]\p{L}+|(?:am|are|is|was|were|do|does|did|can|could|will|would|should|have|has) (?:i|you|we|he|she|it|they|that|this|there)|`
  + String.raw`t?here(?=,| (?:i|you|we))|good (?:morning|night|evening|girl|boy|job|luck)|of course|(?:love|miss|missed|thank) you)(?!\p{L})`, 'iu',
);

/** A verb or the like follows one word: "*Smiles* cost nothing", "*Hugs* always help". But "*hugs* poor baby". */
const NEEDS_IT = /^\s+(?:(?:only|first|too)(?!\p{L})|(?:is|was|are|were|at|on|in|to|by|with|like|can|could|will|would|may|might|must|should|do|don['’]t|have|had|cost|help|make|matter|carry|come|(?:always|never)(?!\s+(?:here|there|yours)))\s+\p{L})/iu;
/** The clause still waits for its verb: "if the skin around the wound *turns red*", "driving on it *puts you at risk*". */
const WAITS = new RegExp(
  String.raw`(?<!\p{L})(?:(?:if|unless|when|whenever)\s+(?:${ARTICLE}|(?:some|any)(?:body|one))|(?:every|some|no) ?(?:body|one))\s+(?:(?:to|of|with|by|near|behind|beside|from|on|at)\s+(?:you|me|us|him|her|it|them)\s+|`
  + String.raw`(?!(?:i|you|he|she|it|we|they|is|are|was|were|has|have|had|can|could|will|would|\p{L}*[^suia]s)\s)\p{L}+\s+){1,7}$`
  + String.raw`|(?:(?:^|[.!?,;:\n—–]|(?<!\p{L})(?:and|but|or|so|because))\s*\p{L}+ing|\p{L}\s+who|(?<!\p{L})whoever)\s+(?:\p{L}+\s+){1,4}(?<=(?:it|that|this)\s+)$`, 'iu',
);

const SENTENCE_BEGINS = /(?:^|\n|(?:(?<!\.)\.|[!?。！？])["”'’»)\]]*)\s*(?:•\s*)?$/u;
const SENTENCE_GOES_ON = /^(?:[ \t]*(?:\p{Ll}|[,;:!?'’—–-])|\.(?!\.))/u;
const PAUSE = /(?:[,:;…—–]|\.\.|\s-|["”»)\]]\s|\p{Extended_Pictographic}\uFE0F?)\s*$/u;
const MARK = /^(?:[,;:!?]|\.(?!\.))/u;
/** After a pause it is the next of several: "she listens, *thinks* and talks". */
const LIST_GOES_ON = /^(?:[,;:!?]|\.(?!\.)|\s+(?:and|or)\s+\p{L}+s(?!\p{L}))/iu;
const ENDS = /^(?:[^\S\n]|\p{Extended_Pictographic}|\uFE0F|\*[^*\n]+\*)*(?:$|\n)/u;
const INTERJECTION = new RegExp(String.raw`(?<![\p{L}'’-])(?:${SHORT}|well|please)[,.!?…]*\s+$`, 'iu');
/** Nothing has to follow: "I missed you", "come here", "I love it". But "sending you *hugs*", "none of you *cries*". */
const COMPLETE = new RegExp(
  String.raw`(?:(?<!(?<!\p{L})(?:giv|gave|send|sent|bring|brought|blow|blew|ow|wish|offer|throw|threw|get|got|show|leav|left|promis|sav)\p{L}*\s+(?:(?:all|both) of )?|`
  + String.raw`(?<!\p{L})(?:one|none|each|any|either|neither|some|all) of )(?<!\p{L})(?:you|me|us|him|them)|(?<!\p{L})(?:good (?:night|morning|evening)|come (?:here|on|closer)|`
  + String.raw`so much|too|again|today|tonight|tomorrow|right now|(?:about|at|did|do|for|from|get|got|hate|have|in|is|like|love|made|make|miss|need|on|stop|to|try|want|was|with|\p{L}+ed) (?:it|that|this)|`
  + String.raw`(?:guess|you know) what|why not|as always|tell me more|(?:no|oh) (?:no|idea|problem|way)|(?:my|your) turn|(?:best|worst)(?: \p{L}+)? ever))\s+$`, 'iu',
);
/** Something has to follow: "everybody *blushes*", "it comes in *waves*". */
const INCOMPLETE = /(?<!\p{L})(?:i|you|he|she|it|we|they|me|us|him|them|who|that|this|which|what|(?:every|some|any|no)?(?:body|one)|each|every|never|always|often|still|just|only|also|even|really|sometimes|usually|hardly|ever|and|or|but|if|when|as|than|like|to|of|in|on|at|by|with|for|from|about|between|into|over|through|after|before|during|until|without|the|an?|my|your|his|her|its|our|their|these|those|some|any|no|not|more|many|few)\s+$/iu;
/** So it does after a name. */
const NAME = /(?<!\p{L})\p{Lu}\p{L}*\s+$/u;
/** So it does after "your dog" at the beginning. But "my head hurts" and "that sounds nice" have their verb. */
const SUBJECT = new RegExp(
  String.raw`(?:^|[.!?,;:•\n—–]|(?<!\p{L})(?:and|but|or|so|then|if|unless|when|whenever|once|until|since|because|though|that|while|how|where|as|way))\s*`
  + String.raw`(?!th(?:is|at)\s+(?:is|was|has|\p{L}*[^suia]s)\s)(?:(?:${ARTICLE})\s+(?:\p{L}+\s+)?\p{L}+(?<![^suia]s|(?<!\p{L})(?:is|was|has))|(?:every|some|any)thing)\s+$`, 'iu',
);

/** Verbs without an ending that tells. */
const VERB = 'is|are|was|were|am|has|have|had|does|do|did|can|could|will|would|shall|should|may|might|must|came|fell|felt|found|gave|got|grew|heard|held|hung|hurt|'
  + 'kept|knew|lay|left|lost|made|met|put|ran|rose|said|sat|saw|slept|smells?|spoke|spent|stood|stuck|swam|thought|told|took|went|woke|won|wrote';
const HAS_VERB = new RegExp(String.raw`^[^.!?…\n]*(?<!\p{L})(?:${VERB}|\p{L}*[^suia\P{L}]s|\p{L}{2,}ed)(?!\p{L})`, 'iu');
/** So it does after "the nurse on duty" or "a friend of mine", where no verb was before and the sentence goes on. */
const LONG_SUBJECT = new RegExp(
  String.raw`(?:^|[.!?,;:•\n—–]|(?<!\p{L})(?:and|but|or|so|then|because|though|that|while))\s*(?:${ARTICLE})\s+(?:(?!(?:${VERB}|\p{L}*[^suia\P{L}]s|\p{L}{2,}ed)\s)\p{L}+\s+){0,3}`
  + String.raw`(?:across|at|behind|beside|by|from|in|near|of|off|on|under|with)\s+(?:(?!(?:${VERB})\s)\p{L}+\s+){1,4}$`, 'iu',
);
/** It has its verb after the action: "the dress in the window *points at it* is mine". */
const VERB_NEXT = new RegExp(String.raw`^\s+(?:${VERB})(?!\p{L})`, 'iu');
/** Of herself: "*crosses her arms*". */
const HER_OWN = new RegExp(String.raw`(?<!\p{L})(?:her|his|my)\s+(?:\p{L}+\s+)?(?:${BODY})(?!\p{L})`, 'iu');
/** An answer tells what it does: "What does the strip do? *Turns red.*" */
const ASKS_WHAT_IT_DOES = /(?<!\p{L})(?:what|how|why|when)\s+(?:does|will)\s+(?!(?:i|you|we|they)\s)[^.!?\n]*\s(?:do|work)(?!\p{L})[^.!?\n]*\?\s*$/iu;
/** After a word in -ing that goes on in its sentence: "*crying* in the rain", "*laughing* so hard". */
const GOES_ON_DOING = /^\s+(?:about|across|after|against|all|alone|along|and|around|as|at|away|back|because|before|behind|by|down|during|for|from|her|him|in|inside|into|like|me|next|of|off|on|or|out|over|so|than|them|through|to|together|too much|towards?|under|until|up|us|when|while|with|without|\p{L}+ly)(?!\p{L})/iu;
const TOUCHES = /^(?:\p{L}+ly\s+|still\s+)?(?:boop|cuddl|embrac|hugg|kiss|nudg|nuzzl|pok|smooch)ing/iu;
/** What she whispers or sniffs may follow: "*whispering* it was a mistake". */
const TAKES_WHAT = /^(?:\p{L}+ly\s+|still\s+)?(?:humm|inhal|exhal|mumbl|munch|murmur|mutter|sniff|squeal|stammer|stutter|whimper|whin|whisper|whistl)ing/iu;
/** Words of their own without a verb: "not fair", "too early for this", "almost done". */
const FRAGMENT = /^\s+(?:not (?:again|bad|fair|funny|me|now|really|sure|today|tonight|true|yet)|too (?:bad|cute|early|funny|kind|late|sleepy|soon|sweet|tired)|(?:almost|nearly) (?:asleep|bedtime|done|finished|forgot|home|ready|there|time))(?!\p{L})/iu;
const STARTS_ANEW = /^\s+(?:it (?:is|was|does|did|will)|but (?:i|you|we|they)|(?:every|no)(?:thing|body|one)|which)(?!\p{L})/iu;

/** Set off from the words before: "… *a deep breath* …", "I was— *her voice catches* —there". */
const SET_OFF = /(?:…|\.\.|[—–]|\s-|\p{Extended_Pictographic}\uFE0F?)\s*$/u;
const RESUMES = /^(?:[^\S\n]*(?:\p{Ll}|[,;:!?])|\.(?!\.))/u;
/** How words begin that somebody says: "… *i missed you* …", "stay — *you silly thing* — a while". */
const SAYS = /^(?:i|you|we|it|that|this|there|here|what|who|why|how|when|where|and|but|or|so|because|if|do|don|does|did|can|could|will|would|should|let|is|are|was|oh|ah|hey|hi|yes|yeah|please|thanks?|(?:my )?god)(?!\p{L})/iu;
const TELLS = /^(?:s?he|they|her|his|their)(?!\p{L})/iu;

/** After a bullet, which stays as • until all is judged, or after a number. */
const ENTRY = /(?:^|\n)[ \t]*(?:•|\d{1,3},|[✓✔✅☑☐✗✘❌]\uFE0F?)\s*$/u;
/** A dash is a bullet where the line before or after begins with one too. */
const DASH = /(?:^|\n)[ \t]*[—–][ \t]*$/u;
const DASH_BEFORE = /(?:^|\n)[ \t]*[—–][^\n]*\n[ \t]*[—–][ \t]*$/u;
const DASH_AFTER = /^[^\n]*\n[ \t]*[—–]/u;
const LINE_BEGINS = /(?:^|\n)[^\p{L}\p{N}\n"“”„«»‘(]*$/u;
const LINE_ENDS = /^(?:[^\p{L}\p{N}\n"“”„«»‘(*]|\*[^*\n]+\*)*(?:$|\n)/u;
const ONE_WORD = /^[\p{Lu}\p{Ll}\p{M}'’-]+[.!?~…]*$/u;
const DENIES_OR_ASKS = /(?<!\p{L})(?:not|no|never|none|nobody|nothing|neither|nor|without|cannot|nicht|nichts|kein\p{L}*|nie|niemals|ohne|pas|jamais|rien|nunca|nada|non|mai|não|niet|geen|nooit|inte|ikke|не|нет|никогда)(?!\p{L})|n['’]t(?!\p{L})|ない|だめ|[不没沒別别無无勿않못?？]/iu;

/**
 * "*blushing* not fair." Only where the words after it are known to stand for themselves:
 * "*crying* is allowed" and "*smiling* people live longer" begin with it.
 */
function isAsideWhile(words: string, after: string): boolean {
  return /^\p{Ll}[^.]*ing(?!\p{L})/u.test(words) && !TOUCHES.test(words) && !GOES_ON_DOING.test(after)
    && ((STARTS_ANEW.test(after) && !TAKES_WHAT.test(words)) || (FRAGMENT.test(after) && !HAS_VERB.test(after)));
}

/**
 * Single asterisks hold what she does ("*smiles*") or words she stresses. Only
 * the first may go: "do *not*" means the opposite without its word. Known
 * actions go unless the sentence needs them, other words only where they stand
 * for themselves. What is not clear is read.
 */
function isAction(words: string, before: string, after: string): boolean {
  const does = NOTE.test(words) ? !NAMED.test(before) : DOES.test(words) && !THING.test(`${words}*${after}`);
  const entry = ENTRY.test(before) || (DASH.test(before) && (DASH_BEFORE.test(before) || DASH_AFTER.test(after))
    && !(does && /^\p{Ll}/u.test(words)));
  // An entry of a list is what she says.
  if (entry && (MARK.test(after) || LINE_ENDS.test(after))) return false;
  const begins = entry || SENTENCE_BEGINS.test(before);
  const goesOn = SENTENCE_GOES_ON.test(after);
  if (does && /^\p{Lu}\S*\s/u.test(words) && ASKS_WHAT_IT_DOES.test(before) && !HER_OWN.test(words) && !SURE.test(`${words}*${after}`)) return false;
  if (begins || INTERJECTION.test(before)) {
    // "*crying* is allowed", "*Takes a while* to work": the sentence begins with them.
    const goesOnWithThem = /^\s+\p{Ll}/u.test(after) && !/[.!?~…]$/u.test(words) && !NEW_SENTENCE.test(after);
    if (does && !(goesOnWithThem && (/\s/u.test(words) ? /^\p{Lu}/u.test(words) && !SURE.test(`${words}*${after}`) : (/^\p{Lu}/u.test(words) || GIFT.test(words)) && NEEDS_IT.test(after)))) return true;
    if (DOING.test(words) && !THING.test(`${words}*${after}`) && (!goesOnWithThem || isAsideWhile(words, after))) return true;
    if (HINTS.test(words) && ((begins && !goesOn) || NEW_SENTENCE.test(after))) return true;
  } else if (does && !WAITS.test(before)) {
    const several = /\s/u.test(words);
    const apart = ENDS.test(after) || NEW_SENTENCE.test(after);
    if (COMPLETE.test(before) || (PAUSE.test(before) && !LIST_GOES_ON.test(after))) return true;
    const aside = several ? !MARK.test(after) : apart && !GIFT.test(words) && !DONE_TO_YOU.test(`${words}*${after}`);
    if (aside && !INCOMPLETE.test(before) && !NAME.test(before) && !SUBJECT.test(before)
      && (HER_OWN.test(words) || NEW_SENTENCE.test(after) || VERB_NEXT.test(after) || !/^\s+\p{Ll}/u.test(after) || !LONG_SUBJECT.test(before))) return true;
  }
  if (begins && !goesOn && DOES.test(words.replace(/^(?:s?he|they)\s+/iu, ''))) return true;
  if (entry) return false;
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
  return (begins || /(?:…|\.\.)\s*$/u.test(before)) && /^[^.,;:…—–]*[.,;:…—–].*\p{L}/su.test(words);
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
    .replace(/^[ \t]*[-*+•][ \t]+(?:\[[ xX]\][ \t]+)?/gmu, '• ')
    .replace(/^(?:• )?[ \t]*(\d{1,3})[.)][ \t]+/gmu, '$1, ')
    .replace(/^[ \t]*\|(?:[ \t]*:?-+:?[ \t]*\|)+[ \t]*$/gmu, '')
    .replace(/^[ \t]*\|(.*)\|[ \t]*$/gmu, (_, cells: string) => (
      cells.split('|').map(cell => cell.trim()).filter(Boolean).join(', ')
    ))
    .replace(/\*{2,}|~~/gu, '')
    .replace(/(?<![\p{L}\p{N}\\])_{1,3}(?=\S)|(?<=[^\s\\])_{1,3}(?![\p{L}\p{N}])/gu, '');
}

function tidy(prose: string): string {
  const said = prose
    .replace(/^• /gmu, '')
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
    // A provider gets the end of a sentence as a pause where no space is written.
    .replace(SPACELESS_BOUNDARY, '\n')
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
    || /(?:^|\n)[^\p{L}\p{N}\n]*\*[^*]+\*[^\p{L}\p{N}\n]*$/u.test(paragraph)
    // Whether a dash is a bullet, the next line tells.
    || /(?:^|\n)[ \t]*[—–][ \t]*(?:\*[^*\n]+\*[^\p{L}\p{N}\n]*\n[ \t]*)?$/u.test(paragraph);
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
