import { Type } from '@sinclair/typebox';
import { describe, expect, it } from 'vitest';
import { validateToolArguments } from './tool-argument-validation.js';

const Mode = Type.Union([Type.Literal('read'), Type.Literal('write')]);

const SCHEMA = Type.Object({
  text: Type.Optional(Type.String()),
  id: Type.Optional(Type.String()),
  count: Type.Optional(Type.Integer()),
  ratio: Type.Optional(Type.Number()),
  flag: Type.Optional(Type.Boolean()),
  mode: Type.Optional(Mode),
  tags: Type.Optional(Type.Array(Type.String())),
  numbers: Type.Optional(Type.Array(Type.Integer())),
  nested: Type.Optional(Type.Object({ limit: Type.Integer() }, { additionalProperties: false })),
  labels: Type.Optional(Type.Record(Type.String(), Type.String())),
  metadata: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
});

const REQUIRED = Type.Object({
  text: Type.String(),
  count: Type.Integer(),
  flag: Type.Boolean(),
});

const ACTIONS = Type.Union([
  Type.Object({ action: Type.Literal('list'), limit: Type.Optional(Type.Integer()) }),
  Type.Object({ action: Type.Literal('read'), id: Type.String() }),
]);

/** Two shapes share an action, as notify's `send_companion` does. */
const SHARED_ACTION = Type.Union([
  Type.Object({ action: Type.Literal('brief'), message: Type.String() }),
  Type.Object({ action: Type.Literal('relay'), dyad: Type.String(), intent: Type.String() }),
  Type.Object({ action: Type.Literal('relay'), dyad: Type.String(), message: Type.String() }),
  Type.Object({
    action: Type.Literal('request'),
    approval_reference: Type.String(),
    note: Type.Optional(Type.String()),
    kind: Type.Optional(Type.Literal('external')),
  }),
]);

function validate(args: unknown, parameters: unknown = SCHEMA): Record<string, unknown> {
  return validateToolArguments({ name: 'probe', parameters }, args);
}

