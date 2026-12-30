import { ConfigBundleExportRequestSchema } from '@openkit/app-api-schemas';
import {
  type ConfigEntityKey,
  ConfigEntityKeySchema,
  type ConfigKindId,
  ConfigKindIdSchema,
  type ConfigScopeKind,
  ConfigScopeKindSchema,
} from '@openkit/config-schema';

/** Standing configuration operations governed by the single config-scope authority owner. */
export type ConfigScopeOperationId =
  | 'config.read'
  | 'config.list'
  | 'config.list-revisions'
  | 'config.export'
  | 'config.validate'
  | 'config.apply'
  | 'config.bundle-export'
  | 'config.bundle-apply';

/** Parsed request identity fed into the single config-scope authority decision rule. */
export type ConfigScopeAuthorityRequest =
  | {
      readonly operation:
        | 'config.read'
        | 'config.list-revisions'
        | 'config.export'
        | 'config.validate'
        | 'config.apply';
      readonly key: ConfigEntityKey;
    }
  | {
      readonly operation: 'config.list';
      readonly scopeKind: ConfigScopeKind;
      readonly ownerId: string;
      readonly kind?: ConfigKindId | undefined;
    }
  | {
      readonly operation: 'config.bundle-export';
      readonly scopeKind: ConfigScopeKind;
      readonly ownerId: string;
      readonly keys?: readonly Pick<ConfigEntityKey, 'kind' | 'instanceId'>[] | undefined;
    }
  | {
      readonly operation: 'config.bundle-apply';
      readonly scopeKind: ConfigScopeKind;
      readonly ownerId: string;
      readonly dryRun: boolean;
    };

/** Exact item filter enforced for non-administrator `config.list` responses. */
export interface ConfigNonAdminListFilter {
  readonly kind: 'user.preferences' | 'workspace.settings';
  readonly instanceId: 'default';
}

/** Single-owner authorization requirement derived from one parsed config operation request. */
export type ResolvedConfigScopeAuthority = {
  readonly effect: 'evaluate';
  /**
   * Whether technical deployment-administrator eligibility (`{ kind: 'server' }`, `'api.call'`)
   * is required in addition to the actual target authority below.
   */
  readonly requireServerAdmin: boolean;
  /** Primary target evaluated and recorded in linked permission decisions. */
  readonly target:
    | { readonly kind: 'server' }
    | { readonly kind: 'user' }
    | { readonly kind: 'user'; readonly userId: string }
    | { readonly kind: 'workspace'; readonly workspaceId: string };
  /** Primary Policy right evaluated on `target` and recorded in linked permission decisions. */
  readonly policyOperation: 'api.call' | 'workspace.configure' | 'workspace.read';
  /**
   * When true on a non-mutating Workspace operation whose primary right is
   * `'workspace.configure'`, also requires `'workspace.read'` on the same Workspace so a
   * `workspace.read` restriction always blocks Workspace configuration reads.
   */
  readonly requireWorkspaceRead?: true | undefined;
  readonly withoutConfigure?: 'refuse' | Pick<AdmittedConfigAuthority, 'omitKind'> | undefined;
  readonly mutating: boolean;
  readonly nonAdminListFilter?: ConfigNonAdminListFilter | undefined;
};

/** Admission-owned configuration authority result passed to handlers without a second rule. */
export interface AdmittedConfigAuthority {
  readonly allowChannelRefusalRemoval: boolean;
  readonly omitKind?: 'workspace.data-sources' | undefined;
  readonly nonAdminListFilter?: ConfigNonAdminListFilter | undefined;
}

/** Outcome of evaluating one resolved config-scope authority requirement against current facts. */
export type ConfigScopeAuthorityDecision =
  | {
      readonly allowed: true;
      readonly targetKind: 'server';
      readonly authority: AdmittedConfigAuthority;
    }
  | {
      readonly allowed: true;
      readonly targetKind: 'user';
      readonly authority: AdmittedConfigAuthority;
    }
  | {
      readonly allowed: true;
      readonly targetKind: 'workspace';
      readonly workspaceId: string;
      readonly authority: AdmittedConfigAuthority;
    }
  | {
      readonly allowed: false;
      readonly targetKind: 'server' | 'user' | 'workspace';
      readonly adminRequired: boolean;
    };

