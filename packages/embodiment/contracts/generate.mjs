// Writes the TypeScript types that follow from the schemas into types.ts. With --check it only says whether they still do.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const HERE = import.meta.dirname;
const TARGET = join(HERE, 'types.ts');
/** Words that say which values are right, but nothing that a type could say. Any other word that is not handled is an error. */
const BEYOND_TYPES = new Set([
  '$schema', '$id', '$defs', 'title', 'description', 'pattern', 'minimum', 'maximum', 'minLength', 'maxLength', 'minItems', 'maxItems', 'uniqueItems',
  'maxProperties', 'not', 'if', 'then', 'else', 'allOf',
]);

/** Every schema by its name. */
export function readSchemas() {
  return Object.fromEntries(readdirSync(join(HERE, 'schemas')).sort().map(file => [file, JSON.parse(readFileSync(join(HERE, 'schemas', file), 'utf8'))]));
}

/** `snapshot.schema.json#/$defs/id` becomes `SnapshotId`. */
function nameOf(schemas, file, pointer) {
  if (!pointer) return schemas[file].title;
  const words = `${file.replace('.schema.json', '')}-${pointer.replace('/$defs/', '')}`;
  return words.replace(/(?:^|-)(.)/gu, (_, letter) => letter.toUpperCase());
}

export function typesOf(schemas) {
  const quote = word => `'${word}'`;
  const member = type => (/ \| /u.test(type) && !/^[{(]/u.test(type) ? `(${type})` : type);
  const resolve = (file, ref) => {
    const [other, pointer] = ref.split('#');
    return [other || file, pointer];
  };
  const literal = value => (typeof value === 'string' ? quote(value) : String(value));
  const keysOf = (file, names) => {
    if (names.enum) return names.enum;
    if (!names.$ref) return null;
    const [other, pointer] = resolve(file, names.$ref);
    return keysOf(other, pointer.split('/').slice(1).reduce((at, key) => at[key], schemas[other]));
  };

  const typeOf = (file, schema, at) => {
    const handled = new Set();
    const has = key => { if (schema[key] === undefined) return false; handled.add(key); return true; };
    const inner = (one, key) => typeOf(file, one, `${at}/${key}`);
    let type;
    if (has('$ref')) type = nameOf(schemas, ...resolve(file, schema.$ref));
    else if (has('const')) type = literal(schema.const);
    else if (has('enum')) type = schema.enum.map(literal).join(' | ');
    else if (has('oneOf')) type = schema.oneOf.map((one, index) => inner(one, index)).join('\n  | ');
    else if (has('type')) {
      switch (schema.type) {
        case 'string': case 'boolean': case 'number': type = schema.type; break;
        case 'integer': type = 'number'; break;
        case 'array':
          if (has('prefixItems')) {
            has('items');
            type = `readonly [${schema.prefixItems.map(inner).join(', ')}]`;
          } else if (has('items')) type = `readonly ${member(inner(schema.items, 'items'))}[]`;
          break;
        case 'object': {
          has('additionalProperties');
          if (has('propertyNames')) {
            const keys = keysOf(file, schema.propertyNames);
            const { $ref } = schema.propertyNames;
            const names = $ref ? nameOf(schemas, ...resolve(file, $ref)) : keys?.map(quote).join(' | ');
            const value = inner(schema.additionalProperties, '*');
            type = keys ? `{ readonly [Key in ${names}]?: ${value} }` : `{ readonly [key: string]: ${value} }`;
          } else if (has('properties')) {
            has('required');
            if (schema.additionalProperties !== false) throw new Error(`${file}${at}: this object is open`);
            type = `{ ${Object.entries(schema.properties).map(([key, one]) => `readonly ${key}${schema.required.includes(key) ? '' : '?'}: ${inner(one, key)}`).join('; ')} }`;
          } else if (schema.additionalProperties === false) type = 'Readonly<Record<never, never>>';
          break;
        }
      }
    }
    const strange = Object.keys(schema).filter(key => !handled.has(key) && !BEYOND_TYPES.has(key));
    if (!type || strange.length > 0) throw new Error(`${file}${at}: no type for ${strange.join(', ') || 'this'}`);
    return type;
  };

  const lines = ['// Written by generate.mjs from the schemas. Change those, and run it again.'];
  for (const [file, schema] of Object.entries(schemas)) {
    for (const [key, one] of Object.entries(schema.$defs ?? {})) lines.push(`type ${nameOf(schemas, file, `/$defs/${key}`)} = ${typeOf(file, one, `/$defs/${key}`)};`);
    if (file !== 'common.schema.json') lines.push(`export type ${schema.title} = ${typeOf(file, schema, '')};`);
  }
  return `${lines.join('\n')}\n`;
}

if (import.meta.filename === process.argv[1]) {
  const types = typesOf(readSchemas());
  if (!process.argv.includes('--check')) writeFileSync(TARGET, types);
  else if (readFileSync(TARGET, 'utf8') !== types) {
    console.error('types.ts is not what the schemas say. Run generate.mjs.');
    process.exitCode = 1;
  }
}
