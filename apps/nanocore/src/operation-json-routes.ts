import {
  COMPOSER_TRANSCRIBE_MAX_BODY_BYTES,
  isJsonOperationId,
  type JsonOperationId,
  OPERATION_DEFINITIONS,
  type OperationDefinition,
  operationUsesBootstrapSecret,
} from '@openkit/app-api-schemas';
import { RequestIdSchema } from '@openkit/protocol';
import type { Context, Hono } from 'hono';
import { asOperationError } from './api-errors.js';
import { captureRetryContext } from './auth/capture-retry-context.js';
import type { AuthVariables } from './auth/middleware.js';
import { decodeTranscriptionAudio } from './llm/audio-transcription.js';
import { registerAppApiRoute } from './openapi.js';
import { parseOperationInput } from './operation-admission.js';
import type { OperationInvocationContext } from './operation-contract.js';
import {
  OperationError,
  projectOperationError,
  WORKSPACE_ACCESS_DENIED,
} from './operation-error.js';
import type { EntryPort } from './operation-invocation.js';

type RouteContext = Context<{ Variables: AuthVariables }>;

/** Handles an operation whose request body is a stream of files instead of JSON. */
export type FileBodyHandler = (
  context: RouteContext,
  requestId: string | undefined
) => Promise<Response>;

/** Registers one HTTP route for each JSON operation. The invoker validates and admits every call. */
export function registerOperationJsonRoutes(input: {
  readonly app: Hono<{ Variables: AuthVariables }>;
  readonly invoke: EntryPort;
  readonly fileBodies: Readonly<Partial<Record<JsonOperationId, FileBodyHandler>>>;
  readonly trackMutating?:
    | (<R>(id: JsonOperationId, run: () => Promise<R>) => Promise<R>)
    | undefined;
}): void {
  for (const [id, declared] of Object.entries(OPERATION_DEFINITIONS)) {
    if (!isJsonOperationId(id)) continue;
    const definition: OperationDefinition = declared;
    registerAppApiRoute(input.app, id, async (c) => {
      // Set the header first, so that every later response and error has the same cache policy.
      c.res.headers.set('Cache-Control', 'no-store');
      try {
        requireSameRetryIdentity(c);
        const bootstrap = operationUsesBootstrapSecret(definition);
        if (bootstrap && c.get('bootstrapSecretAdmission') !== true)
          throw new OperationError('core.auth.unauthenticated', 'Authentication required.', 401);
        const requestId = readRequestId(definition, c.req.header('x-openkit-request-id'));
        if (
          definition.binaryRequestBody &&
          c.req.header('content-type') === definition.binaryRequestBody.mediaType
        ) {
          const handler = input.fileBodies[id];
          if (!handler)
            throw new OperationError(
              'operation_storage_unavailable',
              'File storage is unavailable.',
              503
            );
          return definition.mutating && input.trackMutating
            ? await input.trackMutating(id, () => handler(c, requestId))
            : await handler(c, requestId);
        }
        const args = bindRequestId(id, definition, await readOperationBody(c, id), requestId);
        const entry: OperationInvocationContext = bootstrap
          ? { kind: 'bootstrap', delivery: 'human', signal: c.req.raw.signal }
          : {
              kind: 'public',
              actor: c.get('actor'),
              delivery: 'human',
              signal: c.req.raw.signal,
              ...(requestId === undefined ? {} : { publicRequestId: requestId }),
            };
        if (id === 'composer.transcribe') {
          parseOperationInput(definition, args, entry);
          if (typeof args.audio === 'string') decodeTranscriptionAudio(args.audio);
        }
        let status: 200 | 201 | 202 | 204 = definition.successStatus;
        const output = await input.invoke(id, args, {
          ...entry,
          observeSuccessStatus: (observed) => {
            status = observed;
          },
        });
        return status === 204 ? c.body(null, 204) : c.json(output, status);
      } catch (error) {
        return asOperationError(error, projectOperationError(error), c.get('actor'));
      }
    });
  }

  // Unmatched operation POSTs (including retired IDs) return a typed operation error (A-EVO-44).
  input.app.post('/api/app/operations/*', async (c) => {
    c.res.headers.set('Cache-Control', 'no-store');
    try {
      requireSameRetryIdentity(c);
      const id = c.req.path.slice('/api/app/operations/'.length);
      await input.invoke(id as JsonOperationId, undefined, {
        kind: 'public',
        actor: c.get('actor'),
        delivery: 'human',
        signal: c.req.raw.signal,
      });
      throw new OperationError('unsupported_operation', 'Unknown operation.', 400);
    } catch (error) {
      return asOperationError(error, projectOperationError(error), c.get('actor'));
    }
  });
}

