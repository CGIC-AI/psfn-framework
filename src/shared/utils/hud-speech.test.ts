import { describe, expect, it } from 'vitest';
import { hudSpeech } from './hud-speech.js';

describe('speech on the glasses', () => {
  it.each([
    ['*leans closer* “There you are.” _Her ears twitch._ “Ready?”', 'There you are. Ready?'],
    ['She pulls up a chair. "Sit down," she says, "I\'ll make tea." She smiles.', "Sit down, I'll make tea."],
    ['She whispers, “I’m here.” A soft breeze lifts her hair.', 'I’m here.'],
    ['“Don’t touch *points at the pan* that!”', 'Don’t touch that!'],
    ['*She pauses.\nHer tail curls.* (softly) I missed you [smiles], too.', 'I missed you, too.'],
    ['*She holds a sign that says “Hi”.* _waves_ [sighs]', ''],
    ['_She makes tea._', ''],
    ['Hello. *She turns to the unfin', 'Hello.'],
    ['Hey [lowers her voice', 'Hey'],
    ['I’ll be there. It\'s **almost** time!', "I’ll be there. It\'s almost time!"],
    ['Do *not* press that. I _do not_ mean it.', 'Do not press that. I do not mean it.'],
    ['Tap “Open” and select "Go".', 'Tap “Open” and select "Go".'],
    ['Use some_key and 5 * 3.', 'Use some_key and 5 * 3.'],
    ['“It says ‘go’ on the sign.”', 'It says ‘go’ on the sign.'],
    ['Her ears twitch\n“Can you hear me?”', 'Can you hear me?'],
    ["She whispered, 'I'm here.' Then she turned away.", "I'm here."],
    ['‘Don’t worry.’ She yawns.', 'Don’t worry.'],
    ['Here is [the timetable](https://example.test/next).', 'Here is the timetable.'],
    ['  ', ''],
  ])('shows the words in %s', (reply, words) => {
    expect(hudSpeech(reply)).toEqual(words);
  });

  it('never flashes an unfinished action while a reply is being written', () => {
    const reply = 'She turns. “Hello!” *She watches the rain.* “Stay dry.”';
    for (let end = 1; end <= reply.length; end++) {
      expect('Hello! Stay dry.'.startsWith(hudSpeech(reply.slice(0, end), true))).toBe(true);
    }
    expect(hudSpeech(reply, true)).toBe('Hello! Stay dry.');
    expect(hudSpeech('“Hello! *She wat', true)).toBe('Hello!');
  });

  it('holds unmarked prose until it is clear whether a line of dialogue follows', () => {
    expect(hudSpeech('A quiet moment.', true)).toBe('');
    expect(hudSpeech('A quiet moment. “Hi', true)).toBe('Hi');
    expect(hudSpeech('A quiet moment.')).toBe('A quiet moment.');
  });
});
