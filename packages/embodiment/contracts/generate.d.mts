export type Schemas = Record<string, Record<string, unknown>>;
export function readSchemas(): Schemas;
export function typesOf(schemas: Schemas): string;
