import type { z } from 'zod';
import type { PolicyModeV1Schema, PolicyStageV1Schema } from './models/policy-v1.js';

/** Existing policy vocabulary consumed by the server authorizer. */
export type OperationPolicy =
  | 'action.discover'
  | 'action.execute'
  | 'action.read'
  | 'api.call'
  | 'deployment.recover'
  | 'invitation.respond'
  | 'approval.respond'
  | 'artifact.read'
  | 'artifact.write'
  | 'audit.read'
  | 'knowledge.mask'
  | 'knowledge.propose'
  | 'knowledge.read'
  | 'knowledge.write'
  | 'llm.gateway.use'
  | 'membership.manage'
  | 'network.egress'
  | 'review.apply'
  | 'runtime.launch'
  | 'thread.read'
  | 'tool.grant'
  | 'tool.use'
  | 'turn.run'
  | 'vault.admin'
  | 'vault.delegate-refresh'
  | 'vault.read'
  | 'vault.write'
  | 'vault.reveal'
  | 'vault.use'
  | 'vault.withdraw'
  | 'workspace.configure'
  | 'workspace.export'
  | 'workspace.leave'
  | 'workspace.lifecycle'
  | 'workspace.read'
  | 'workspace.write';

/** Scope selection never infers a record owner from an input field or operation name. */
export type OperationScope =
  | {
      readonly kind:
        | 'server'
        | 'user'
        | 'config-scope'
        | 'authorized-workspace-set'
        | 'actor-quick-chat-workspace';
    }
  | { readonly kind: 'body-workspace'; readonly field: string }
  | {
      readonly kind: 'opaque-child-workspace';
      readonly childOwner: 'automation';
      readonly childField: string;
    }
  | {
      readonly kind: 'opaque-child-workspace';
      readonly childOwner: 'pending-request';
      readonly field: string;
      readonly childField: string;
    }
  | {
      readonly kind: 'opaque-child-workspace';
      readonly childOwner: 'turn';
      readonly childField: string;
    }
  | {
      readonly kind: 'opaque-child-workspace';
      readonly childOwner: 'scheduler-attempt';
      readonly childField: string;
    };

/** Closed target strategies; record availability and effects remain with each owner. */
export type OperationTarget =
  | {
      readonly kind:
        | 'workspace'
        | 'authorized-workspaces'
        | 'automation'
        | 'workspace-deletion'
        | 'workspace-schema'
        | 'deployment'
        | 'configured-runtime-target';
    }
  | {
      readonly kind: 'server';
      readonly field?: string;
      /** Primary Server Policy family; omission selects ordinary administration. */
      readonly family?: 'administration' | 'mcp' | 'knowledge';
    }
  | { readonly kind: 'user'; readonly field?: string }
  | {
      readonly kind:
        | 'workspace-light-app'
        | 'invitation'
        | 'workspace-invitation'
        | 'workspace-member'
        | 'scheduler-admission';
      readonly field: string;
    }
  | {
      readonly kind: 'addressed-thread';
      readonly threadField: string;
      readonly missing?: 'not-found';
    }
  | { readonly kind: 'optional-addressed-thread'; readonly threadField: string }
  | ({
      readonly kind: 'addressed-turn';
      readonly threadField: string;
      readonly turnField: string;
    } & (
      | { readonly lineage: 'turn'; readonly missing?: 'not-found' | 'interrupt-failed' }
      | { readonly lineage: 'recovery-checkpoint'; readonly missing?: 'not-found' }
    ));

/** Stages of one Core-held operation; completion cannot undo a released effect. */
export type OperationStage = z.infer<typeof PolicyStageV1Schema>;

/** Crossing attributes classify boundaries without supplying access rights. */
export type OperationCrossing =
  | 'admission'
  | 'disclosure'
  | 'dispatch'
  | 'ingress'
  | 'mutation'
  | 'administration'
  | 'decision';

/** Closed modes accepted by the native owner's participant contract. */
export type OperationParticipationMode = z.infer<typeof PolicyModeV1Schema>;

/** Core-mediated native contracts have no implicit HTTP, CLI or model projection. */
export interface OperationInsertionPoints {
  readonly crossings: readonly OperationCrossing[];
  readonly stages: readonly OperationStage[];
  readonly modes: readonly OperationParticipationMode[];
  readonly participantKinds: readonly ('deterministic' | 'agent')[];
  /** Supported deciding outputs and failure dispositions at this operation's actual owner. */
  readonly gateResults: readonly ('allow' | 'deny' | 'escalate')[];
  readonly gateFailures: readonly ('error' | 'escalate-to-human')[];
}

/** Source-only resource availability; never a caller grant or transport binding. */
export type OperationExposure =
  | { readonly kind: 'switchable'; readonly owner: string; readonly group: string }
  | { readonly kind: 'independent'; readonly owner: string };

/** Schema-free static metadata for one API operation. */
export interface ApiOperationMetadata {
  readonly binding: 'json' | 'streaming';
  readonly scope: OperationScope;
  readonly mutating: boolean;
  readonly policyOperation: OperationPolicy;
  readonly usesBootstrapSecret: boolean;
  readonly exposure: OperationExposure;
  readonly insertionPoints?: OperationInsertionPoints;
}

/** Schema-free static metadata for one native Core-mediated operation. */
export interface NativeOperationMetadata {
  readonly binding: 'native';
  readonly policyOperation: OperationPolicy;
  readonly exposure: OperationExposure;
  readonly insertionPoints: OperationInsertionPoints;
}

/** Schema-free static metadata for one registered operation. */
export type OperationMetadata = ApiOperationMetadata | NativeOperationMetadata;

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child);
    }
  }
  return value;
}

const channelRead = {
  binding: 'json',
  scope: { kind: 'user' },
  mutating: false,
  policyOperation: 'api.call',
  usesBootstrapSecret: false,
  exposure: { kind: 'switchable', owner: 'channel', group: 'channel' },
} as const satisfies ApiOperationMetadata;
const channelWrite = { ...channelRead, mutating: true } as const;

