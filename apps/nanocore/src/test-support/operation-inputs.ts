import { randomUUID } from 'node:crypto';

import { createAppOpenApiDocument } from '../openapi.js';

/** One operation of the published App API document. */
export interface PublishedOperation {
  readonly id: string;
  readonly method: string;
  /** Input members that travel in the query string, for the operations whose body is a byte stream. */
  readonly query: readonly string[];
  /** Absent when the operation takes no JSON body. */
  readonly input: Schema | undefined;
}

type Schema = Readonly<Record<string, unknown>>;

// The in-source projection derives from the shared operation definitions at load time; the
// generated artifact it writes is a snapshot and is never a test input.
const document = createAppOpenApiDocument() as unknown as {
  readonly paths: Readonly<
    Record<
      string,
      Readonly<
        Record<
          string,
          {
            readonly parameters?: readonly { readonly in: string; readonly name: string }[];
            readonly requestBody?: {
              readonly content: Readonly<Record<string, { readonly schema?: Schema }>>;
            };
          }
        >
      >
    >
  >;
  readonly components: { readonly schemas: Readonly<Record<string, Schema>> };
};

const PREFIX = '/api/app/operations/';

/** Every operation that the published App API document offers. */
export const PUBLISHED_OPERATIONS: readonly PublishedOperation[] = Object.entries(document.paths)
  .filter(([path]) => path.startsWith(PREFIX))
  .flatMap(([path, methods]) =>
    Object.entries(methods).map(([method, operation]) => ({
      id: path.slice(PREFIX.length),
      method: method.toUpperCase(),
      query: (operation.parameters ?? [])
        .filter((parameter) => parameter.in === 'query')
        .map((parameter) => parameter.name),
      input: operation.requestBody?.content['application/json']?.schema,
    }))
  );

const DIGEST = `sha256:${'0'.repeat(64)}`;

/** Text forms that the published input patterns accept; the first match is used. */
const TEXT = [
  'sample',
  DIGEST,
  '2099-01-01T00:00:00.000Z',
  'sample@example.invalid',
  'sample.md',
  '@sources/sample.md',
  'text/plain',
  'agents/sample.agent.jsonc',
  '0'.repeat(40),
  '0'.repeat(64),
  'v1.0.0',
  '1',
  'https://example.invalid/',
  'aGVsbG8=',
  `${'A'.repeat(59)}=`,
  `${'A'.repeat(86)}==`,
  `kp_${'0'.repeat(64)}`,
  `wsl_${'0'.repeat(32)}`,
];

function text(schema: Schema): string {
  const pattern = typeof schema.pattern === 'string' ? new RegExp(schema.pattern) : /^/;
  const identifier = `${/^\^([a-z]+_)/.exec(String(schema.pattern))?.[1] ?? ''}00000000-0000-7000-8000-000000000000`;
  const minimum = Number(schema.minLength ?? 0);
  const found = [
    ...(schema.format === 'uuid' ? [randomUUID()] : []),
    ...(schema.format === 'uri' ? ['https://example.invalid/'] : []),
    ...(schema.format === 'date-time' ? ['2099-01-01T00:00:00.000Z'] : []),
    ...TEXT,
    identifier,
    randomUUID(),
  ].find((value) => value.length >= minimum && pattern.test(value));
  return found ?? 'sample'.padEnd(minimum, 'x');
}

/** Builds the smallest value that one published JSON schema describes. */
function sample(schema: Schema, scope: Schema): unknown {
  if (typeof schema.$ref === 'string') {
    const name = schema.$ref.split('/').at(-1)!;
    const definitions = scope.$defs as Record<string, Schema> | undefined;
    return sample(definitions?.[name] ?? document.components.schemas[name] ?? {}, scope);
  }
  if ('const' in schema) return schema.const;
  if (Array.isArray(schema.enum)) return schema.enum[0];
  for (const choice of ['oneOf', 'anyOf'] as const)
    if (Array.isArray(schema[choice])) return sample((schema[choice] as Schema[])[0]!, scope);
  switch (Array.isArray(schema.type) ? schema.type[0] : schema.type) {
    case 'object': {
      const properties = (schema.properties ?? {}) as Record<string, Schema>;
      return Object.fromEntries(
        ((schema.required ?? []) as string[]).map((name) => [
          name,
          sample(properties[name] ?? {}, scope),
        ])
      );
    }
    case 'array':
      return Array.from({ length: Number(schema.minItems ?? 0) }, () =>
        sample((schema.items ?? {}) as Schema, scope)
      );
    case 'integer':
    case 'number':
      return Number(schema.minimum ?? Number(schema.exclusiveMinimum ?? 0) + 1);
    case 'boolean':
      return false;
    case 'string':
      return text(schema);
    default:
      return {};
  }
}

/**
 * Builds one well-formed input of a published operation, with the members that a case fixes.
 *
 * The other members name nothing that exists; a case that checks a refusal needs no more.
 */
export function publishedInput(
  operation: PublishedOperation,
  fixed: Readonly<Record<string, unknown>> = {}
): Record<string, unknown> {
  const schema = operation.input?.$ref
    ? document.components.schemas[String(operation.input.$ref).split('/').at(-1)!]!
    : (operation.input ?? {});
  const properties = (schema.properties ?? {}) as Record<string, unknown>;
  const input = (schema.type === 'object' ? sample(schema, schema) : {}) as Record<string, unknown>;
  for (const [name, value] of Object.entries(fixed)) if (name in properties) input[name] = value;
  return input;
}

/** Reports whether callers of this operation select a Workspace by its identity. */
export function namesWorkspace(operation: PublishedOperation): boolean {
  return operation.query.includes('workspaceId') || 'workspaceId' in inputProperties(operation);
}

function inputProperties(operation: PublishedOperation): Record<string, unknown> {
  const reference = operation.input?.$ref;
  const schema = reference
    ? document.components.schemas[String(reference).split('/').at(-1)!]
    : operation.input;
  return (schema?.properties ?? {}) as Record<string, unknown>;
}
