import {
  OPERATION_DEFINITIONS,
  type OperationId,
  type OperationInput,
  type OperationOutput,
} from '@openkit/app-api-schemas';

/** Projects explicit operation test selectors and supplied request bytes without authority, data or request defaults. */
export function operationRequest(
  id: OperationId,
  selectors: Record<string, unknown>,
  options: RequestInit = {}
): [string, RequestInit] {
  const definition = OPERATION_DEFINITIONS[id];
  const headers = new Headers(options.headers);
  let body: unknown = {};
  if (typeof options.body === 'string') {
    try {
      body = JSON.parse(options.body);
    } catch {
      return [`/api/app/operations/${id}`, { ...options, method: 'POST' }];
    }
  }
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const { requestId, ...input } = body as Record<string, unknown>;
    if (
      definition.mutating &&
      'requestId' in definition.inputSchema.shape &&
      requestId !== undefined &&
      !headers.has('x-openkit-request-id')
    )
      headers.set('x-openkit-request-id', String(requestId));
    body = {
      ...(definition.mutating &&
      'requestId' in definition.inputSchema.shape &&
      (!headers.has('x-openkit-request-id') ||
        headers.get('x-openkit-request-id') === String(requestId))
        ? input
        : (body as Record<string, unknown>)),
      ...selectors,
    };
  }
  headers.set('content-type', 'application/json');
  return [
    `/api/app/operations/${id}`,
    { ...options, method: 'POST', headers, body: JSON.stringify(body) },
  ];
}

/** The App surface `invoke` needs: the production request entry of `createApp`. */
export interface OperationApp {
  request(path: string, init: RequestInit): Response | Promise<Response>;
}

/** Who sends the request: a bearer token, explicit headers (for example a session cookie), or the App's local principal. */
export interface OperationPrincipal {
  readonly token?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

/** A successful prerequisite operation the App refused; carries only safe diagnostics, never the raw body. */
export class OperationRefusedError extends Error {
  constructor(
    readonly operation: OperationId,
    readonly status: number,
    readonly code: string | undefined,
    readonly requestId: string | undefined
  ) {
    super(
      [
        `${operation} refused`,
        `status ${status}`,
        code ? `code ${code}` : undefined,
        requestId ? `request ${requestId}` : undefined,
      ]
        .filter(Boolean)
        .join(', ')
    );
    this.name = 'OperationRefusedError';
  }
}

/**
 * Calls one App operation as the given principal and returns its output parsed by the operation contract.
 * For a prerequisite that must succeed: any status other than the declared success throws with the operation,
 * status, safe code, public message and request ID. Send negative cases and the deciding request to the App directly.
 */
export async function invoke<Id extends OperationId>(
  app: OperationApp,
  id: Id,
  input: OperationInput<Id>,
  principal: OperationPrincipal = {}
): Promise<OperationOutput<Id>> {
  const definition = OPERATION_DEFINITIONS[id];
  const headers: Record<string, string> = { ...principal.headers };
  if (principal.token) headers.authorization = `Bearer ${principal.token}`;
  const response = await app.request(
    ...operationRequest(id, {}, { body: JSON.stringify(input), headers })
  );
  const body: unknown = await response.json().catch(() => undefined);
  if (response.status !== definition.successStatus) {
    const field = (name: string) =>
      body && typeof body === 'object' && name in body
        ? String((body as Record<string, unknown>)[name])
        : undefined;
    const requestId =
      response.headers.get('x-openkit-request-id') ??
      (input && typeof input === 'object' && 'requestId' in input
        ? String((input as { requestId: unknown }).requestId)
        : undefined);
    const error = new OperationRefusedError(id, response.status, field('code'), requestId);
    // Bootstrap and credential operations echo secrets in their bodies; keep only the code for them.
    const message =
      definition.mutating && /token|bootstrap|credential|secret/.test(id)
        ? undefined
        : field('message');
    if (message) error.message += `: ${message}`;
    throw error;
  }
  return definition.outputSchema.parse(body) as OperationOutput<Id>;
}