/** Extracts the exact typed config-scope request from a validated operation input, or null. */
export function parseConfigScopeRequest(
  operationId: string | null,
  input: Readonly<Record<string, unknown>>
): ConfigScopeAuthorityRequest | null {
  if (
    operationId === 'config.list' ||
    operationId === 'config.bundle-export' ||
    operationId === 'config.bundle-apply'
  ) {
    const scopeKind = ConfigScopeKindSchema.safeParse(input.scopeKind);
    if (!scopeKind.success || typeof input.ownerId !== 'string' || input.ownerId.length === 0) {
      return null;
    }
    if (operationId === 'config.bundle-export') {
      const keys = ConfigBundleExportRequestSchema.shape.keys.safeParse(input.keys);
      if (!keys.success) return null;
      return {
        operation: 'config.bundle-export',
        scopeKind: scopeKind.data,
        ownerId: input.ownerId,
        keys: keys.data,
      };
    }
    if (operationId === 'config.bundle-apply') {
      return {
        operation: 'config.bundle-apply',
        scopeKind: scopeKind.data,
        ownerId: input.ownerId,
        dryRun: input.dryRun === true,
      };
    }
    if (input.kind !== undefined) {
      const kind = ConfigKindIdSchema.safeParse(input.kind);
      if (!kind.success) return null;
      return {
        operation: 'config.list',
        scopeKind: scopeKind.data,
        ownerId: input.ownerId,
        kind: kind.data,
      };
    }
    return {
      operation: 'config.list',
      scopeKind: scopeKind.data,
      ownerId: input.ownerId,
    };
  }
  if (
    operationId === 'config.read' ||
    operationId === 'config.list-revisions' ||
    operationId === 'config.export' ||
    operationId === 'config.validate' ||
    operationId === 'config.apply'
  ) {
    const key = ConfigEntityKeySchema.safeParse(input.key);
    if (!key.success) return null;
    return { operation: operationId, key: key.data };
  }
  return null;
}

/**
 * Single owner deriving BOTH technical administrator eligibility and exact target Policy authority
 * for all eight standing configuration operations (`config.read`, `config.list`,
 * `config.list-revisions`, `config.export`, `config.validate`, `config.apply`,
 * `config.bundle-export`, and `config.bundle-apply`). Used identically by public operation
 * admission and ordered storage publication (including `beforeCommit` and replay).
 */