/** Schema-free static operation metadata shared between App schemas and native policy/vault consumers. */
export const OPERATION_METADATA = deepFreeze({
  'caller.read': {
    binding: 'json',
    scope: {
      kind: 'user',
    },
    mutating: false,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'caller',
    },
  },
  'channel.list': channelRead,
  'channel.open': channelWrite,
  'channel.confirm': channelWrite,
  'channel.update': channelWrite,
  'channel.close': channelWrite,
  'channel.connection-add': channelWrite,
  'channel.connection-update': channelWrite,
  'channel.connection-retry': channelWrite,
  'channel.connection-remove': channelWrite,
  'channel.pair-list': channelRead,
  'channel.pair-propose': channelWrite,
  'channel.pair-accept': channelWrite,
  'channel.pair-confirm': channelWrite,
  'channel.pair-update': channelWrite,
  'channel.pair-close': channelWrite,
  'channel.send': {
    binding: 'json',
    scope: { kind: 'authorized-workspace-set' },
    mutating: true,
    policyOperation: 'workspace.write',
    usesBootstrapSecret: false,
    exposure: { kind: 'switchable', owner: 'channel', group: 'channel' },
  },
  'channel.receive': {
    binding: 'json',
    scope: { kind: 'authorized-workspace-set' },
    mutating: false,
    policyOperation: 'workspace.read',
    usesBootstrapSecret: false,
    exposure: { kind: 'switchable', owner: 'channel', group: 'channel' },
  },
  'config.read': {
    binding: 'json',
    scope: {
      kind: 'config-scope',
    },
    mutating: false,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'runtime',
    },
  },
  'config.list': {
    binding: 'json',
    scope: {
      kind: 'config-scope',
    },
    mutating: false,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'runtime',
    },
  },
  'config.list-revisions': {
    binding: 'json',
    scope: {
      kind: 'config-scope',
    },
    mutating: false,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'runtime',
    },
  },
  'config.export': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: false,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'runtime',
    },
  },
  'config.validate': {
    binding: 'json',
    scope: {
      kind: 'config-scope',
    },
    mutating: false,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'runtime',
    },
  },
  'config.apply': {
    binding: 'json',
    scope: {
      kind: 'config-scope',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'runtime',
    },
  },
  'config.bundle-export': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: false,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'runtime',
    },
  },
  'config.bundle-apply': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'runtime',
    },
  },
  'runtime.tls-renew': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'runtime',
    },
  },
  'runtime.agent-environment-read': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: false,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'runtime',
    },
  },
  'runtime.agent-environment-update': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'runtime',
    },
  },
  'runtime.reload': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'runtime',
    },
  },
  'runtime.file-list': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: false,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'runtime',
    },
  },
  'runtime.file-read': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: false,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'runtime',
    },
  },
  'runtime.file-create': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'runtime',
    },
  },
  'runtime.file-update': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'runtime',
    },
  },
  'runtime.file-delete': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'runtime',
    },
  },
  'runtime.schemas': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: false,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'runtime',
    },
  },
  'runtime.validate': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: false,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'runtime',
    },
  },
  'provider-subscription.provider-list': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: false,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'provider-subscription',
      group: 'provider-subscription',
    },
  },
  'provider-subscription.account-list': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: false,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'provider-subscription',
      group: 'provider-subscription',
    },
  },
  'provider-subscription.account-create': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'provider-subscription',
      group: 'provider-subscription',
    },
  },
  'provider-subscription.account-update': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'provider-subscription',
      group: 'provider-subscription',
    },
  },
  'provider-subscription.codex-settings': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'provider-subscription',
      group: 'provider-subscription',
    },
  },
  'provider-subscription.account-use-reset': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'provider-subscription',
      group: 'provider-subscription',
    },
  },
  'provider-subscription.account-delete': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'provider-subscription',
      group: 'provider-subscription',
    },
  },
  'provider-subscription.account-status': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: false,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'provider-subscription',
      group: 'provider-subscription',
    },
  },
  'provider-subscription.login-import': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'provider-subscription',
      group: 'provider-subscription',
    },
  },
  'provider-subscription.login-start': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'provider-subscription',
      group: 'provider-subscription',
    },
  },
  'provider-subscription.login-cancel': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'provider-subscription',
      group: 'provider-subscription',
    },
  },
  'provider-subscription.account-logout': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'provider-subscription',
      group: 'provider-subscription',
    },
  },
  'provider-subscription.account-quota': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: false,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'provider-subscription',
      group: 'provider-subscription',
    },
  },
  'provider-subscription.account-auto-topup': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: false,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'provider-subscription',
      group: 'provider-subscription',
    },
  },
  'local-ai.status': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: false,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'local-ai',
      group: 'local-ai',
    },
  },
  'local-ai.enable': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'local-ai',
      group: 'local-ai',
    },
  },
  'local-ai.disable': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'local-ai',
      group: 'local-ai',
    },
  },
  'vault.login-list': {
    binding: 'json',
    scope: {
      kind: 'user',
    },
    mutating: false,
    policyOperation: 'vault.admin',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'vault',
      group: 'vault',
    },
    insertionPoints: {
      stages: ['propose', 'decide', 'commit', 'completed'],
      modes: ['gate', 'observe'],
      participantKinds: ['deterministic'],
      gateResults: ['allow', 'deny'],
      gateFailures: ['error'],
      crossings: ['admission', 'disclosure'],
    },
  },
  'vault.login-quarantine': {
    binding: 'json',
    scope: {
      kind: 'user',
    },
    mutating: true,
    policyOperation: 'vault.admin',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'vault',
      group: 'vault',
    },
    insertionPoints: {
      stages: ['propose', 'decide', 'commit', 'completed'],
      modes: ['gate', 'observe'],
      participantKinds: ['deterministic'],
      gateResults: ['allow', 'deny'],
      gateFailures: ['error'],
      crossings: ['admission', 'mutation'],
    },
  },
  'vault.login-release': {
    binding: 'json',
    scope: {
      kind: 'user',
    },
    mutating: true,
    policyOperation: 'vault.admin',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'vault',
      group: 'vault',
    },
    insertionPoints: {
      stages: ['propose', 'decide', 'commit', 'completed'],
      modes: ['gate', 'observe'],
      participantKinds: ['deterministic'],
      gateResults: ['allow', 'deny'],
      gateFailures: ['error'],
      crossings: ['admission', 'mutation'],
    },
  },
  'vault.binding-deliver': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'vault.use',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'vault',
      group: 'vault',
    },
    insertionPoints: {
      crossings: ['admission', 'disclosure', 'mutation'],
      stages: ['propose', 'decide', 'commit', 'completed'],
      modes: ['gate', 'observe'],
      participantKinds: ['deterministic'],
      gateResults: ['allow', 'deny'],
      gateFailures: ['error'],
    },
  },
  'vault.binding-replace': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'vault.use',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'vault',
      group: 'vault',
    },
    insertionPoints: {
      crossings: ['disclosure', 'mutation'],
      stages: ['propose', 'decide', 'commit', 'completed'],
      modes: ['gate', 'observe'],
      participantKinds: ['deterministic'],
      gateResults: ['allow', 'deny'],
      gateFailures: ['error'],
    },
  },
  'vault.binding-revoke': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'vault.use',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'vault',
      group: 'vault',
    },
    insertionPoints: {
      crossings: ['mutation'],
      stages: ['propose', 'decide', 'commit', 'completed'],
      modes: ['gate', 'observe'],
      participantKinds: ['deterministic'],
      gateResults: ['allow', 'deny'],
      gateFailures: ['error'],
    },
  },
  'vault.grant-request': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'vault',
      group: 'vault',
    },
  },
  'vault.grant-request-list': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'thread.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'vault',
      group: 'vault',
    },
  },
  'vault.grant-issue': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'vault.admin',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'vault',
      group: 'vault',
    },
    insertionPoints: {
      crossings: ['admission', 'mutation'],
      stages: ['propose', 'decide', 'commit', 'completed'],
      modes: ['gate', 'observe'],
      participantKinds: ['deterministic'],
      gateResults: ['allow', 'deny'],
      gateFailures: ['error'],
    },
  },
  'vault.restore-status': {
    binding: 'json',
    scope: { kind: 'server' },
    mutating: false,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: { kind: 'independent', owner: 'vault' },
  },
  'vault.restore-confirm': {
    binding: 'json',
    scope: { kind: 'server' },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: { kind: 'independent', owner: 'vault' },
  },
  'vault.restore-declare-place': {
    binding: 'json',
    scope: { kind: 'server' },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: { kind: 'independent', owner: 'vault' },
  },
  'vault.status': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: false,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'vault',
      group: 'vault',
    },
  },
  'vault.unlock': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'vault',
      group: 'vault',
    },
  },
  'vault.lock': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'vault',
      group: 'vault',
    },
  },
  'vault.bootstrap-codex-auth': {
    binding: 'json',
    scope: {
      kind: 'user',
    },
    mutating: true,
    policyOperation: 'vault.admin',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'vault',
      group: 'vault',
    },
    insertionPoints: {
      stages: ['propose', 'decide', 'commit', 'completed'],
      modes: ['gate', 'observe'],
      participantKinds: ['deterministic'],
      gateResults: ['allow', 'deny'],
      gateFailures: ['error'],
      crossings: ['admission', 'mutation'],
    },
  },
  'vault.provider-api-key-set': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'vault',
      group: 'vault',
    },
  },
  'vault.secret-reveal': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'vault.reveal',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'vault',
      group: 'vault',
    },
  },
  'vault.user-reference-list': {
    binding: 'json',
    scope: {
      kind: 'user',
    },
    mutating: false,
    policyOperation: 'vault.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'vault',
      group: 'vault',
    },
  },
  'vault.user-use-list': {
    binding: 'json',
    scope: {
      kind: 'user',
    },
    mutating: false,
    policyOperation: 'vault.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'vault',
      group: 'vault',
    },
  },
  'vault.user-secret-create': {
    binding: 'json',
    scope: {
      kind: 'user',
    },
    mutating: true,
    policyOperation: 'vault.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'vault',
      group: 'vault',
    },
  },
  'vault.user-secret-rotate': {
    binding: 'json',
    scope: {
      kind: 'user',
    },
    mutating: true,
    policyOperation: 'vault.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'vault',
      group: 'vault',
    },
  },
  'vault.user-secret-edit': {
    binding: 'json',
    scope: {
      kind: 'user',
    },
    mutating: true,
    policyOperation: 'vault.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'vault',
      group: 'vault',
    },
  },
  'vault.user-secret-reveal': {
    binding: 'json',
    scope: {
      kind: 'user',
    },
    mutating: true,
    policyOperation: 'vault.reveal',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'vault',
      group: 'vault',
    },
  },
  'vault.user-secret-revoke': {
    binding: 'json',
    scope: {
      kind: 'user',
    },
    mutating: true,
    policyOperation: 'vault.withdraw',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'vault',
      group: 'vault',
    },
  },
  'vault.user-secret-emergency-revoke': {
    binding: 'json',
    scope: {
      kind: 'user',
    },
    mutating: true,
    policyOperation: 'vault.withdraw',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'vault',
      group: 'vault',
    },
  },
  'vault.user-withdrawal-preview': {
    binding: 'json',
    scope: {
      kind: 'user',
    },
    mutating: false,
    policyOperation: 'vault.withdraw',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'vault',
      group: 'vault',
    },
  },
  'vault.share-create': {
    binding: 'json',
    scope: {
      kind: 'user',
    },
    mutating: true,
    policyOperation: 'vault.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'vault',
      group: 'vault',
    },
  },
  'vault.share-revoke': {
    binding: 'json',
    scope: {
      kind: 'user',
    },
    mutating: true,
    policyOperation: 'vault.withdraw',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'vault',
      group: 'vault',
    },
  },
  'vault.share-list': {
    binding: 'json',
    scope: {
      kind: 'user',
    },
    mutating: false,
    policyOperation: 'vault.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'vault',
      group: 'vault',
    },
  },
  'vault.workspace-share-list': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'vault.admin',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'vault',
      group: 'vault',
    },
  },
  'vault.secret-create': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'vault.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'vault',
      group: 'vault',
    },
  },
  'vault.secret-rotate': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'vault.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'vault',
      group: 'vault',
    },
  },
  'vault.secret-edit': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'vault.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'vault',
      group: 'vault',
    },
  },
  'vault.secret-revoke': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'vault.withdraw',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'vault',
      group: 'vault',
    },
  },
  'vault.secret-emergency-revoke': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'vault.withdraw',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'vault',
      group: 'vault',
    },
  },
  'vault.withdrawal-preview': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'vault.withdraw',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'vault',
      group: 'vault',
    },
  },
  'vault.grant-create': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'vault.admin',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'vault',
      group: 'vault',
    },
  },
  'vault.grant-narrow': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'vault.admin',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'vault',
      group: 'vault',
    },
  },
  'vault.grant-withdraw': {
    binding: 'json',
    scope: {
      kind: 'user',
    },
    mutating: true,
    policyOperation: 'vault.admin',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'vault',
      group: 'vault',
    },
    insertionPoints: {
      crossings: ['admission', 'mutation'],
      stages: ['propose', 'decide', 'commit', 'completed'],
      modes: ['gate', 'observe'],
      participantKinds: ['deterministic'],
      gateResults: ['allow', 'deny'],
      gateFailures: ['error'],
    },
  },
  'vault.grant-revoke': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'vault.withdraw',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'vault',
      group: 'vault',
    },
  },
  'vault.reference-rebind': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'vault.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'vault',
      group: 'vault',
    },
  },
  'vault.reference-list': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'vault.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'vault',
      group: 'vault',
    },
  },
  'vault.grant-list': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'vault.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'vault',
      group: 'vault',
    },
  },
  'vault.use-list': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'audit.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'vault',
      group: 'vault',
    },
  },
  'vault.server-use-list': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: false,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'vault',
      group: 'vault',
    },
  },
  'app.search': {
    binding: 'json',
    scope: {
      kind: 'authorized-workspace-set',
    },
    mutating: false,
    policyOperation: 'workspace.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'app',
      group: 'app',
    },
  },
  'environment.snapshot-list': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'audit.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'environment',
      group: 'environment',
    },
  },
  'environment.snapshot-read': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'audit.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'environment',
      group: 'environment',
    },
  },
  'automation.list': {
    binding: 'json',
    scope: {
      kind: 'authorized-workspace-set',
    },
    mutating: false,
    policyOperation: 'workspace.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'automation',
      group: 'automation',
    },
  },
  'automation.history': {
    binding: 'json',
    scope: {
      kind: 'opaque-child-workspace',
      childOwner: 'automation',
      childField: 'automationId',
    },
    mutating: false,
    policyOperation: 'workspace.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'automation',
      group: 'automation',
    },
  },
  'automation.create': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.configure',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'automation',
      group: 'automation',
    },
  },
  'automation.update': {
    binding: 'json',
    scope: {
      kind: 'opaque-child-workspace',
      childOwner: 'automation',
      childField: 'automationId',
    },
    mutating: true,
    policyOperation: 'workspace.configure',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'automation',
      group: 'automation',
    },
  },
  'automation.delete': {
    binding: 'json',
    scope: {
      kind: 'opaque-child-workspace',
      childOwner: 'automation',
      childField: 'automationId',
    },
    mutating: true,
    policyOperation: 'workspace.configure',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'automation',
      group: 'automation',
    },
  },
  'automation.event-admit': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'turn.run',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'automation',
      group: 'automation',
    },
  },
  'scheduler.list': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'workspace.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'scheduler',
      group: 'scheduler',
    },
  },
  'scheduler.cancel': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'turn.run',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'scheduler',
      group: 'scheduler',
    },
  },
  'recovery.worker-list': {
    binding: 'json',
    scope: {
      kind: 'authorized-workspace-set',
    },
    mutating: false,
    policyOperation: 'workspace.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'recovery',
    },
  },
  'recovery.checkpoint-retry': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'turn.run',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'recovery',
    },
  },
  'kernel.apps.get': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'workspace.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'kernel',
      group: 'kernel',
    },
  },
  'kernel.records.create': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'kernel',
      group: 'kernel',
    },
  },
  'kernel.apps.list': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'workspace.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'kernel',
      group: 'kernel',
    },
  },
  'kernel.apps.create': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.configure',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'kernel',
      group: 'kernel',
    },
  },
  'kernel.schema.update': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.configure',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'kernel',
      group: 'kernel',
    },
  },
  'kernel.apps.retire': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'kernel',
      group: 'kernel',
    },
  },
  'kernel.records.list': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'workspace.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'kernel',
      group: 'kernel',
    },
  },
  'kernel.records.get': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'workspace.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'kernel',
      group: 'kernel',
    },
  },
  'kernel.records.update': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'kernel',
      group: 'kernel',
    },
  },
  'kernel.records.batch': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'kernel',
      group: 'kernel',
    },
  },
  'generative-ui.publish': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'generative-ui',
      group: 'generative-ui',
    },
  },
  'generative-ui.get': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'thread.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'generative-ui',
      group: 'generative-ui',
    },
  },
  'generative-ui.resource': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'thread.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'generative-ui',
      group: 'generative-ui',
    },
  },
  'generative-ui.refresh': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'thread.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'generative-ui',
      group: 'generative-ui',
    },
  },
  'generative-ui.action': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'generative-ui',
      group: 'generative-ui',
    },
  },
  'workspace.create': {
    binding: 'json',
    scope: {
      kind: 'user',
    },
    mutating: true,
    policyOperation: 'workspace.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'workspace',
      group: 'workspace',
    },
  },
  'workspace.read': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'workspace.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'workspace',
      group: 'workspace',
    },
  },
  'workspace.update': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.lifecycle',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'workspace',
      group: 'workspace',
    },
  },
  'workspace.restore-confirm': {
    binding: 'json',
    scope: { kind: 'body-workspace', field: 'workspaceId' },
    mutating: true,
    policyOperation: 'workspace.lifecycle',
    usesBootstrapSecret: false,
    exposure: { kind: 'independent', owner: 'workspace' },
  },
  'workspace.archive': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.lifecycle',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'workspace',
      group: 'workspace',
    },
  },
  'workspace.unarchive': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.lifecycle',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'workspace',
      group: 'workspace',
    },
  },
  'workspace.dashboard': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'workspace.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'workspace',
      group: 'workspace',
    },
  },
  'workspace.list': {
    binding: 'json',
    scope: {
      kind: 'authorized-workspace-set',
    },
    mutating: false,
    policyOperation: 'workspace.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'workspace',
      group: 'workspace',
    },
  },
  'workspace.resources': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'workspace.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'workspace',
      group: 'workspace',
    },
  },
  'workspace.repository-supply': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.configure',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'workspace',
      group: 'workspace',
    },
  },
  'workspace.resource-access-request': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'workspace',
      group: 'workspace',
    },
  },
  'workspace.resource-access-apply': {
    binding: 'json',
    scope: {
      kind: 'opaque-child-workspace',
      field: 'workspaceId',
      childField: 'approvalRequestId',
      childOwner: 'pending-request',
    },
    mutating: true,
    policyOperation: 'workspace.configure',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'workspace',
      group: 'workspace',
    },
  },
  'workspace.export': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.export',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'workspace',
      group: 'workspace',
    },
  },
  'workspace.archive-download': {
    binding: 'streaming',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'workspace.export',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'workspace',
      group: 'workspace',
    },
  },
  'workspace.member-list': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'membership.manage',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'workspace',
      group: 'workspace',
    },
  },
  'workspace.invitation-list': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'membership.manage',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'workspace',
      group: 'workspace',
    },
  },
  'workspace.invitation-create': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'membership.manage',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'workspace',
      group: 'workspace',
    },
  },
  'workspace.my-invitation-list': {
    binding: 'json',
    scope: {
      kind: 'user',
    },
    mutating: false,
    policyOperation: 'invitation.respond',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'workspace',
      group: 'workspace',
    },
  },
  'workspace.my-invitation-accept': {
    binding: 'json',
    scope: {
      kind: 'user',
    },
    mutating: true,
    policyOperation: 'invitation.respond',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'workspace',
      group: 'workspace',
    },
  },
  'workspace.my-invitation-decline': {
    binding: 'json',
    scope: {
      kind: 'user',
    },
    mutating: true,
    policyOperation: 'invitation.respond',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'workspace',
      group: 'workspace',
    },
  },
  'workspace.invitation-revoke': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'membership.manage',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'workspace',
      group: 'workspace',
    },
  },
  'workspace.invitation-preview': {
    binding: 'json',
    scope: {
      kind: 'user',
    },
    mutating: false,
    policyOperation: 'invitation.respond',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'workspace',
      group: 'workspace',
    },
  },
  'workspace.invitation-redeem': {
    binding: 'json',
    scope: {
      kind: 'user',
    },
    mutating: true,
    policyOperation: 'invitation.respond',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'workspace',
      group: 'workspace',
    },
  },
  'workspace.member-remove': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'membership.manage',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'workspace',
      group: 'workspace',
    },
  },
  'workspace.leave': {
    binding: 'json',
    scope: {
      kind: 'user',
    },
    mutating: true,
    policyOperation: 'workspace.leave',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'workspace',
      group: 'workspace',
    },
  },
  'workspace.ownership-transfer': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.lifecycle',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'workspace',
      group: 'workspace',
    },
  },
  'workspace.access-recovery-read': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: false,
    policyOperation: 'deployment.recover',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'workspace',
      group: 'workspace',
    },
  },
  'workspace.access-recover': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'deployment.recover',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'workspace',
      group: 'workspace',
    },
  },
  'user.lookup': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: false,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'user',
      group: 'user',
    },
  },
  'user.disable': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'user',
      group: 'user',
    },
  },
  'workspace.retire-quarantined': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'deployment.recover',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'workspace',
      group: 'workspace',
    },
  },
  'workspace.delete': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.lifecycle',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'workspace',
      group: 'workspace',
    },
  },
  'thread.list': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'thread.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'thread',
      group: 'thread',
    },
  },
  'thread.update': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'thread',
      group: 'thread',
    },
  },
  'thread.archive': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'thread',
      group: 'thread',
    },
  },
  'work.cascade-preview': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'workspace.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'thread',
      group: 'thread',
    },
  },
  'thread.create': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'thread',
      group: 'thread',
    },
  },
  'thread.message-append': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'thread',
      group: 'thread',
    },
  },
  'thread.read': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'thread.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'thread',
      group: 'thread',
    },
  },
  'thread.timeline': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'thread.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'thread',
      group: 'thread',
    },
  },
  'thread.item-body': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'thread.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'thread',
      group: 'thread',
    },
  },
  'thread.items': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'thread.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'thread',
      group: 'thread',
    },
  },
  'thread.read-state': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'thread.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'thread',
      group: 'thread',
    },
  },
  'thread.mark-read': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'thread.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'thread',
      group: 'thread',
    },
  },
  'thread.dashboard': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'thread.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'thread',
      group: 'thread',
    },
  },
  'turn.start': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'turn.run',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'turn',
      group: 'turn',
    },
  },
  'turn.interrupt': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'turn.run',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'turn',
    },
  },
  'turn.feedback': {
    binding: 'json',
    scope: {
      kind: 'opaque-child-workspace',
      childOwner: 'turn',
      childField: 'turnId',
    },
    mutating: true,
    policyOperation: 'workspace.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'turn',
      group: 'turn',
    },
  },
  'turn.read': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'thread.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'turn',
      group: 'turn',
    },
  },
  'knowledge.ask': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'knowledge.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'knowledge',
      group: 'knowledge',
    },
  },
  'knowledge.tell': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'knowledge.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'knowledge',
      group: 'knowledge',
    },
  },
  'knowledge.maintain': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'knowledge.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'knowledge',
      group: 'knowledge',
    },
  },
  'knowledge.answer': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'knowledge.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'knowledge',
      group: 'knowledge',
    },
  },
  'knowledge.source.list': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'knowledge.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'knowledge',
      group: 'knowledge',
    },
  },
  'knowledge.source.register': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'knowledge.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'knowledge',
      group: 'knowledge',
    },
  },
  'knowledge.source.read': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'knowledge.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'knowledge',
      group: 'knowledge',
    },
  },
  'knowledge.indexes': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'knowledge.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'knowledge',
      group: 'knowledge',
    },
  },
  'knowledge.retrieval': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'knowledge.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'knowledge',
      group: 'knowledge',
    },
  },
  'knowledge.context.prepare': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'knowledge.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'knowledge',
      group: 'knowledge',
    },
  },
  'knowledge.proposal.draft': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'knowledge.propose',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'knowledge',
      group: 'knowledge',
    },
  },
  'knowledge.repair.suggest': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'knowledge.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'knowledge',
      group: 'knowledge',
    },
  },
  'knowledge.health.check': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'knowledge.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'knowledge',
      group: 'knowledge',
    },
  },
  'knowledge.proposal.read': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'review.apply',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'knowledge',
      group: 'knowledge',
    },
  },
  'knowledge.proposal.decide': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'review.apply',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'knowledge',
      group: 'knowledge',
    },
  },
  'knowledge.proposal.reverse': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'knowledge.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'knowledge',
      group: 'knowledge',
    },
  },
  'knowledge.schema.apply': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'knowledge.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'knowledge',
      group: 'knowledge',
    },
  },
  'knowledge.schema.preview': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'knowledge.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'knowledge',
      group: 'knowledge',
    },
  },
  'knowledge.notebook.history': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'knowledge.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'knowledge',
      group: 'knowledge',
    },
  },
  'knowledge.notebook.diff': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'knowledge.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'knowledge',
      group: 'knowledge',
    },
  },
  'knowledge.notebook.restore': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'knowledge.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'knowledge',
      group: 'knowledge',
    },
  },
  'knowledge.notebook.update': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'knowledge.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'knowledge',
      group: 'knowledge',
    },
  },
  'knowledge.notebook.list': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'knowledge.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'knowledge',
      group: 'knowledge',
    },
  },
  'knowledge.notebook.create': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'knowledge.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'knowledge',
      group: 'knowledge',
    },
  },
  'knowledge.notebook.delete': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'knowledge.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'knowledge',
      group: 'knowledge',
    },
  },
  'knowledge.notebook.mask': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'knowledge.mask',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'knowledge',
      group: 'knowledge',
    },
  },
  'knowledge.notebook.unmask': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'knowledge.mask',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'knowledge',
      group: 'knowledge',
    },
  },
  'knowledge.notebook.masks': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'knowledge.mask',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'knowledge',
      group: 'knowledge',
    },
  },
  'knowledge.package.export': {
    binding: 'streaming',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'knowledge.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'knowledge',
      group: 'knowledge',
    },
  },
  'knowledge.package.import': {
    binding: 'streaming',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'knowledge.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'knowledge',
      group: 'knowledge',
    },
  },
  'memory.ask': {
    binding: 'json',
    scope: {
      kind: 'user',
    },
    mutating: false,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'memory',
      group: 'memory',
    },
  },
  'memory.tell': {
    binding: 'json',
    scope: {
      kind: 'user',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'memory',
      group: 'memory',
    },
  },
  'memory.maintain': {
    binding: 'json',
    scope: {
      kind: 'user',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'memory',
      group: 'memory',
    },
  },
  'memory.proposal.read': {
    binding: 'json',
    scope: {
      kind: 'user',
    },
    mutating: false,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'memory',
      group: 'memory',
    },
  },
  'memory.proposal.decide': {
    binding: 'json',
    scope: {
      kind: 'user',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'memory',
      group: 'memory',
    },
  },
  'memory.search': {
    binding: 'json',
    scope: {
      kind: 'user',
    },
    mutating: false,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'memory',
      group: 'memory',
    },
  },
  'memory.source.register': {
    binding: 'json',
    scope: {
      kind: 'user',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'memory',
      group: 'memory',
    },
  },
  'memory.source.list': {
    binding: 'json',
    scope: {
      kind: 'user',
    },
    mutating: false,
    policyOperation: 'knowledge.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'memory',
      group: 'memory',
    },
  },
  'memory.source.read': {
    binding: 'json',
    scope: {
      kind: 'user',
    },
    mutating: false,
    policyOperation: 'knowledge.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'memory',
      group: 'memory',
    },
  },
  'memory.list': {
    binding: 'json',
    scope: {
      kind: 'user',
    },
    mutating: false,
    policyOperation: 'knowledge.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'memory',
      group: 'memory',
    },
  },
  'memory.read': {
    binding: 'json',
    scope: {
      kind: 'user',
    },
    mutating: false,
    policyOperation: 'knowledge.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'memory',
      group: 'memory',
    },
  },
  'memory.create': {
    binding: 'json',
    scope: {
      kind: 'user',
    },
    mutating: true,
    policyOperation: 'knowledge.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'memory',
      group: 'memory',
    },
  },
  'memory.update': {
    binding: 'json',
    scope: {
      kind: 'user',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'memory',
      group: 'memory',
    },
  },
  'memory.notebook.history': {
    binding: 'json',
    scope: {
      kind: 'user',
    },
    mutating: false,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'memory',
      group: 'memory',
    },
  },
  'memory.notebook.diff': {
    binding: 'json',
    scope: {
      kind: 'user',
    },
    mutating: false,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'memory',
      group: 'memory',
    },
  },
  'memory.notebook.restore': {
    binding: 'json',
    scope: {
      kind: 'user',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'memory',
      group: 'memory',
    },
  },
  'memory.forget': {
    binding: 'json',
    scope: {
      kind: 'user',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'memory',
      group: 'memory',
    },
  },
  'artifact.version-list': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'artifact.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'artifact',
      group: 'artifact',
    },
  },
  'artifact.version-read': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'artifact.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'artifact',
      group: 'artifact',
    },
  },
  'artifact.version-commit': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'artifact.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'artifact',
      group: 'artifact',
    },
  },
  'artifact.version-file-commit': {
    binding: 'streaming',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'artifact.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'artifact',
      group: 'artifact',
    },
  },
  'artifact.list': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'artifact.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'artifact',
      group: 'artifact',
    },
  },
  'artifact.read': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'artifact.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'artifact',
      group: 'artifact',
    },
  },
  'artifact.import': {
    binding: 'streaming',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'artifact.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'artifact',
      group: 'artifact',
    },
  },
  'artifact.import-inline': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'artifact.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'artifact',
      group: 'artifact',
    },
  },
  'artifact.file-read': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'artifact.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'artifact',
      group: 'artifact',
    },
  },
  'artifact.download': {
    binding: 'streaming',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'artifact.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'artifact',
      group: 'artifact',
    },
  },
  'artifact.folder-read': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'artifact.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'artifact',
      group: 'artifact',
    },
  },
  'artifact.folder-extract': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'artifact.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'artifact',
      group: 'artifact',
    },
  },
  'artifact.introduce': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'artifact.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'artifact',
      group: 'artifact',
    },
  },
  'artifact.review-list': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'artifact.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'artifact',
      group: 'artifact',
    },
  },
  'artifact.review.select': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'review.apply',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'artifact',
      group: 'artifact',
    },
  },
  'artifact.review.decide': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'review.apply',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'artifact',
      group: 'artifact',
    },
  },
  'goal.create': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'goal',
      group: 'goal',
    },
  },
  'goal.intent.revise': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'goal',
      group: 'goal',
    },
  },
  'goal.settings.update': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'goal',
      group: 'goal',
    },
  },
  'goal.pause': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'goal',
      group: 'goal',
    },
  },
  'goal.resume': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'goal',
      group: 'goal',
    },
  },
  'goal.card.create': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'goal',
      group: 'goal',
    },
  },
  'goal.card.edit': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'goal',
      group: 'goal',
    },
  },
  'goal.card.cancel': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'goal',
      group: 'goal',
    },
  },
  'goal.change.propose': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'goal',
      group: 'goal',
    },
  },
  'goal.entry.add': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'goal',
      group: 'goal',
    },
  },
  'goal.conversation.link': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'goal',
      group: 'goal',
    },
  },
  'goal.cancel': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'goal',
      group: 'goal',
    },
  },
  'goal.completion.accept': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'goal',
      group: 'goal',
    },
  },
  'goal.read': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'thread.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'goal',
      group: 'goal',
    },
  },
  'goal.graph': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'thread.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'goal',
      group: 'goal',
    },
  },
  'sync.review-list': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'workspace.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'sync',
      group: 'sync',
    },
  },
  'sync.review-read': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'workspace.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'sync',
      group: 'sync',
    },
  },
  'sync.turn-changes': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'thread.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'sync',
      group: 'sync',
    },
  },
  'sync.review-decide': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'review.apply',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'sync',
      group: 'sync',
    },
  },
  'sync.input-snapshot-list': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'workspace.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'sync',
      group: 'sync',
    },
  },
  'sync.materialization-list': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'workspace.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'sync',
      group: 'sync',
    },
  },
  'sync.output-manifest-list': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'workspace.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'sync',
      group: 'sync',
    },
  },
  'sync.change-set-list': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'workspace.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'sync',
      group: 'sync',
    },
  },
  'sync.staged-review-list': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'workspace.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'sync',
      group: 'sync',
    },
  },
  'sync.apply-result-list': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'workspace.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'sync',
      group: 'sync',
    },
  },
  'sync.apply-plan-list': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'workspace.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'sync',
      group: 'sync',
    },
  },
  'sync.reconciliation-list': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'workspace.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'sync',
      group: 'sync',
    },
  },
  'sync.recovery-decide': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'review.apply',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'sync',
      group: 'sync',
    },
  },
  'sync.quarantine-list': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'workspace.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'sync',
      group: 'sync',
    },
  },
  'sync.apply-result-read': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'workspace.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'sync',
      group: 'sync',
    },
  },
  'conversation.targets': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'thread.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'conversation',
      group: 'conversation',
    },
  },
  'conversation.navigation': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'workspace.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'conversation',
      group: 'conversation',
    },
  },
  'conversation.submit': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'turn.run',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'conversation',
      group: 'conversation',
    },
  },
  'composer.transcribe': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'llm.gateway.use',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'composer',
      group: 'composer',
    },
  },
  'task.steer': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'turn.run',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'task',
      group: 'task',
    },
  },
  'task.start': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'turn.run',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'task',
      group: 'task',
    },
  },
  'attention.list': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'audit.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'attention',
      group: 'attention',
    },
  },
  'approval.respond': {
    binding: 'json',
    scope: {
      kind: 'opaque-child-workspace',
      childOwner: 'pending-request',
      field: 'workspaceId',
      childField: 'approvalRequestId',
    },
    mutating: true,
    policyOperation: 'approval.respond',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'approval',
    },
  },
  'question.answer': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'approval.respond',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'question',
    },
  },
  'pending-request.withdraw': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'approval.respond',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'pending-request',
    },
  },
  'agent.start': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'turn.run',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'agent',
      group: 'agent',
    },
  },
  'agent.health-refresh': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'turn.run',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'agent',
      group: 'agent',
    },
  },
  'agent.list': {
    binding: 'json',
    scope: {
      kind: 'authorized-workspace-set',
    },
    mutating: false,
    policyOperation: 'workspace.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'agent',
      group: 'agent',
    },
  },
  'agent.read': {
    binding: 'json',
    scope: {
      kind: 'authorized-workspace-set',
    },
    mutating: false,
    policyOperation: 'workspace.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'agent',
      group: 'agent',
    },
  },
  'catalog.read': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'workspace.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'catalog',
      group: 'catalog',
    },
  },
  'catalog.skill-list': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'workspace.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'catalog',
      group: 'catalog',
    },
  },
  'catalog.skill-import': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.configure',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'catalog',
      group: 'catalog',
    },
  },
  'catalog.skill-version-list': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'workspace.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'catalog',
      group: 'catalog',
    },
  },
  'catalog.skill-update-check': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'workspace.configure',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'catalog',
      group: 'catalog',
    },
  },
  'catalog.skill-version-read': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'workspace.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'catalog',
      group: 'catalog',
    },
  },
  'catalog.skill-content-read': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'workspace.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'catalog',
      group: 'catalog',
    },
  },
  'catalog.skill-diff': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'workspace.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'catalog',
      group: 'catalog',
    },
  },
  'catalog.skill-remove': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.configure',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'catalog',
      group: 'catalog',
    },
  },
  'catalog.skill-purge': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.configure',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'catalog',
      group: 'catalog',
    },
  },
  'catalog.skill-candidate-submit': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'catalog',
      group: 'catalog',
    },
  },
  'catalog.skill-candidate-decide': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.configure',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'catalog',
      group: 'catalog',
    },
  },
  'catalog.skill-candidate-withdraw': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'catalog',
      group: 'catalog',
    },
  },
  'catalog.skill-select': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.configure',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'catalog',
      group: 'catalog',
    },
  },
  'catalog.skill-pin': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.configure',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'catalog',
      group: 'catalog',
    },
  },
  'catalog.mcp-list': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'workspace.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'catalog',
      group: 'catalog',
    },
  },
  'catalog.mcp-create': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.configure',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'catalog',
      group: 'catalog',
    },
  },
  'catalog.mcp-stage-version': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.configure',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'catalog',
      group: 'catalog',
    },
  },
  'catalog.mcp-remove': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.configure',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'catalog',
      group: 'catalog',
    },
  },
  'catalog.mcp-select': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.configure',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'catalog',
      group: 'catalog',
    },
  },
  'catalog.mcp-binding': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.configure',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'catalog',
      group: 'catalog',
    },
  },
  'catalog.plugin-list': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'workspace.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'catalog',
      group: 'catalog',
    },
  },
  'catalog.plugin-import': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.configure',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'catalog',
      group: 'catalog',
    },
  },
  'action.connector-check': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'action.discover',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'action',
      group: 'action',
    },
  },
  'action.search': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'action.discover',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'action',
      group: 'action',
    },
  },
  'action.describe': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'action.discover',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'action',
      group: 'action',
    },
  },
  'action.read': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'action.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'action',
      group: 'action',
    },
  },
  'action.call': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'action.execute',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'action',
      group: 'action',
    },
  },
  'administration.connector-stage': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'administration',
      group: 'administration',
    },
  },
  'administration.connector-list': {
    binding: 'json',
    scope: { kind: 'server' },
    mutating: false,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: { kind: 'switchable', owner: 'administration', group: 'administration' },
  },
  'administration.connector-worker-check': {
    binding: 'json',
    scope: { kind: 'body-workspace', field: 'workspaceId' },
    mutating: false,
    policyOperation: 'workspace.read',
    usesBootstrapSecret: false,
    exposure: { kind: 'switchable', owner: 'administration', group: 'administration' },
  },
  'administration.connector-inspect': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: false,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'administration',
      group: 'administration',
    },
  },
  'administration.connector-select': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'administration',
      group: 'administration',
    },
  },
  'administration.connector-disable': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'administration',
      group: 'administration',
    },
  },
  'administration.connector-remove': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'administration',
      group: 'administration',
    },
  },
  'administration.mcp-discovery-preview': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: false,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'administration',
      group: 'administration',
    },
  },
  'administration.server-mcp-list': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: false,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'administration',
      group: 'administration',
    },
  },
  'administration.server-mcp-read': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: false,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'administration',
      group: 'administration',
    },
  },
  'administration.server-mcp-create': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'administration',
      group: 'administration',
    },
  },
  'administration.server-mcp-stage-version': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'administration',
      group: 'administration',
    },
  },
  'administration.server-mcp-select-version': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'administration',
      group: 'administration',
    },
  },
  'administration.server-mcp-update-binding': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'administration',
      group: 'administration',
    },
  },
  'administration.server-mcp-remove': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'administration',
      group: 'administration',
    },
  },
  'vault.server-mcp-secret-create': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'vault',
      group: 'vault',
    },
  },
  'vault.server-mcp-secret-rotate': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'vault',
      group: 'vault',
    },
  },
  'vault.server-mcp-secret-revoke': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'vault',
      group: 'vault',
    },
  },
  'vault.server-mcp-reference-list': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: false,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'vault',
      group: 'vault',
    },
  },
  'vault.server-mcp-grant-create': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'vault',
      group: 'vault',
    },
  },
  'vault.server-mcp-grant-list': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: false,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'vault',
      group: 'vault',
    },
  },
  'vault.server-mcp-grant-revoke': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'vault',
      group: 'vault',
    },
  },
  'vault.server-mcp-grant-narrow': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'vault',
      group: 'vault',
    },
  },
  'catalog.shared-mcp-list': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'workspace.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'catalog',
      group: 'catalog',
    },
  },
  'catalog.shared-mcp-set-disabled': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.configure',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'catalog',
      group: 'catalog',
    },
  },
  'knowledge.server.maintain': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'knowledge.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'knowledge',
    },
  },
  'knowledge.server.tell': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'knowledge.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'knowledge',
    },
  },
  'thread.server.list': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: false,
    policyOperation: 'thread.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'thread',
    },
  },
  'thread.server.read': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: false,
    policyOperation: 'thread.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'thread',
    },
  },
  'turn.server.interrupt': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'turn.run',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'turn',
    },
  },
  'knowledge.server.proposal.read': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: false,
    policyOperation: 'knowledge.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'knowledge',
    },
  },
  'knowledge.server.proposal.decide': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'review.apply',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'knowledge',
    },
  },
  'knowledge.server.mask': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'knowledge.mask',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'knowledge',
    },
  },
  'knowledge.server.unmask': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'knowledge.mask',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'knowledge',
    },
  },
  'knowledge.server.masks': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: false,
    policyOperation: 'knowledge.mask',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'knowledge',
    },
  },
  'knowledge.server.restore': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'knowledge.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'knowledge',
    },
  },
  'catalog.light-app-list': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'workspace.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'catalog',
      group: 'catalog',
    },
  },
  'catalog.light-app-read': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'workspace.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'catalog',
      group: 'catalog',
    },
  },
  'catalog.light-app-import': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.configure',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'catalog',
      group: 'catalog',
    },
  },
  'catalog.light-app-history-import': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.configure',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'catalog',
      group: 'catalog',
    },
  },
  'catalog.light-app-export': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'workspace.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'catalog',
      group: 'catalog',
    },
  },
  'catalog.light-app-select': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.configure',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'catalog',
      group: 'catalog',
    },
  },
  'catalog.light-app-pin': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.configure',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'catalog',
      group: 'catalog',
    },
  },
  'kernel.apps.instantiate': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.configure',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'kernel',
      group: 'kernel',
    },
  },
  'kernel.schema.activate': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.configure',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'kernel',
      group: 'kernel',
    },
  },
  'kernel.snapshots.list': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'workspace.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'kernel',
      group: 'kernel',
    },
  },
  'kernel.snapshots.rollback': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.configure',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'kernel',
      group: 'kernel',
    },
  },
  'kernel.format.upgrade': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.configure',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'kernel',
      group: 'kernel',
    },
  },
  'worker.list': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'workspace.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'worker',
      group: 'worker',
    },
  },
  'usage.read': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'audit.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'usage',
      group: 'usage',
    },
  },
  'audit.workspace-list': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'audit.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'audit',
      group: 'audit',
    },
  },
  'audit.server-list': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: false,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'audit',
      group: 'audit',
    },
  },
  'evidence.bundle-list': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'audit.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'evidence',
      group: 'evidence',
    },
  },
  'evidence.runtime-list': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'audit.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'evidence',
      group: 'evidence',
    },
  },
  'permission.workspace-list': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'audit.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'permission',
      group: 'permission',
    },
  },
  'permission.decision-read': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'audit.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'permission',
      group: 'permission',
    },
  },
  'permission.server-list': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: false,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'permission',
      group: 'permission',
    },
  },
  'material.list': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'workspace.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'material',
      group: 'material',
    },
  },
  'material.create': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'material',
      group: 'material',
    },
  },
  'material.read': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'workspace.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'material',
      group: 'material',
    },
  },
  'material.revision-list': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'workspace.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'material',
      group: 'material',
    },
  },
  'material.revision-save': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'material',
      group: 'material',
    },
  },
  'material.revision-read': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'workspace.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'material',
      group: 'material',
    },
  },
  'material.thread-read': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'thread.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'material',
      group: 'material',
    },
  },
  'material.bind': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'material',
      group: 'material',
    },
  },
  'material.unbind': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'material',
      group: 'material',
    },
  },
  'material.exclude': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'material',
      group: 'material',
    },
  },
  'material.restore': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'material',
      group: 'material',
    },
  },
  'evaluation.candidate-set-create': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'artifact.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'evaluation',
      group: 'evaluation',
    },
  },
  'evaluation.candidate-set-list': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'artifact.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'evaluation',
      group: 'evaluation',
    },
  },
  'evaluation.candidate-set-read': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'artifact.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'evaluation',
      group: 'evaluation',
    },
  },
  'evaluation.candidate-set-select': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'review.apply',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'evaluation',
      group: 'evaluation',
    },
  },
  'evaluation.judgement-add': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'evaluation',
      group: 'evaluation',
    },
  },
  'material.range-correct': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.write',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'switchable',
      owner: 'material',
      group: 'material',
    },
  },
  'worker-environment.list': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'workspace.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'worker-environment',
    },
  },
  'worker-environment.select': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'workspace.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'worker-environment',
    },
  },
  'worker-environment.status': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: false,
    policyOperation: 'workspace.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'worker-environment',
    },
  },
  'worker-environment.purge': {
    binding: 'json',
    scope: {
      kind: 'body-workspace',
      field: 'workspaceId',
    },
    mutating: true,
    policyOperation: 'workspace.configure',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'worker-environment',
    },
  },
  'worker-environment.prepare': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'worker-environment',
    },
  },
  'worker-environment.recover': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'worker-environment',
    },
  },
  'worker-environment.activate': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'worker-environment',
    },
  },
  'administration.configuration-apply': {
    binding: 'json',
    scope: {
      kind: 'actor-quick-chat-workspace',
    },
    mutating: true,
    policyOperation: 'turn.run',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'administration',
    },
  },
  'administration.conversation-submit': {
    binding: 'json',
    scope: {
      kind: 'actor-quick-chat-workspace',
    },
    mutating: true,
    policyOperation: 'turn.run',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'administration',
    },
  },
  'administration.cleanup-read': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: false,
    policyOperation: 'audit.read',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'administration',
    },
  },
  'administration.attempt-abandon': {
    binding: 'json',
    scope: {
      kind: 'opaque-child-workspace',
      childOwner: 'scheduler-attempt',
      childField: 'attemptId',
    },
    mutating: true,
    policyOperation: 'deployment.recover',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'administration',
    },
  },
  'app-update.preflight': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: false,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'app-update',
    },
  },
  'app-update.prepare': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'app-update',
    },
  },
  'app-update.start': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'app-update',
    },
  },
  'app-update.status': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: false,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'app-update',
    },
  },
  'diagnostics.app': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: false,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'diagnostics',
    },
  },
  'diagnostics.setup': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: false,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'diagnostics',
    },
  },
  'diagnostics.security-posture': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: false,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'diagnostics',
    },
  },
  'nanohost.enroll': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'nanohost',
    },
  },
  'nanohost.runtime-target': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: false,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'nanohost',
    },
  },
  'nanohost.token-issue': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'nanohost',
    },
  },
  'nanohost.token-rotate': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'nanohost',
    },
  },
  'nanohost.token-rotation-abort': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'nanohost',
    },
  },
  'nanohost.decommission': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'nanohost',
    },
  },
  'nanohost.fence-read': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: false,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'nanohost',
    },
  },
  'nanohost.fence': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'nanohost',
    },
  },
  'backup.create': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'backup',
    },
  },
  'backup.verify': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: false,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'backup',
    },
  },
  'storage.layout-report': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: false,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'storage',
    },
  },
  'workspace.backup-capture': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'workspace',
    },
  },
  'workspace.backup-verify': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: false,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'workspace',
    },
  },
  'workspace.backup-restore-preview': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: false,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'workspace',
    },
  },
  'workspace.backup-restore': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'workspace',
    },
  },
  'workspace.backup-remove': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'workspace',
    },
  },
  'workspace.recovery-inspect': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: false,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'workspace',
    },
  },
  'workspace.recovery-finish': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'workspace',
    },
  },
  'workspace.recovery-abandon': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'workspace',
    },
  },
  'workspace.backup-download': {
    binding: 'streaming',
    scope: {
      kind: 'server',
    },
    mutating: false,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'workspace',
    },
  },
  'token.my-admin-list': {
    binding: 'json',
    scope: {
      kind: 'user',
    },
    mutating: false,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'token',
    },
  },
  'token.my-admin-default': {
    binding: 'json',
    scope: {
      kind: 'user',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'token',
    },
  },
  'user.registration-invite': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'user',
    },
  },
  'token.create': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'token',
    },
  },
  'token.set-delegation': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'token',
    },
  },
  'token.rotate': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'token',
    },
  },
  'bootstrap.consume': {
    binding: 'json',
    scope: {
      kind: 'server',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: true,
    exposure: {
      kind: 'independent',
      owner: 'bootstrap',
    },
  },
  'credential.list': {
    binding: 'json',
    scope: {
      kind: 'user',
    },
    mutating: false,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'credential',
    },
  },
  'credential.revoke': {
    binding: 'json',
    scope: {
      kind: 'user',
    },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: {
      kind: 'independent',
      owner: 'credential',
    },
  },
  'mcp.oauth-preview': {
    binding: 'json',
    scope: { kind: 'user' },
    mutating: false,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: { kind: 'switchable', owner: 'mcp', group: 'mcp' },
  },
  'mcp.oauth-approve': {
    binding: 'json',
    scope: { kind: 'user' },
    mutating: true,
    policyOperation: 'api.call',
    usesBootstrapSecret: false,
    exposure: { kind: 'switchable', owner: 'mcp', group: 'mcp' },
  },
  'policy.write': {
    binding: 'native',
    policyOperation: 'workspace.configure',
    exposure: {
      kind: 'independent',
      owner: 'policy',
    },
    insertionPoints: {
      crossings: ['administration'],
      stages: ['propose', 'decide', 'commit', 'completed'],
      modes: [],
      participantKinds: [],
      gateResults: [],
      gateFailures: [],
    },
  },
  'mcp.call-tool': {
    binding: 'native',
    policyOperation: 'tool.use',
    exposure: {
      kind: 'switchable',
      owner: 'mcp',
      group: 'worker-mcp',
    },
    insertionPoints: {
      crossings: ['dispatch'],
      stages: ['propose', 'decide', 'commit', 'completed'],
      modes: ['observe', 'advise', 'gate', 'transform'],
      participantKinds: ['deterministic', 'agent'],
      gateResults: ['allow', 'deny', 'escalate'],
      gateFailures: ['error', 'escalate-to-human'],
    },
  },
} as const satisfies Readonly<Record<string, OperationMetadata>>);

