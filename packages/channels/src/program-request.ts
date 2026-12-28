import { isRecord } from '@openkit/protocol';
import {
  CHANNEL_FRAME_BYTES,
  CHANNEL_PROTOCOL_VERSION,
  type ChannelError,
  type ChannelRequest,
  ChannelRequestIdSchema,
  ChannelRequestSchema,
  type ChannelResponse,
} from '@openkit/protocol/channel';
import type { z } from 'zod';

type Failure = Extract<ChannelResponse, { error: unknown }>;

export function failure(id: ChannelRequest['id'] | null, error: ChannelError): Failure {
  return { jsonrpc: '2.0', id, error };
}

// Union errors are relative to the rejected variant. Prefer the matching state and result form.
function invalidField(issue: z.core.$ZodIssue, value: unknown): string {
  if (issue.code === 'unrecognized_keys') return issue.keys[0] ?? 'params';
  if (issue.code === 'invalid_union' && issue.errors.length) {
    const params = isRecord(value) ? value : {};
    const branches = issue.errors;
    const variant =
      branches.length === 3
        ? ['ready', 'problem', 'stopped'].indexOf(
            typeof params.state === 'string' ? params.state : ''
          )
        : params.after === 0
          ? 0
          : 1;
    if (variant < 0) return 'state';
    const nested = branches[variant]?.[0];
    if (nested) return invalidField(nested, params);
  }
  return String(issue.path.at(-1) ?? 'params');
}

/** Parse a single frame after authenticating the connection, before consulting session state. */
export function parseProgramRequest(frame: Uint8Array, now: number): ChannelRequest | Failure {
  const invalid = { code: -32600, message: 'Invalid Request' } as const;
  if (frame.byteLength > CHANNEL_FRAME_BYTES) return failure(null, invalid);
  let input: unknown;
  try {
    input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(frame));
  } catch {
    return failure(null, { code: -32700, message: 'Parse error' });
  }
  if (!isRecord(input)) return failure(null, invalid);
  const id = ChannelRequestIdSchema.safeParse(input.id);
  if (!id.success || input.jsonrpc !== '2.0' || typeof input.method !== 'string') {
    return failure(id.success ? id.data : null, invalid);
  }
  if (!ChannelRequestSchema.options.some((schema) => schema.shape.method.value === input.method)) {
    return failure(id.data, { code: -32601, message: 'Method not found' });
  }
  const paramsError = (field: string) =>
    failure(id.data, { code: -32602, message: 'Invalid params', data: { field } });
  const parsed = ChannelRequestSchema.safeParse(input);
  if (!parsed.success) {
    const version = isRecord(input.params) && input.params.protocolVersion;
    const bad = parsed.error.issues.find(
      (issue) =>
        input.method !== 'initialize' ||
        !Number.isSafeInteger(version) ||
        issue.path.at(-1) !== 'protocolVersion'
    );
    if (bad) return paramsError(invalidField(bad, input.params));
    return failure(id.data, {
      code: -32003,
      message: 'version_not_supported',
      data: { supported: [CHANNEL_PROTOCOL_VERSION] },
    });
  }
  const call = parsed.data;
  if (call.method === 'message' && Date.parse(call.params.time) > now + 5 * 60_000) {
    return paramsError('time');
  }
  return call;
}
