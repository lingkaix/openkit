import { z } from 'zod';

/** The public connection program protocol has its own version, independent of Core records. */
export const CHANNEL_PROTOCOL_VERSION = 1;
export const CHANNEL_FRAME_BYTES = 64 * 1024;
export const CHANNEL_TEXT_LIMIT = 4000;

// JSON Schema counts Unicode code points. JavaScript string.length counts UTF-16 units.
function textUpTo(maxLength: number) {
  return z
    .string()
    .superRefine((value, context) => {
      if (Array.from(value).length > maxLength)
        context.addIssue({
          code: 'too_big',
          origin: 'string',
          maximum: maxLength,
          inclusive: true,
        });
    })
    .meta({ maxLength });
}

export const ChannelRequestIdSchema = z.union([textUpTo(64), z.int()]);
const envelope = { jsonrpc: z.literal('2.0'), id: ChannelRequestIdSchema };
const session = z.uuid();
const externalId = textUpTo(256);
const number = z.int().positive();
const version = z.literal(CHANNEL_PROTOCOL_VERSION);
const capabilities = z.object({ input: z.boolean(), textLimit: z.int().min(160) });

export const ChannelOutcomeSchema = z.strictObject({
  result: z.enum(['sent', 'not-sent', 'refused', 'unknown']),
  text: z.string().nullable(),
});

// An orderly stop reports the same final result as a poll, but cannot request another send.
function withLastResult<T extends z.ZodRawShape>(fields: T) {
  return z.union([
    z.strictObject({ ...fields, after: z.literal(0), outcome: z.null() }),
    z.strictObject({ ...fields, after: number, outcome: ChannelOutcomeSchema }),
  ]);
}

const report = { session, report: number };
export const ChannelRequestSchema = z.discriminatedUnion('method', [
  z.strictObject({
    ...envelope,
    method: z.literal('initialize'),
    params: z.strictObject({
      protocolVersion: version,
      session,
      replaces: session.nullable(),
      program: z.object({ name: z.string(), version: z.string() }),
      capabilities,
    }),
  }),
  z.strictObject({
    ...envelope,
    method: z.literal('status'),
    params: z.union([
      z.strictObject({
        ...report,
        state: z.literal('ready'),
        account: z.object({ id: externalId, name: z.string() }),
      }),
      z.strictObject({ ...report, state: z.literal('problem'), text: z.string() }),
      withLastResult({ ...report, state: z.literal('stopped') }),
    ]),
  }),
  z.strictObject({
    ...envelope,
    method: z.literal('message'),
    params: z.strictObject({
      session,
      id: externalId,
      place: externalId,
      sender: externalId,
      text: z.string(),
      time: z.iso.datetime(),
    }),
  }),
  z.strictObject({ ...envelope, method: z.literal('next'), params: withLastResult({ session }) }),
]);

const empty = z.strictObject({});
export const ChannelSendSchema = z.strictObject({
  number,
  place: externalId,
  text: textUpTo(CHANNEL_TEXT_LIMIT),
  link: z.string().nullable(),
});

// A JSON-RPC response carries the request ID, not the method. The caller knows which result fits.
export const ChannelResultSchemas = {
  initialize: z.strictObject({
    protocolVersion: version,
    capabilities: capabilities.extend({
      textLimit: capabilities.shape.textLimit.max(CHANNEL_TEXT_LIMIT),
    }),
    settings: empty,
    secrets: empty,
  }),
  status: empty,
  message: empty,
  next: z.strictObject({ send: ChannelSendSchema.nullable() }),
} satisfies Record<ChannelRequest['method'], z.ZodType>;

const result = z.union([ChannelResultSchemas.initialize, empty, ChannelResultSchemas.next]);

const field = z.strictObject({ field: z.string() });
export const ChannelErrorSchema = z.discriminatedUnion('code', [
  z.strictObject({
    code: z.literal(-32001),
    message: z.literal('session_ended'),
    data: z.strictObject({ replaced: z.boolean() }),
  }),
  z.strictObject({
    code: z.literal(-32002),
    message: z.literal('session_exists'),
    data: z.strictObject({ session: session.nullable(), active: z.boolean() }),
  }),
  z.strictObject({
    code: z.literal(-32003),
    message: z.literal('version_not_supported'),
    data: z.strictObject({ supported: z.tuple([version]) }),
  }),
  z.strictObject({
    code: z.literal(-32004),
    message: z.literal('later'),
    data: z.strictObject({ retryAfterSeconds: number }),
  }),
  z.strictObject({ code: z.literal(-32005), message: z.literal('id_conflict'), data: field }),
  z.strictObject({ code: z.literal(-32006), message: z.literal('connection_off') }),
  z.strictObject({ code: z.literal(-32602), message: z.string(), data: field }),
  z.strictObject({ code: z.literal([-32700, -32600, -32601, -32603]), message: z.string() }),
]);

/** An invalid request can fail before a correlation ID is available. */
export const ChannelResponseSchema = z.union([
  z.strictObject({ ...envelope, result }),
  z.strictObject({ ...envelope, id: ChannelRequestIdSchema.nullable(), error: ChannelErrorSchema }),
]);

export type ChannelRequest = z.infer<typeof ChannelRequestSchema>;
export type ChannelResponse = z.infer<typeof ChannelResponseSchema>;
export type ChannelError = z.infer<typeof ChannelErrorSchema>;
export type ChannelSend = z.infer<typeof ChannelSendSchema>;
export type ChannelOutcome = z.infer<typeof ChannelOutcomeSchema>;
