import { describe, expect, it } from 'vitest';
import { fromAny } from '@total-typescript/shoehorn';
import {
  detectsUnbackedSelfieRoleplay,
  hasImageGenerationToolCallInTurn,
  healMissingImageAttachmentClaim,
  rejectsMissingImageAttachmentClaim,
  rejectsUnfulfilledImageEditRequest,
  UNFULFILLED_IMAGE_EDIT_REQUEST_CORRECTION,
} from './attachment-claim-guard.js';

describe('rejectsMissingImageAttachmentClaim', () => {
  it.each([
    '*image attached*',
    'Here is the attached image.',
    "Here's your selfie.",
    'Attached is the photo.',
    'Your selfie is attached below.',
    'I included the photo below.',
    'I attached your photo.',
    'I have attached an image for you.',
    'See the attached image below.',
    'The attached photo is below.',
    'Please find the attached selfie.',
    'An image is attached below.',
  ])('recognizes affirmative attachment wording without a current attachment: %s', (responseText) => {
    expect(rejectsMissingImageAttachmentClaim({ responseText, attachmentCount: 0 })).toBe(true);
  });

  it.each([
    'I could not attach an image.',
    'If your selfie is attached below, the upload worked.',
    'The marker `*image attached*` is not proof of an upload.',
    'I did not include the photo below.',
    'I attached an image yesterday.',
    'I attached the image in my previous message.',
    'I included a photo last week.',
    "Here's the image prompt I would use.",
    'Here is the photo description you requested.',
    'I attached an image prompt for you.',
    'I included the photo description below.',
    'I added the selfie instructions here.',
    'Attached is the photo description.',
  ])('does not reject disclaimers, conditionals, or negative wording: %s', (responseText) => {
    expect(rejectsMissingImageAttachmentClaim({ responseText, attachmentCount: 0 })).toBe(false);
  });

  it('allows affirmative wording when a structured current-turn attachment exists', () => {
    expect(rejectsMissingImageAttachmentClaim({
      responseText: 'Your selfie is attached below.',
      attachmentCount: 1,
    })).toBe(false);
  });

  it.each([
    'a1b2c3d4e5f678901234567890abcdef.jpg',
    'a1b2c3d4e5f678901234567890abcdef-9da308f7.jpg',
    '0123456789abcdef.png',
    '123e4567-e89b-12d3-a456-426614174000.webp',
    'Just took this!\n\na1b2c3d4e5f678901234567890abcdef.jpeg',
    '`a1b2c3d4e5f678901234567890abcdef.gif`',
    '![selfie](a1b2c3d4e5f678901234567890abcdef.jpg)',
  ])('detects unbacked generated-image hash filenames when attachmentCount is 0: %s', (responseText) => {
    expect(rejectsMissingImageAttachmentClaim({ responseText, attachmentCount: 0 })).toBe(true);
    expect(rejectsMissingImageAttachmentClaim({ responseText, attachmentCount: 1 })).toBe(false);
  });

  it.each([
    'https://images.example.test/a1b2c3d4e5f678901234567890abcdef.jpg',
    '/var/data/images/a1b2c3d4e5f678901234567890abcdef.jpg',
    'Check photo.jpg or selfie.png in the docs.',
    'The asset is named profile-avatar-2026.webp.',
    'file=a1b2c3d4e5f678901234567890abcdef.jpg',
    'a1b2c3d4e5f678901234567890abcdef.txt',
  ])('does not false-positive on URLs, paths, normal filenames, or non-image hashes: %s', (responseText) => {
    expect(rejectsMissingImageAttachmentClaim({ responseText, attachmentCount: 0 })).toBe(false);
  });
});

