// ── Tool Argument Validation ──
// pi checks a tool call against the tool's JSON schema and converts loosely typed
// values first. Some of its conversions keep what the model said ("3" for 3).
// Others make a value up: "" becomes 0, 3.5 becomes 3, null becomes "null" and one
// value becomes a list. Such a call must not run. It goes back to the model as an
// ordinary validation failure, which the model can correct.

import {
  validateToolArguments as validateWithPi,
  type JsonObject,
  type Tool,
} from '@earendil-works/pi-ai';
import { isRecord } from '../../shared/utils/types.js';

const REFUSAL_PREFIX = 'Validation failed for tool ';
const MAX_ECHOED_VALUE_CHARS = 80;

/** The arguments to execute a tool with. Throws `Validation failed for tool "…"` when there are none. */
export function validateToolArguments(
  tool: { name: string; parameters: unknown },
  sent: unknown,
): Record<string, unknown> {
  // The whole schema decides whether the call may run. The shape of its action converts and explains it.
  const parameters = schemaOfSentAction(tool.parameters, sent);
  const decided = convertWithPi(tool.name, tool.parameters, sent);
  const shaped = convertWithPi(tool.name, parameters, sent);
  if ('refusal' in shaped) throw new Error(nameEveryAllowedValue(shaped.refusal, parameters));
  if ('refusal' in decided) throw new Error(nameEveryAllowedValue(decided.refusal, tool.parameters));

  const inventions = findInventedValues(sent, shaped.converted, [parameters], '');
  if (inventions.length > 0) {
    throw new Error(
      `${REFUSAL_PREFIX}"${tool.name}":\n${inventions.join('\n')}`
      + `\n\nReceived arguments:\n${JSON.stringify(sent, null, 2)}`,
    );
  }
  return shaped.converted as Record<string, unknown>;
}

function convertWithPi(
  name: string,
  parameters: unknown,
  sent: unknown,
): { converted: unknown } | { refusal: string } {
  try {
    return {
      converted: validateWithPi(
        { name, description: '', parameters: parameters as Tool['parameters'] },
        { type: 'toolCall', id: '', name, arguments: sent as JsonObject },
      ),
    };
  } catch (error) {
    if (error instanceof Error && error.message.startsWith(REFUSAL_PREFIX)) return { refusal: error.message };
    throw error;
  }
}

/**
 * An action tool's schema without the shapes of its other actions. In a union pi does not drop a null
 * sent for a field that may be left out, and it explains a refusal by one branch of its own choice,
 * which can belong to an action the model did not ask for.
 */
function schemaOfSentAction(parameters: unknown, sent: unknown): unknown {
  if (!isRecord(parameters) || !Array.isArray(parameters.anyOf) || !isRecord(sent)) return parameters;
  const shapes = parameters.anyOf.filter(shape => (
    childSchemas([shape], 'action').some(action => isRecord(action) && action.const === sent.action)
  ));
  if (shapes.length === 0) return parameters;
  return shapes.length === 1 ? shapes[0] : { ...parameters, anyOf: shapes };
}

/** pi names only the first of several allowed literals, which reads as the one to send. */
function nameEveryAllowedValue(message: string, parameters: unknown): string {
  return message.replace(/^ {2}- (\S+): expected (.+)$/gmu, (line, path: string, named: string) => {
    const allowed = new Set(path.split('.')
      .reduce<readonly unknown[]>((schemas, key) => (
        childSchemas(schemas, /^\d+$/u.test(key) ? Number(key) : key)
      ), [parameters])
      .flatMap(withBranches)
      .flatMap(schema => (Object.hasOwn(schema, 'const') ? [JSON.stringify(schema.const)] : [])));
    return allowed.size > 1 && allowed.has(named)
      ? `  - ${path}: expected one of [${[...allowed].join(',')}]`
      : line;
  });
}

/** One line for each converted value that no longer says what the model sent. */
function findInventedValues(
  sent: unknown,
  converted: unknown,
  schemas: readonly unknown[],
  path: string,
): string[] {
  if (Array.isArray(sent) && Array.isArray(converted) && sent.length === converted.length) {
    return sent.flatMap((item, index) => (
      findInventedValues(item, converted[index], childSchemas(schemas, index), `${path}${index}.`)
    ));
  }
  if (isRecord(sent) && isRecord(converted)) {
    return Object.keys({ ...sent, ...converted }).flatMap((key) => (
      // pi drops a null sent for a field that may be left out.
      sent[key] === null && !Object.hasOwn(converted, key)
        ? []
        : findInventedValues(sent[key], converted[key], childSchemas(schemas, key), `${path}${key}.`)
    ));
  }
  if (sent === converted) return [];
  const types = schemas.flatMap(withBranches).flatMap(schema => schema.type);
  if (isSameValue(sent, converted, types)) return [];
  const received = String(JSON.stringify(sent)).slice(0, MAX_ECHOED_VALUE_CHARS);
  return [
    `  - ${path.slice(0, -1) || 'root'}: must be sent as ${describeType(converted, types)}, got ${received}`,
  ];
}

function describeType(converted: unknown, types: readonly unknown[]): string {
  if (Array.isArray(converted)) return 'an array';
  return typeof converted === 'number' && !types.includes('number')
    ? 'an integer'
    : `a ${typeof converted}`;
}

/** Whether a value was only rewritten to one of the schema's types, without gaining or losing anything. */
function isSameValue(sent: unknown, converted: unknown, types: readonly unknown[]): boolean {
  switch (typeof converted) {
    case 'number':
      return (types.includes('number') || types.includes('integer'))
        && (typeof sent === 'boolean' || (typeof sent === 'string' && sent.trim() !== ''))
        && Number(sent) === converted;
    case 'boolean':
      return types.includes('boolean')
        && (sent === String(converted) || sent === Number(converted));
    case 'string':
      // A larger integer already lost digits when the call was parsed, so its text is not
      // the id the model meant (Discord ids are the common case).
      return types.includes('string')
        && (typeof sent === 'boolean'
          || (typeof sent === 'number' && !(Number.isInteger(sent) && !Number.isSafeInteger(sent))))
        && String(sent) === converted;
    default:
      return false;
  }
}

/** What the schemas say about one member. Empty for a key they do not name: its value must stay as sent. */
function childSchemas(schemas: readonly unknown[], key: string | number): unknown[] {
  return schemas.flatMap(withBranches).flatMap((schema) => {
    if (typeof key === 'number') {
      return [Array.isArray(schema.items) ? schema.items[key] : schema.items];
    }
    return isRecord(schema.properties) && Object.hasOwn(schema.properties, key)
      ? [schema.properties[key]]
      : [schema.additionalProperties];
  });
}

/** A schema together with every branch of its unions and intersections. */
function withBranches(schema: unknown): Record<string, unknown>[] {
  if (!isRecord(schema)) return [];
  const branches = [schema.anyOf, schema.oneOf, schema.allOf].filter(Array.isArray).flat();
  return [schema, ...branches.flatMap(withBranches)];
}