/** Every registered API and native operation identifier. */
export type RegisteredOperationId = keyof typeof OPERATION_METADATA;

/** Every API operation identifier (excluding native-only operations). */
export type ApiOperationId = {
  [K in RegisteredOperationId]: (typeof OPERATION_METADATA)[K]['binding'] extends 'native'
    ? never
    : K;
}[RegisteredOperationId];

/**
 * Who answers for each served route that is not an operation, and the group with which an administrator
 * turns it off. Core starts only when this is exactly what it serves, and each switch is checked where
 * its route does its work.
 */
export const NON_API_EXPOSURE_METADATA = deepFreeze({
  // The middleware that every request passes.
  'ALL /*': {
    exposure: { kind: 'independent', owner: 'app' },
  },
  'ALL /api/*': {
    exposure: { kind: 'independent', owner: 'auth' },
  },
  'ALL /v1/*': {
    exposure: { kind: 'independent', owner: 'auth' },
  },
  // What everyone may ask, and the sign-in without which nobody could turn an entry on again.
  'GET /health': {
    exposure: { kind: 'independent', owner: 'app' },
  },
  'GET /api/health': {
    exposure: { kind: 'independent', owner: 'app' },
  },
  'GET /api/meta': {
    exposure: { kind: 'independent', owner: 'app' },
  },
  'GET /api/openapi.json': {
    exposure: { kind: 'independent', owner: 'app' },
  },
  'ALL /api/auth/*': {
    exposure: { kind: 'independent', owner: 'auth' },
  },
  // The program presents its connection key as a Bearer credential, not a Core Token.
  'POST /api/channels/program': {
    exposure: { kind: 'switchable', owner: 'channel', group: 'channel' },
  },
  // The model gateway, for people and for Workers.
  'GET /v1/models': {
    exposure: { kind: 'switchable', owner: 'llm', group: 'llm-gateway' },
  },
  'POST /v1/chat/completions': {
    exposure: { kind: 'switchable', owner: 'llm', group: 'llm-gateway' },
  },
  'POST /v1/responses': {
    exposure: { kind: 'switchable', owner: 'llm', group: 'llm-gateway' },
  },
  'POST /inference/v1/chat/completions': {
    exposure: { kind: 'switchable', owner: 'llm', group: 'llm-gateway' },
  },
  'POST /inference/v1/responses': {
    exposure: { kind: 'switchable', owner: 'llm', group: 'llm-gateway' },
  },
  'GET /api/workspaces/:workspaceId/threads/:threadId/events': {
    exposure: { kind: 'switchable', owner: 'thread', group: 'thread' },
  },
  'GET /api/workspaces/:workspaceId/turn-outcomes': {
    exposure: { kind: 'switchable', owner: 'thread', group: 'thread' },
  },
  // The agents that people connect. Every other method of the entry is refused by itself.
  'GET /.well-known/oauth-protected-resource': {
    exposure: { kind: 'switchable', owner: 'mcp', group: 'mcp' },
  },
  'GET /.well-known/oauth-protected-resource/mcp': {
    exposure: { kind: 'switchable', owner: 'mcp', group: 'mcp' },
  },
  'GET /.well-known/oauth-authorization-server': {
    exposure: { kind: 'switchable', owner: 'mcp', group: 'mcp' },
  },
  'POST /api/oauth/register': {
    exposure: { kind: 'switchable', owner: 'mcp', group: 'mcp' },
  },
  'POST /api/oauth/token': {
    exposure: { kind: 'switchable', owner: 'mcp', group: 'mcp' },
  },
  'POST /mcp': {
    exposure: { kind: 'switchable', owner: 'mcp', group: 'mcp' },
  },
  'ALL /mcp': {
    exposure: { kind: 'independent', owner: 'mcp' },
  },
  // The Tools of a Worker.
  'POST /capabilities/mcp/:serverId': {
    exposure: { kind: 'switchable', owner: 'mcp', group: 'worker-mcp' },
  },
  // The private connection with a Host and its Workers. Core stops, settles and recovers work through
  // it, so nothing may turn it off.
  'POST /worker-control/harness/poll': {
    exposure: { kind: 'independent', owner: 'worker' },
  },
  'POST /worker-control/harness/result': {
    exposure: { kind: 'independent', owner: 'worker' },
  },
  'POST /worker-control/harness/login': {
    exposure: { kind: 'independent', owner: 'worker' },
  },
  'POST /worker-control/credential-helper': {
    exposure: { kind: 'independent', owner: 'worker' },
  },
  'POST /worker-control/heartbeat': {
    exposure: { kind: 'independent', owner: 'worker' },
  },
  'POST /worker-control/events/append': {
    exposure: { kind: 'independent', owner: 'worker' },
  },
  'POST /worker-control/artifacts': {
    exposure: { kind: 'independent', owner: 'worker' },
  },
  'POST /worker-control/capability-summaries': {
    exposure: { kind: 'independent', owner: 'worker' },
  },
  'POST /worker-control/supply-refresh-ack': {
    exposure: { kind: 'independent', owner: 'worker' },
  },
  'POST /worker-control/final-status': {
    exposure: { kind: 'independent', owner: 'worker' },
  },
  'POST /api/nanohost/transport/session/admit': {
    exposure: { kind: 'independent', owner: 'auth' },
  },
  'ALL /api/nanohost/transport/session/readiness': {
    exposure: { kind: 'independent', owner: 'auth' },
  },
  'ALL /api/nanohost/transport/objects/exchange': {
    exposure: { kind: 'independent', owner: 'nanohost' },
  },
  'ALL /api/nanohost/transport/objects/bytes/build-input': {
    exposure: { kind: 'independent', owner: 'nanohost' },
  },
  'ALL /api/nanohost/transport/objects/bytes/import': {
    exposure: { kind: 'independent', owner: 'nanohost' },
  },
  'ALL /api/nanohost/transport/objects/bytes/export': {
    exposure: { kind: 'independent', owner: 'nanohost' },
  },
  'ALL /api/nanohost/transport/objects/bytes/collect-checks': {
    exposure: { kind: 'independent', owner: 'nanohost' },
  },
  'ALL /api/nanohost/transport/objects/bytes/collect': {
    exposure: { kind: 'independent', owner: 'nanohost' },
  },
} as const satisfies Readonly<Record<string, { readonly exposure: OperationExposure }>>);