describe('a very long run of blanks in a reply', () => {
  it.each([
    ['blanks after a sentence', `Well.${' '.repeat(200_000)}and that was all.`],
    ['line breaks after a sentence', `Well.${'\n'.repeat(200_000)}and that was all.`],
    ['blank lines with spaces', `Well.${' \n'.repeat(100_000)}and that was all.`],
  ])('costs no more than the same number of letters: %s', (_what, responseText) => {
    const started = performance.now();
    expect(rejectsMissingImageAttachmentClaim({ responseText, attachmentCount: 0 })).toBe(false);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it.each([
    'Look.\n \n   *image attached*',
    '  [photo attached]',
    'Ready.  \n Here is the photo.',
  ])('still finds the claim behind blanks and line breaks: %j', (responseText) => {
    expect(rejectsMissingImageAttachmentClaim({ responseText, attachmentCount: 0 })).toBe(true);
  });
});

describe('healMissingImageAttachmentClaim', () => {
  it('removes a claim sentence in the middle of a paragraph and preserves the surrounding prose', () => {
    const responseText = "The lighting finally clicked. Here's your selfie. I kept the warmer color palette.";

    expect(healMissingImageAttachmentClaim(responseText)).toBe(
      'The lighting finally clicked. I kept the warmer color palette.',
    );
  });

  it('takes the claim out of a reply with a very long line of unfinished pictures at once', () => {
    const unfinished = '!['.repeat(50_000);
    const started = performance.now();
    expect(healMissingImageAttachmentClaim(`*image attached* ${unfinished}`)).toBe(unfinished);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it('removes multiple claim sentences across lines', () => {
    const responseText = [
      'I have attached an image for you.',
      'Please find the attached selfie.',
      'The warmer composition suits the scene.',
    ].join('\n');

    expect(healMissingImageAttachmentClaim(responseText)).toBe(
      'The warmer composition suits the scene.',
    );
  });

  it('preserves multiple lines of real prose around a claim', () => {
    const responseText = [
      'The first draft felt too cool.',
      'Your photo is attached below.',
      'This version keeps the amber highlights.',
    ].join('\n');

    expect(healMissingImageAttachmentClaim(responseText)).toBe([
      'The first draft felt too cool.',
      'This version keeps the amber highlights.',
    ].join('\n'));
  });

  it.each([
    'Here is the attached image.',
    "Here's your selfie.",
    'Attached is the photo.',
    'Your selfie is attached below.',
    'I included the photo below.',
    'See the attached image below.',
  ])('returns an empty result when the claim is the entire reply: %s', (responseText) => {
    expect(healMissingImageAttachmentClaim(responseText)).toBe('');
  });

  it('removes a standalone marker while preserving prose on the same line', () => {
    expect(healMissingImageAttachmentClaim(
      '*image attached* Fresh selfie, exactly like you asked for.',
    )).toBe('Fresh selfie, exactly like you asked for.');
  });

  it.each([
    ['*image attached* here you go *photo attached*', 'here you go'],
    ['[image attached] enjoy [photo attached]', 'enjoy'],
    ['*image attached* here [photo attached] you go', 'here you go'],
  ])('removes every same-line marker while preserving intervening prose: %s', (
    responseText,
    expected,
  ) => {
    expect(healMissingImageAttachmentClaim(responseText)).toBe(expected);
  });

  it('removes every same-line marker while preserving trailing newline prose', () => {
    expect(healMissingImageAttachmentClaim(
      '*image attached* love you *photo attached*\nMore prose here.',
    )).toBe('love you\nMore prose here.');
  });

  it('fails closed when a detected claim cannot be healed within a sentence unit', () => {
    const responseText = '*image\nattached*';

    expect(rejectsMissingImageAttachmentClaim({ responseText, attachmentCount: 0 })).toBe(true);
    expect(healMissingImageAttachmentClaim(responseText)).toBe('');
  });

  it('leaves replies without a detected claim byte-for-byte unchanged', () => {
    const responseText = '  I could not attach an image.\nThe written concept is still ready.  ';

    expect(healMissingImageAttachmentClaim(responseText)).toBe(responseText);
  });

  it('strips unbacked generated-image hash filenames while preserving surrounding prose', () => {
    expect(healMissingImageAttachmentClaim(
      'Just finished the sketch.\n\na1b2c3d4e5f678901234567890abcdef-9da308f7.jpg\n\nWhat do you think?',
    )).toBe('Just finished the sketch.\n\nWhat do you think?');
    expect(healMissingImageAttachmentClaim(
      'a1b2c3d4e5f678901234567890abcdef.jpg\n\nCozy afternoon light today.',
    )).toBe('Cozy afternoon light today.');
    expect(healMissingImageAttachmentClaim(
      '![selfie](a1b2c3d4e5f678901234567890abcdef.jpg)\nCozy afternoon light today.',
    )).toBe('Cozy afternoon light today.');
    expect(healMissingImageAttachmentClaim('a1b2c3d4e5f678901234567890abcdef.jpg')).toBe('');
  });
});

describe('rejectsUnfulfilledImageEditRequest', () => {
  it('rejects a well-formed edit request when no image tool call was recorded', () => {
    expect(rejectsUnfulfilledImageEditRequest({
      requestText: 'Please edit this photo to make the lighting warmer.',
      requestHasImageInput: false,
      requestAuthoredByUser: true,
      turnMessages: [],
    })).toBe(true);
  });

  it('allows the claim when generate_image actually succeeded', () => {
    expect(rejectsUnfulfilledImageEditRequest({
      requestText: 'Please edit this photo to make the lighting warmer.',
      requestHasImageInput: false,
      requestAuthoredByUser: true,
      turnMessages: [{
        role: 'toolResult',
        toolCallId: 'edit-call-1',
        toolName: 'generate_image',
        content: [{ type: 'text', text: 'image_generated' }],
        details: {
          mediaResult: {
            mode: 'edit',
          },
        },
        isError: false,
        outcome: 'success',
        timestamp: 1,
      }],
    })).toBe(false);
  });

  it('does not treat a successful analyze call as proof that the edit executed', () => {
    expect(rejectsUnfulfilledImageEditRequest({
      requestText: 'Please edit this photo to make the lighting warmer.',
      requestHasImageInput: false,
      requestAuthoredByUser: true,
      turnMessages: [{
        role: 'toolResult',
        toolCallId: 'analyze-call-1',
        toolName: 'generate_image',
        content: [{ type: 'text', text: 'Vision review.' }],
        details: {
          visionReview: {
            summary: 'The image is cool-toned.',
          },
        },
        isError: false,
        outcome: 'success',
        timestamp: 1,
      }],
    })).toBe(true);
  });

  it.each([
    'Can you tell me how to edit this photo?',
    "I don't want you to edit this photo.",
    'The photo edit is ready; what changes do you want?',
  ])('does not rewrite non-execution conversation: %s', (requestText) => {
    expect(rejectsUnfulfilledImageEditRequest({
      requestText,
      requestHasImageInput: false,
      requestAuthoredByUser: true,
      turnMessages: [],
    })).toBe(false);
  });

  it('recognizes an attached image as the edit subject when the request omits the noun', () => {
    expect(rejectsUnfulfilledImageEditRequest({
      requestText: 'Could you crop this tighter?',
      requestHasImageInput: true,
      requestAuthoredByUser: true,
      turnMessages: [],
    })).toBe(true);
  });

  it('never rewrites a system-authored sleeptime-review turn that quotes an edit request', () => {
    const sleeptimeReviewPrompt = [
      'Review the day and propose durable memory writes.',
      'Source transcript (historical evidence):',
      '[partner] Can you edit this photo to remove the background and make it brighter?',
      '[companion] Sure, give me a second.',
      'Return strict JSON with keys "orient" and "memory_writes" (max 5).',
    ].join('\n');
    expect(rejectsUnfulfilledImageEditRequest({
      requestText: sleeptimeReviewPrompt,
      requestHasImageInput: false,
      requestAuthoredByUser: false,
      turnMessages: [],
    })).toBe(false);
    // The same text from a live user is still enforced.
    expect(rejectsUnfulfilledImageEditRequest({
      requestText: 'Can you edit this photo to remove the background and make it brighter?',
      requestHasImageInput: false,
      requestAuthoredByUser: true,
      turnMessages: [],
    })).toBe(true);
  });

  it('uses a named, user-visible correction', () => {
    expect(UNFULFILLED_IMAGE_EDIT_REQUEST_CORRECTION)
      .toContain('image_edit_execution_unconfirmed');
  });
});

describe('hasImageGenerationToolCallInTurn', () => {
  it('returns false when no image generation tool was called or only analyze ran', () => {
    expect(hasImageGenerationToolCallInTurn([])).toBe(false);
    expect(hasImageGenerationToolCallInTurn([
      fromAny({
        role: 'assistant',
        content: [{
          type: 'toolCall',
          id: 'analyze-1',
          name: 'generate_image',
          arguments: { action: 'analyze', input_urls: ['https://images.example.test/in.png'] },
        }],
      }),
      fromAny({
        role: 'toolResult',
        toolCallId: 'analyze-1',
        toolName: 'generate_image',
        content: [{ type: 'text', text: 'Vision review: sunny window.' }],
        details: { visionReview: { summary: 'sunny window' } },
        isError: false,
      }),
    ])).toBe(false);
  });

  it('returns true when selfie_create or generate_image generate/edit was called', () => {
    expect(hasImageGenerationToolCallInTurn([
      fromAny({
        role: 'assistant',
        content: [{
          type: 'toolCall',
          id: 'selfie-1',
          name: 'selfie_create',
          arguments: { prompt: 'warm daylight portrait' },
        }],
      }),
    ])).toBe(true);
    expect(hasImageGenerationToolCallInTurn([
      fromAny({
        role: 'toolResult',
        toolCallId: 'gen-1',
        toolName: 'generate_image',
        content: [{ type: 'text', text: 'generate_image generate failed: policy blocked' }],
        details: { isError: true },
        isError: true,
      }),
    ])).toBe(true);
  });

  it('counts a selfie that a script tried, and no other script', () => {
    const script = (...tools: string[]) => fromAny({
      role: 'toolResult',
      toolCallId: 'script-1',
      toolName: 'execute',
      content: [{ type: 'text', text: 'done' }],
      details: { durationMs: 5, withheldCount: 0, innerCalls: tools.map(tool => ({ tool, ok: false })) },
    });
    expect(hasImageGenerationToolCallInTurn([script('memory', 'selfie_create')])).toBe(true);
    expect(hasImageGenerationToolCallInTurn([script('generate_image')])).toBe(true);
    expect(hasImageGenerationToolCallInTurn([script('memory')])).toBe(false);
  });
});

describe('detectsUnbackedSelfieRoleplay', () => {
  it.each([
    ['Send me a selfie!', '*snaps a quick selfie and sends it over*'],
    ['Can you take a cozy morning selfie?', '*takes a mirror selfie by the window*'],
    ['Another selfie please?', '*selfie in soft afternoon light*'],
    ['Could I get a selfie?', '[selfie] Here you go!'],
    ['Show me a selfie', '[sends a selfie]'],
    ['send me a pic of you', '*holds the phone at arm\'s length and smiles*\nThere.'],
    ['Can you send a new photo?', '*tilts the camera down a little*'],
    ['pics please', '*photo sent*'],
    ['another one!', '*snaps one more picture*'],
    ['send me one more', '*takes another photo, laughing*'],
    ['send me a selfie', '*poses for the camera*'],
    ['Could I see a picture of you?', '*raises her phone and winks*'],
    ['How about a photo?', '[photo attached]'],
  ])('detects explicit selfie request paired with roleplay action: %s', (requestText, responseText) => {
    expect(detectsUnbackedSelfieRoleplay({
      requestText,
      responseText,
      requestAuthoredByUser: true,
    })).toBe(true);
  });

  it.each([
    ['Remember that selfie from yesterday?', '*smiles warmly* Yes, that selfie was fun!', true],
    ['Did you like my selfie?', '*grins* That was a great shot!', true],
    ["Don't take a selfie right now.", '*snaps a quick selfie*', true],
    ['Can you tell me how to take a selfie?', '*takes a quick selfie*', true],
    ['Send me a selfie!', 'I cannot take a selfie right now.', true],
    ["I'll send you a pic of the garden later", '*holds up her phone and waits*', true],
    ["Don't send me any more pics", '*lowers the camera*', true],
    ['That one more thing you said was funny', '*takes a photo of the moment*', true],
    ['Send me a pic!', '*laughs* Not before my coffee.', true],
    ['Take a look at this photo from my trip', '*holds the photo up to the light* Lovely.', true],
    ['Take a look at this photo', '*holds up her phone to see it better*', true],
    ['I want to show you a picture of my dog', '*lifts her eyes from her phone* Yes please!', true],
    ['I need to take a photo of my passport tomorrow', '*raises an eyebrow at her phone*', true],
    ['I will take a photo.', '*holds the camera out to you*', true],
    ['I posted another photo today', '*takes out her phone to look*', true],
    ['Another one!', '*takes another shot of espresso*', true],
    ['Can you show the bigger picture here?', '*holds up a mirror to the argument*', true],
    ['Send me a photo!', '*tilts her head, phone forgotten on the desk* Why?', true],
    ['Send me a selfie!', '*snaps a quick selfie*', false],
  ])('does not false-positive on past selfies, negated/how-to requests, prose, or system turns: %s', (
    requestText,
    responseText,
    requestAuthoredByUser,
  ) => {
    expect(detectsUnbackedSelfieRoleplay({
      requestText,
      responseText,
      requestAuthoredByUser,
    })).toBe(false);
  });

  it('reads a very long message quickly', () => {
    const started = performance.now();
    for (const filler of [' ', 'a', 'a ', 'one more ', 'take a ', '*', '*takes ']) {
      const text = filler.repeat(Math.ceil(100_000 / filler.length));
      detectsUnbackedSelfieRoleplay({ requestText: `one more${text}x`, responseText: text, requestAuthoredByUser: true });
      detectsUnbackedSelfieRoleplay({ requestText: 'send me a pic', responseText: text, requestAuthoredByUser: true });
    }
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});
