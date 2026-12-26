import { ThreadIdSchema, UserIdSchema, WorkspaceIdSchema } from '@openkit/protocol';
import { ChannelSendSchema } from '@openkit/protocol/channel';
import { z } from 'zod';
import type { OperationDefinition } from './operation-contract.js';

const id = z.string().min(1);
const destination = ChannelSendSchema.shape.place.min(1);
const owner = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('server') }),
  z.strictObject({ kind: z.literal('workspace'), id: WorkspaceIdSchema }),
  z.strictObject({ kind: z.literal('user'), id: UserIdSchema }),
]);
const inside = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('inbox'),
    workspaces: z.array(WorkspaceIdSchema).min(1).nullable(),
  }),
  z.strictObject({
    kind: z.literal('agent'),
    workspace: WorkspaceIdSchema,
    thread: ThreadIdSchema,
    target: id,
  }),
]);
const outside = z.strictObject({ place: id, sender: id });
// No program currently declares a public setting. A credential is never a setting.
const settings = z.strictObject(
  {},
  { error: 'Connection settings must be empty. Do not enter credentials here.' }
);
const connection = z.strictObject({
  id,
  name: id,
  program: id,
  owner,
  enabled: z.boolean(),
  canManage: z.boolean(),
  ready: z.boolean(),
  input: z.boolean().nullable(),
  account: id.nullable(),
  problem: z.string().nullable(),
  lastRequestAt: z.iso.datetime().nullable(),
});
const channel = z.strictObject({
  id,
  connection: id,
  inside,
  outside: outside.nullable(),
  state: z.enum(['waiting', 'open', 'paused']),
  since: z.iso.datetime(),
  expiresAt: z.iso
    .datetime()
    .nullable()
    .describe(
      'While waiting, the expiry of the live confirmation code, or null if no code is live. While open or paused, the expiry of the Channel Token, or null if unavailable.'
    ),
  problem: z.string().nullable(),
});
const program = z.strictObject({
  id,
  name: id,
  fields: z.array(
    z.strictObject({ name: id, label: id, secret: z.boolean(), required: z.boolean() })
  ),
});
const started = z.strictObject({ channel, code: id.nullable() });
const configured = z.strictObject({ connection, key: id.nullable() });
const signedIn = ['local-user', 'user-session'] as const;
const boundary = {
  stability: 'release-coupled',
  binding: 'json',
  scope: { kind: 'user' },
  target: { kind: 'user' },
  credentials: [...signedIn, 'deployment-administrator'],
  policyOperation: 'api.call',
  mutating: true,
  successStatus: 200,
  returnsOneTimeSecret: false,
} as const;

/** The operation owner derives the acting User and checks the owner of the selected connection. */
export const CHANNEL_MANAGEMENT_OPERATIONS = {
  'channel.list': {
    ...boundary,
    mutating: false,
    description: 'List your Channels, available connections and their programs.',
    inputSchema: z.strictObject({}),
    outputSchema: z.strictObject({
      channels: z.array(channel),
      connections: z.array(connection),
      connectionOwners: z.array(owner),
      programs: z.array(program),
    }),
  },
  'channel.open': {
    ...boundary,
    credentials: signedIn,
    returnsOneTimeSecret: true,
    description: 'Start confirmation of an outside place for your inbox or agent.',
    inputSchema: z.strictObject({ connection: id, inside, place: destination.optional() }),
    outputSchema: started,
  },
  'channel.confirm': {
    ...boundary,
    credentials: signedIn,
    description: 'Confirm the exact outside place and sender or enter the code delivered there.',
    inputSensitivity: 'secret stdin',
    inputSchema: z.strictObject({ id, answer: z.union([outside, id]) }),
    outputSchema: channel,
  },
  'channel.update': {
    ...boundary,
    credentials: signedIn,
    returnsOneTimeSecret: true,
    description: 'Pause, resume, renew or change either end of your Channel.',
    inputSchema: z.strictObject({
      id,
      change: z.discriminatedUnion('kind', [
        z.strictObject({ kind: z.literal('pause') }),
        z.strictObject({ kind: z.literal('resume') }),
        z.strictObject({ kind: z.literal('renew') }),
        z.strictObject({ kind: z.literal('inside'), inside }),
        z.strictObject({
          kind: z.literal('outside'),
          connection: id,
          place: destination.optional(),
        }),
      ]),
    }),
    outputSchema: started,
  },
  'channel.close': {
    ...boundary,
    description: 'Close your Channel and revoke its authority.',
    inputSchema: z.strictObject({ id }),
    outputSchema: z.strictObject({ id }),
  },
  'channel.connection-add': {
    ...boundary,
    credentials: signedIn,
    returnsOneTimeSecret: true,
    inputSensitivity: 'secret stdin',
    description: 'Add a connection and show the key once for an outside program.',
    inputSchema: z.strictObject({ name: id, owner, program: id, settings }),
    outputSchema: configured,
  },
  'channel.connection-update': {
    ...boundary,
    credentials: signedIn,
    returnsOneTimeSecret: true,
    inputSensitivity: 'secret stdin',
    description:
      'Change connection settings, declare an account change or replace the program key.',
    inputSchema: z.strictObject({
      id,
      change: z.discriminatedUnion('kind', [
        z.strictObject({ kind: z.literal('settings'), name: id, settings, enabled: z.boolean() }),
        z.strictObject({ kind: z.literal('account') }),
        z.strictObject({ kind: z.literal('key') }),
      ]),
    }),
    outputSchema: configured,
  },
  'channel.connection-retry': {
    ...boundary,
    description: 'Try the unchanged connection again.',
    inputSchema: z.strictObject({ id }),
    outputSchema: connection,
  },
  'channel.connection-remove': {
    ...boundary,
    description: 'Remove the connection and close the Channels that use it.',
    inputSchema: z.strictObject({ id }),
    outputSchema: z.strictObject({ id }),
  },
} as const satisfies Record<string, OperationDefinition>;