/** A client that retries must still be the person and session that was refused. */
function requireSameRetryIdentity(c: RouteContext): void {
  const presented = c.req.header('x-openkit-retry-context');
  if (presented === undefined || presented === captureRetryContext(c.get('actor'))) return;
  const { code, message, status } = WORKSPACE_ACCESS_DENIED;
  throw new OperationError(code, message, status);
}

/** Admits the identity of a request once for every operation, before an owner stores or compares it. */
function readRequestId(
  definition: OperationDefinition,
  presented: string | undefined
): string | undefined {
  if (presented === undefined || RequestIdSchema.safeParse(presented).success) return presented;
  throw new OperationError(
    definition.invalidInputCode ?? 'invalid_request',
    'The header x-openkit-request-id does not hold a UUID.',
    400
  );
}

/** Gives a mutation the identity of its request, and refuses a different one in the input. */
export function bindRequestId(
  id: JsonOperationId,
  definition: OperationDefinition,
  body: unknown,
  requestId: string | undefined
): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body))
    throw new OperationError(
      definition.invalidInputCode ?? 'invalid_request',
      'Invalid operation input.',
      400
    );
  const args = body as Record<string, unknown>;
  if (!definition.mutating) return args;
  if (
    id !== 'administration.attempt-abandon' &&
    Object.hasOwn(args, 'requestId') &&
    args.requestId !== requestId
  )
    throw new OperationError(
      'bound_input_conflict',
      'The input names another requestId than the request.',
      403
    );
  return 'requestId' in definition.inputSchema.shape ? { ...args, requestId } : args;
}

const VAULT_SECRET_BODY_LIMITED_OPERATIONS: ReadonlySet<string> = new Set([
  'vault.user-secret-create',
  'vault.user-secret-rotate',
  'vault.secret-create',
  'vault.secret-rotate',
  'vault.server-mcp-secret-create',
  'vault.server-mcp-secret-rotate',
]);
const VAULT_SECRET_MAX_BODY_BYTES = 512 * 1024;

/** Reads JSON, enforcing pre-parse byte limits on bounded operations including bodies without Content-Length. */
async function readOperationBody(
  c: Context<{ Variables: AuthVariables }>,
  id: string
): Promise<unknown> {
  const maxBodyBytes =
    id === 'composer.transcribe'
      ? COMPOSER_TRANSCRIBE_MAX_BODY_BYTES
      : VAULT_SECRET_BODY_LIMITED_OPERATIONS.has(id)
        ? VAULT_SECRET_MAX_BODY_BYTES
        : null;
  if (maxBodyBytes === null) {
    return c.req.json().catch((error: unknown) => {
      if (error instanceof SyntaxError) return null;
      throw error;
    });
  }
  const tooLargeMessage =
    id === 'composer.transcribe'
      ? 'Transcription audio exceeds the size limit.'
      : 'Vault secret request exceeds the 512 KiB size limit.';
  const declared = c.req.header('content-length');
  if (declared !== undefined) {
    if (!/^\d+$/.test(declared)) {
      throw new OperationError('invalid_request', 'Invalid operation input.', 400);
    }
    if (Number(declared) > maxBodyBytes) {
      throw new OperationError('payload_too_large', tooLargeMessage, 413);
    }
  }
  const reader = c.req.raw.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBodyBytes) {
      await reader.cancel().catch(() => undefined);
      throw new OperationError('payload_too_large', tooLargeMessage, 413);
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown;
  } catch {
    return null;
  }
}