describe('validateToolArguments', () => {
  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ['an integer sent as text', { count: '3' }, { count: 3 }],
    ['a number sent as text', { ratio: '0.75' }, { ratio: 0.75 }],
    ['an exponent sent as text', { ratio: '1e3' }, { ratio: 1000 }],
    ['a boolean sent as text', { flag: 'false' }, { flag: false }],
    ['a boolean sent as 1', { flag: 1 }, { flag: true }],
    ['a number sent as true', { count: true }, { count: 1 }],
    ['text sent as a number', { text: 42 }, { text: '42' }],
    ['text sent as a boolean', { text: true }, { text: 'true' }],
    ['list items sent as text', { numbers: ['1', 2] }, { numbers: [1, 2] }],
    ['a nested field sent as text', { nested: { limit: '5' } }, { nested: { limit: 5 } }],
    ['null for a field that may be left out', { count: null, flag: true }, { flag: true }],
    ['keys the schema does not name', { extra: { a: [1, null] } }, { extra: { a: [1, null] } }],
    ['free-form values', { metadata: { a: 1, b: null } }, { metadata: { a: 1, b: null } }],
  ])('accepts %s', (_name, sent, expected) => {
    expect(validate(sent)).toEqual(expected);
    // Plain JSON schemas reach the validator after the gateway hop; TypeBox ones before it.
    expect(validate(sent, structuredClone(SCHEMA))).toEqual(expected);
  });

  it.each<[string, Record<string, unknown>, string]>([
    ['empty text for an integer', { count: '' }, 'count'],
    ['blank text for a number', { ratio: ' ' }, 'ratio'],
    ['a word for a number', { ratio: 'true' }, 'ratio'],
    ['a fraction for an integer', { count: 3.5 }, 'count'],
    ['a fraction sent as text for an integer', { count: '3.5' }, 'count'],
    ['an infinite number sent as text', { ratio: '1e999' }, 'ratio'],
    ['another spelling of a boolean', { flag: 'TRUE' }, 'flag'],
    ['a digit sent as text for a boolean', { flag: '1' }, 'flag'],
    ['another spelling of an enum value', { mode: 'READ' }, 'mode'],
    ['one text value for a list', { tags: 'everyone' }, 'tags'],
    ['one number for a list', { numbers: 7 }, 'numbers'],
    ['null inside a list', { tags: [null] }, 'tags.0'],
    ['a list for text', { text: ['a'] }, 'text'],
    ['a number whose digits JSON already lost', { id: Number('123456789012345678') }, 'id'],
    ['a number in a map of texts', { labels: { a: 1 } }, 'labels.a'],
    ['an unknown key in a closed object', { nested: { limit: 1, admin: true } }, 'nested.admin'],
    ['a missing nested field', { nested: {} }, 'nested.limit'],
  ])('refuses %s', (_name, sent, path) => {
    for (const parameters of [SCHEMA, structuredClone(SCHEMA)]) {
      expect(() => validate(sent, parameters))
        .toThrow(new RegExp(`^Validation failed for tool "probe":\\n {2}- ${path}: `));
    }
  });

  it.each([
    ['text', { text: null, count: 1, flag: true }],
    ['count', { text: 'a', count: null, flag: true }],
    ['flag', { text: 'a', count: 1, flag: null }],
  ])('refuses null for the required field %s', (field, sent) => {
    expect(() => validate(sent, REQUIRED)).toThrow(`  - ${field}: `);
  });

  it('tells the model which type each refused field needs and what it sent', () => {
    expect(() => validate({ text: null, count: 3.5, flag: null }, REQUIRED)).toThrow([
      'Validation failed for tool "probe":',
      '  - text: must be sent as a string, got null',
      '  - count: must be sent as an integer, got 3.5',
      '  - flag: must be sent as a boolean, got null',
      '',
      'Received arguments:',
      '{',
    ].join('\n'));
    expect(() => validate({ ratio: '', tags: 'all' })).toThrow([
      '  - ratio: must be sent as a number, got ""',
      '  - tags: must be sent as an array, got "all"',
    ].join('\n'));
  });

  it('names every allowed value of a field, so the model does not take the first for the only one', () => {
    const modes = Type.Object({ modes: Type.Array(Mode) });
    expect(() => validate({ mode: 'edit' })).toThrow('  - mode: expected one of ["read","write"]\n');
    expect(() => validate({ modes: ['read', 'edit'] }, modes)).toThrow('  - modes.1: expected one of ["read","write"]\n');
    expect(() => validate({ mode: 'edit' }, Type.Object({ mode: Type.Literal('read') }))).toThrow('  - mode: expected "read"\n');
  });

  it('converts inside the matching branch of an action union', () => {
    expect(validate({ action: 'list', limit: '5' }, ACTIONS)).toEqual({ action: 'list', limit: 5 });
    expect(validate({ action: 'read', id: 7 }, ACTIONS)).toEqual({ action: 'read', id: '7' });
    expect(() => validate({ action: 'list', limit: '' }, ACTIONS)).toThrow('Validation failed');
  });

  it('explains a refused call by the shapes of the action it chose', () => {
    expect(() => validate({ action: 'brief' }, SHARED_ACTION))
      .toThrow('Validation failed for tool "probe":\n  - message: missing\n\n');
    expect(() => validate({ action: 'relay', dyad: 'd1' }, SHARED_ACTION))
      .toThrow(/^Validation failed for tool "probe":\n {2}- (?:intent|message): missing\n\n/u);
    expect(() => validate({ action: 'announce' }, SHARED_ACTION))
      .toThrow('  - action: expected one of ["brief","relay","request"]\n');
    expect(validate({ action: 'relay', dyad: 'd1', message: 'hi' }, SHARED_ACTION))
      .toEqual({ action: 'relay', dyad: 'd1', message: 'hi' });
  });

  it('converts by the shape of the chosen action, but runs only what the whole schema accepts', () => {
    const request = { action: 'request', approval_reference: 'a1' };
    expect(validate({ ...request, note: null }, SHARED_ACTION)).toEqual(request);
    expect(() => validate({ ...request, kind: null }, SHARED_ACTION)).toThrow('Validation failed for tool "probe":');
  });

  it('converts only to a type the schema names', () => {
    const untyped = { type: 'object', properties: { v: { enum: ['5'] } }, required: ['v'] };
    expect(() => validate({ v: 5 }, untyped)).toThrow('  - v: ');
    expect(validate({ v: '5' }, untyped)).toEqual({ v: '5' });
  });

  it.each([['a list', ['a']], ['text', 'a'], ['null', null], ['nothing', undefined]])(
    'refuses %s in place of an arguments object',
    (_name, sent) => {
      expect(() => validate(sent)).toThrow('Validation failed for tool "probe":');
    },
  );

  it('leaves the arguments it was given untouched', () => {
    const sent = { count: '3', nested: { limit: '5' }, flag: null };
    validate(sent);
    expect(sent).toEqual({ count: '3', nested: { limit: '5' }, flag: null });
  });
});