export function resolveConfigScopeAuthority(
  request: ConfigScopeAuthorityRequest,
  actorUserId: string
): ResolvedConfigScopeAuthority {
  if (request.operation === 'config.bundle-export') {
    if (request.scopeKind === 'server') {
      return {
        effect: 'evaluate',
        requireServerAdmin: true,
        target: { kind: 'server' },
        policyOperation: 'api.call',
        mutating: false,
      };
    }
    if (request.scopeKind === 'user') {
      return {
        effect: 'evaluate',
        requireServerAdmin: true,
        target:
          request.ownerId === actorUserId
            ? { kind: 'user' }
            : { kind: 'user', userId: request.ownerId },
        policyOperation: 'api.call',
        mutating: false,
      };
    }
    return {
      effect: 'evaluate',
      requireServerAdmin: true,
      target: { kind: 'workspace', workspaceId: request.ownerId },
      policyOperation: 'workspace.read',
      withoutConfigure:
        !request.keys || request.keys.some((key) => key.kind === 'workspace.data-sources')
          ? 'refuse'
          : undefined,
      mutating: false,
    };
  }

  if (request.operation === 'config.bundle-apply') {
    const mutating = !request.dryRun;
    if (request.scopeKind === 'server') {
      return {
        effect: 'evaluate',
        requireServerAdmin: true,
        target: { kind: 'server' },
        policyOperation: 'api.call',
        mutating,
      };
    }
    if (request.scopeKind === 'user') {
      return {
        effect: 'evaluate',
        requireServerAdmin: true,
        target:
          request.ownerId === actorUserId
            ? { kind: 'user' }
            : { kind: 'user', userId: request.ownerId },
        policyOperation: 'api.call',
        mutating,
      };
    }
    // Workspace bundle apply requires BOTH server administrator eligibility AND current target
    // Workspace authority (`workspace.configure` on commit/replay, `workspace.read` on dry-run).
    return {
      effect: 'evaluate',
      requireServerAdmin: true,
      target: { kind: 'workspace', workspaceId: request.ownerId },
      policyOperation: mutating ? 'workspace.configure' : 'workspace.read',
      mutating,
    };
  }

  if (request.operation === 'config.list') {
    if (request.scopeKind === 'server') {
      return {
        effect: 'evaluate',
        requireServerAdmin: true,
        target: { kind: 'server' },
        policyOperation: 'api.call',
        mutating: false,
      };
    }
    if (request.scopeKind === 'user') {
      const ordinarySlice = request.kind === undefined || request.kind === 'user.preferences';
      return {
        effect: 'evaluate',
        requireServerAdmin: !ordinarySlice,
        target:
          request.ownerId === actorUserId
            ? { kind: 'user' }
            : { kind: 'user', userId: request.ownerId },
        policyOperation: 'api.call',
        mutating: false,
        ...(ordinarySlice
          ? {
              nonAdminListFilter: {
                kind: 'user.preferences' as const,
                instanceId: 'default' as const,
              },
            }
          : {}),
      };
    }
    // Workspace scope: `workspace.settings` (or unfiltered list filtered to `workspace.settings/default`
    // for non-administrators) requires `workspace.configure` + `workspace.read`; any technical kind
    // requires BOTH server administrator eligibility AND `workspace.read`.
    const ordinarySlice = request.kind === undefined || request.kind === 'workspace.settings';
    if (ordinarySlice) {
      return {
        effect: 'evaluate',
        requireServerAdmin: false,
        target: { kind: 'workspace', workspaceId: request.ownerId },
        policyOperation: 'workspace.configure',
        requireWorkspaceRead: true,
        mutating: false,
        nonAdminListFilter: { kind: 'workspace.settings', instanceId: 'default' },
        withoutConfigure: { omitKind: 'workspace.data-sources' },
      };
    }
    return {
      effect: 'evaluate',
      requireServerAdmin: true,
      target: { kind: 'workspace', workspaceId: request.ownerId },
      policyOperation: 'workspace.read',
      withoutConfigure: { omitKind: 'workspace.data-sources' },
      mutating: false,
    };
  }

  const mutating = request.operation === 'config.apply';
  const { key } = request;
  if (key.scopeKind === 'server') {
    return {
      effect: 'evaluate',
      requireServerAdmin: true,
      target: { kind: 'server' },
      policyOperation: 'api.call',
      mutating,
    };
  }
  if (key.scopeKind === 'user') {
    const ordinaryKey =
      request.operation !== 'config.export' &&
      key.kind === 'user.preferences' &&
      key.instanceId === 'default';
    return {
      effect: 'evaluate',
      requireServerAdmin: !ordinaryKey || (mutating && key.ownerId !== actorUserId),
      target:
        key.ownerId === actorUserId ? { kind: 'user' } : { kind: 'user', userId: key.ownerId },
      policyOperation: 'api.call',
      mutating,
    };
  }
  // Workspace scope:
  // - Ordinary `workspace.settings/default` (read/list-revisions/validate/apply) requires
  //   `workspace.configure` (plus `workspace.read` on non-mutating reads) without server admin.
  // - Technical Workspace writes (`config.apply` on `workspace.data-sources`, `policy`, etc.)
  //   require BOTH server administrator eligibility AND `workspace.configure` on the Workspace.
  // - Technical Workspace reads/history/validate and `config.export` require BOTH server
  //   administrator eligibility AND `workspace.read` on the Workspace.
  const ordinaryKey =
    request.operation !== 'config.export' &&
    key.kind === 'workspace.settings' &&
    key.instanceId === 'default';
  if (ordinaryKey) {
    return {
      effect: 'evaluate',
      requireServerAdmin: false,
      target: { kind: 'workspace', workspaceId: key.ownerId },
      policyOperation: 'workspace.configure',
      ...(!mutating ? { requireWorkspaceRead: true as const } : {}),
      mutating,
    };
  }
  return {
    effect: 'evaluate',
    requireServerAdmin: true,
    target: { kind: 'workspace', workspaceId: key.ownerId },
    policyOperation: mutating ? 'workspace.configure' : 'workspace.read',
    // Historical reasons can identify a prior attachment even when the current catalog is empty.
    withoutConfigure:
      !mutating && request.operation !== 'config.validate' && key.kind === 'workspace.data-sources'
        ? 'refuse'
        : undefined,
    mutating,
  };
}
