import { fromAny } from '@total-typescript/shoehorn';
import { describe, expect, it } from 'vitest';
import {
  GENERATED_IMAGE_ATTACHMENT_LIMIT,
  selectGeneratedImageAssetsForDelivery,
  stripBareGeneratedImageFileNameLines,
} from './delivery-selection.js';

function imageResult(toolName: string, fileName: string) {
  return {
    message: { toolName, toolCallId: `call-${fileName}` },
    result: {
      provider: 'fal' as const,
      mode: 'create' as const,
      fallbackUsed: false,
      images: [{
        url: `https://images.example.test/${fileName}`,
        fileName,
      }],
    },
  };
}

describe('selectGeneratedImageAssetsForDelivery', () => {
  it('falls back to the last successful result from each image tool when no fileName is referenced', () => {
    const imageResults = [
      imageResult('selfie_create', 'selfie-draft.png'),
      imageResult('generate_image', 'scene-draft.png'),
      imageResult('selfie_create', 'selfie-final.png'),
      imageResult('generate_image', 'scene-final.png'),
    ];

    const selected = selectGeneratedImageAssetsForDelivery({
      imageResults,
      turnMessages: [fromAny({
        role: 'assistant',
        content: [{ type: 'text', text: 'Here are the images I settled on.' }],
      })],
    });

    expect([...selected].map(asset => asset.fileName)).toEqual([
      'selfie-final.png',
      'scene-final.png',
    ]);
  });

  it('caps explicitly referenced generated image attachments per turn', () => {
    const imageResults = Array.from(
      { length: GENERATED_IMAGE_ATTACHMENT_LIMIT + 1 },
      (_, index) => imageResult('generate_image', `selection-${index + 1}.png`),
    );
    const reply = imageResults
      .map(entry => entry.result.images[0]!.fileName)
      .join(' ');

    const selected = selectGeneratedImageAssetsForDelivery({
      imageResults,
      turnMessages: [fromAny({
        role: 'assistant',
        content: [{ type: 'text', text: reply }],
      })],
    });

    expect([...selected].map(asset => asset.fileName)).toEqual([
      'selection-1.png',
      'selection-2.png',
      'selection-3.png',
      'selection-4.png',
    ]);
  });

  it('uses only the latest asset when repeated provider results reuse a fileName', () => {
    const first = imageResult('selfie_create', 'output.png');
    const latest = imageResult('selfie_create', 'output.png');

    const selected = selectGeneratedImageAssetsForDelivery({
      imageResults: [first, latest],
      turnMessages: [fromAny({
        role: 'assistant',
        content: [{ type: 'text', text: 'I picked `output.png`.' }],
      })],
    });

    expect([...selected]).toEqual([latest.result.images[0]]);
  });

  it('uses the supplied generation order for fallback selection', () => {
    const olderRecovered = imageResult('selfie_create', 'older-draft.png');
    const newerTranscript = imageResult('selfie_create', 'newer-final.png');

    const selected = selectGeneratedImageAssetsForDelivery({
      imageResults: [olderRecovered, newerTranscript],
      turnMessages: [fromAny({
          role: 'assistant',
          content: [{ type: 'text', text: 'This one feels right.' }],
      })],
    });

    expect([...selected]).toEqual([newerTranscript.result.images[0]]);
  });
});

describe('stripBareGeneratedImageFileNameLines', () => {
  it('strips bare generated hash filename lines while preserving surrounding prose', () => {
    const reply = [
      'Just snapped this by the window.',
      '',
      'a1b2c3d4e5f678901234567890abcdef.jpg',
      '',
      'Hope the lighting feels cozy.',
    ].join('\n');

    expect(stripBareGeneratedImageFileNameLines(reply, ['a1b2c3d4e5f678901234567890abcdef.jpg'])).toBe([
      'Just snapped this by the window.',
      '',
      'Hope the lighting feels cozy.',
    ].join('\n'));
  });

  it('strips backtick, bracket, emphasized, and markdown-wrapped attached filename lines', () => {
    const reply = [
      '`selection-1.png`',
      '[selection-2.png]',
      '![sketch](a1b2c3d4e5f678901234567890abcdef-1234abcd.jpg)',
      'Picked these two!',
    ].join('\n');

    expect(stripBareGeneratedImageFileNameLines(reply, ['selection-1.png', 'selection-2.png']))
      .toBe('Picked these two!');
  });

  it('returns an empty string when the entire reply is a bare generated filename line', () => {
    expect(stripBareGeneratedImageFileNameLines(
      'a1b2c3d4e5f678901234567890abcdef.jpg',
      ['a1b2c3d4e5f678901234567890abcdef.jpg'],
    )).toBe('');
  });

  it('leaves normal prose and inline filename mentions byte-for-byte unchanged', () => {
    const reply = '  The second one feels warmer — output.png works best.  ';
    expect(stripBareGeneratedImageFileNameLines(reply, ['output.png'])).toBe(reply);
  });
});
