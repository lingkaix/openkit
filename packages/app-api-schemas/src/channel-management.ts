import {
  AccessTokenIdSchema,
  RequestIdSchema,
  ThreadIdSchema,
  UserIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { ChannelSendSchema } from '@openkit/protocol/channel';
import { z } from 'zod';
import type { OperationDefinition } from './operation-contract.js';

const id = z.string().min(1);
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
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
const desktopEndView = z.strictObject({
  user: UserIdSchema,
  displayName: z.string().min(1).nullable().optional(),
  grant: AccessTokenIdSchema,
});
const desktopPairView = z.strictObject({
  id,
  binding: id,
  owner: UserIdSchema,
  workspaceId: WorkspaceIdSchema,
  ends: z.tuple([desktopEndView, desktopEndView]),
  state: z.enum(['open', 'paused']),
  pausedBy: z.enum(['neither', 'you', 'peer', 'both']),
  sendLimit: z.int().positive(),
  used: z.int().nonnegative(),
  remaining: z.int().nonnegative(),
  uncertain: z.int().nonnegative(),
  since: z.iso.datetime(),
  expiresAt: z.iso.datetime().nullable(),
  problem: z.string().nullable(),
});
const desktopPairOfferView = z.strictObject({
  id,
  binding: id,
  owner: UserIdSchema,
  workspaceId: WorkspaceIdSchema,
  first: desktopEndView,
  peerUser: UserIdSchema,
  peerDisplayName: z.string().min(1).nullable().optional(),
  second: desktopEndView.nullable(),
  sendLimit: z.int().positive(),
  replacesId: id.nullable(),
  expiresAt: z.iso.datetime(),
});
const desktopDeliveredMessage = z.strictObject({
  messageId: digest,
  fromUserId: UserIdSchema,
  fromGrantId: AccessTokenIdSchema,
  digest,
  text: z.string(),
  sentAt: z.iso.datetime(),
  trust: z.literal('untrusted-channel-text'),
});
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
  'channel.pair-list': {
    ...boundary,
    credentials: signedIn,
    mutating: false,
    description: 'List your desktop-agent Channel pairs and pending two-party confirmations.',
    inputSchema: z.strictObject({}),
    outputSchema: z.strictObject({
      pairs: z.array(desktopPairView),
      offers: z.array(desktopPairOfferView),
    }),
  },
  'channel.pair-propose': {
    ...boundary,
    credentials: signedIn,
    description:
      'Propose a desktop-agent Channel pair or renewal with another Workspace member and a shared send limit.',
    inputSchema: z
      .strictObject({
        workspaceId: WorkspaceIdSchema,
        grantId: AccessTokenIdSchema,
        peerUserId: UserIdSchema,
        sendLimit: z.int().positive(),
        replacesId: id.optional(),
        replacesBinding: id.optional(),
      })
      .refine(
        (value) => (value.replacesId === undefined) === (value.replacesBinding === undefined),
        'Supply both the pair and its current binding to replace it.'
      ),
    outputSchema: z.strictObject({ offer: desktopPairOfferView }),
  },
  'channel.pair-accept': {
    ...boundary,
    credentials: signedIn,
    description:
      'Accept an exact pending desktop-agent Channel pair proposal with your own agent grant.',
    inputSchema: z.strictObject({
      id,
      binding: id,
      workspaceId: WorkspaceIdSchema,
      ownerUserId: UserIdSchema,
      ownerGrantId: AccessTokenIdSchema,
      grantId: AccessTokenIdSchema,
      sendLimit: z.int().positive(),
    }),
    outputSchema: z.strictObject({ offer: desktopPairOfferView }),
  },
  'channel.pair-confirm': {
    ...boundary,
    credentials: signedIn,
    description:
      'Confirm the exact desktop-agent Channel pair accepted by the other member and activate it.',
    inputSchema: z.strictObject({
      id,
      binding: id,
      workspaceId: WorkspaceIdSchema,
      grantId: AccessTokenIdSchema,
      peerUserId: UserIdSchema,
      peerGrantId: AccessTokenIdSchema,
      sendLimit: z.int().positive(),
    }),
    outputSchema: z.strictObject({ pair: desktopPairView }),
  },
  'channel.pair-update': {
    ...boundary,
    credentials: signedIn,
    description:
      'Set or clear your pause, or explicitly restore owner authority, without resetting the send limit.',
    inputSchema: z.strictObject({
      id,
      binding: id,
      change: z.discriminatedUnion('kind', [
        z.strictObject({ kind: z.literal('pause') }),
        z.strictObject({ kind: z.literal('resume') }),
        z.strictObject({ kind: z.literal('restore-authority') }),
      ]),
    }),
    outputSchema: z.strictObject({ pair: desktopPairView }),
  },
  'channel.pair-close': {
    ...boundary,
    credentials: signedIn,
    description:
      'Close a desktop-agent Channel pair or cancel a pending offer, revoking its authority and removing pending text.',
    inputSchema: z
      .strictObject({ id, binding: id.optional(), offerBinding: id.optional() })
      .refine(
        (v) => (v.binding === undefined) !== (v.offerBinding === undefined),
        'Supply binding to close a pair or offerBinding to cancel an offer.'
      ),
    outputSchema: z.strictObject({ id }),
  },
  'channel.send': {
    stability: 'release-coupled',
    binding: 'json',
    remoteMcp: 'native',
    scope: { kind: 'authorized-workspace-set' },
    target: { kind: 'authorized-workspaces' },
    credentials: ['user-bearer'],
    policyOperation: 'workspace.write',
    mutating: true,
    successStatus: 200,
    returnsOneTimeSecret: false,
    description:
      'Send one plain-text message to the other desktop agent on an open confirmed Channel pair.',
    inputSchema: z.strictObject({
      channelId: id,
      binding: id,
      text: z.string().min(1).max(65_536),
      requestId: RequestIdSchema,
    }),
    outputSchema: z.strictObject({
      messageId: digest,
      channelId: id,
      binding: id,
      state: z.enum(['waiting', 'unknown', 'refused', 'received']),
      used: z.int().nonnegative(),
      sendLimit: z.int().positive(),
      remaining: z.int().nonnegative(),
    }),
  },
  'channel.receive': {
    stability: 'release-coupled',
    binding: 'json',
    remoteMcp: 'native',
    scope: { kind: 'authorized-workspace-set' },
    target: { kind: 'authorized-workspaces' },
    credentials: ['user-bearer'],
    policyOperation: 'workspace.read',
    mutating: false,
    successStatus: 200,
    returnsOneTimeSecret: false,
    description:
      'Use list: true alone to find your current pairs and bindings. Otherwise supply channelId and binding to collect one page and optionally acknowledge a prior cursor; collecting and acknowledging record delivery receipts.',
    inputSchema: z
      .strictObject({
        list: z.literal(true).optional(),
        channelId: id.optional(),
        binding: id.optional(),
        ackCursor: id.optional(),
        limit: z.int().min(0).max(20).optional(),
      })
      .refine(
        (v) => (v.list ? Object.keys(v).length === 1 : !!v.channelId && !!v.binding),
        'Use list: true alone or supply channelId and binding.'
      ),
    outputSchema: z.union([
      z.strictObject({
        pairs: z.array(
          z.strictObject({
            channelId: id,
            binding: id,
            workspaceId: WorkspaceIdSchema,
            peerUserId: UserIdSchema,
            remaining: z.int().nonnegative(),
            state: z.enum(['open', 'paused']),
          })
        ),
      }),
      z.strictObject({
        channelId: id,
        binding: id,
        acknowledged: z.array(digest),
        cursor: id.nullable(),
        messages: z.array(desktopDeliveredMessage),
        uncertain: z.int().nonnegative(),
        remaining: z.int().nonnegative(),
        sendLimit: z.int().positive(),
      }),
    ]),
  },
} as const satisfies Record<string, OperationDefinition>;