/** A served route that is not an operation and that an administrator can turn off. */
export type SwitchableRoute = {
  [K in keyof typeof NON_API_EXPOSURE_METADATA]: (typeof NON_API_EXPOSURE_METADATA)[K]['exposure']['kind'] extends 'switchable'
    ? K
    : never;
}[keyof typeof NON_API_EXPOSURE_METADATA];

/** Canonical Vault operation identifiers in declaration order. */
export const VAULT_OPERATION_IDS = Object.freeze([
  'vault.login-list',
  'vault.login-quarantine',
  'vault.login-release',
  'vault.binding-deliver',
  'vault.binding-replace',
  'vault.binding-revoke',
  'vault.grant-request',
  'vault.grant-request-list',
  'vault.grant-issue',
  'vault.restore-status',
  'vault.restore-confirm',
  'vault.restore-declare-place',
  'vault.status',
  'vault.unlock',
  'vault.lock',
  'vault.bootstrap-codex-auth',
  'vault.provider-api-key-set',
  'vault.secret-reveal',
  'vault.user-reference-list',
  'vault.user-use-list',
  'vault.user-secret-create',
  'vault.user-secret-rotate',
  'vault.user-secret-edit',
  'vault.user-secret-reveal',
  'vault.user-secret-revoke',
  'vault.user-secret-emergency-revoke',
  'vault.user-withdrawal-preview',
  'vault.share-create',
  'vault.share-revoke',
  'vault.share-list',
  'vault.workspace-share-list',
  'vault.secret-create',
  'vault.secret-rotate',
  'vault.secret-edit',
  'vault.secret-revoke',
  'vault.secret-emergency-revoke',
  'vault.withdrawal-preview',
  'vault.grant-create',
  'vault.grant-narrow',
  'vault.grant-withdraw',
  'vault.grant-revoke',
  'vault.reference-rebind',
  'vault.reference-list',
  'vault.grant-list',
  'vault.use-list',
  'vault.server-use-list',
] as const satisfies readonly ApiOperationId[]);

/** Canonical Vault operation identifier. */
export type VaultOperationId = (typeof VAULT_OPERATION_IDS)[number];
