import {
  type ConfigEntityKey,
  ConfigEntityKeySchema,
  type ConfigKindId,
  ConfigKindIdSchema,
  type ConfigScopeKind,
  ConfigScopeKindSchema,
} from '@openkit/config-schema';

/** Scope-addressed standing configuration operations governed by the shared config-scope owner. */
export type ConfigScopeOperationId =
  | 'config.read'
  | 'config.list'
  | 'config.list-revisions'
  | 'config.validate'
  | 'config.apply';

/** Parsed request identity fed into the single config-scope authority decision rule. */
export type ConfigScopeAuthorityRequest =
  | {
      readonly operation:
        | 'config.read'
        | 'config.list-revisions'
        | 'config.validate'
        | 'config.apply';
      readonly key: ConfigEntityKey;
    }
  | {
      readonly operation: 'config.list';
      readonly scopeKind: ConfigScopeKind;
      readonly ownerId: string;
      readonly kind?: ConfigKindId | undefined;
    };

/** Exact item filter enforced for non-administrator `config.list` responses. */
export interface ConfigNonAdminListFilter {
  readonly kind: 'user.preferences' | 'workspace.settings';
  readonly instanceId: 'default';
}

/** Single-owner authorization requirement derived from one parsed config operation request. */
export type ResolvedConfigScopeAuthority =
  | {
      readonly effect: 'deny';
      readonly check: 'config-user-owner-required';
      readonly targetKind: 'user';
    }
  | {
      readonly effect: 'evaluate';
      readonly target:
        | { readonly kind: 'server' }
        | { readonly kind: 'user' }
        | { readonly kind: 'user'; readonly userId: string }
        | { readonly kind: 'workspace'; readonly workspaceId: string };
      readonly policyOperation: 'api.call' | 'workspace.configure';
      readonly mutating: boolean;
      readonly nonAdminListFilter?: ConfigNonAdminListFilter | undefined;
    };

/** Admission-owned configuration authority result passed to handlers without a second rule. */
export interface AdmittedConfigAuthority {
  readonly allowChannelRefusalRemoval: boolean;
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
  if (operationId === 'config.list') {
    const scopeKind = ConfigScopeKindSchema.safeParse(input.scopeKind);
    if (!scopeKind.success || typeof input.ownerId !== 'string' || input.ownerId.length === 0) {
      return null;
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
 * Single owner deriving the authorized Policy target and required right for scope-addressed
 * standing configuration operations (`config.read`, `config.list`, `config.list-revisions`,
 * `config.validate`, and `config.apply`). Used identically by public operation admission and
 * ordered storage publication.
 */
export function resolveConfigScopeAuthority(
  request: ConfigScopeAuthorityRequest,
  actorUserId: string
): ResolvedConfigScopeAuthority {
  const mutating = request.operation === 'config.apply';
  if (request.operation === 'config.list') {
    if (request.scopeKind === 'server') {
      return {
        effect: 'evaluate',
        target: { kind: 'server' },
        policyOperation: 'api.call',
        mutating: false,
      };
    }
    if (request.scopeKind === 'user') {
      if (request.kind === undefined || request.kind === 'user.preferences') {
        return {
          effect: 'evaluate',
          target:
            request.ownerId === actorUserId
              ? { kind: 'user' }
              : { kind: 'user', userId: request.ownerId },
          policyOperation: 'api.call',
          mutating: false,
          nonAdminListFilter: { kind: 'user.preferences', instanceId: 'default' },
        };
      }
      return {
        effect: 'evaluate',
        target: { kind: 'server' },
        policyOperation: 'api.call',
        mutating: false,
      };
    }
    // Workspace scope: only `workspace.settings` (or unfiltered list filtered strictly to
    // `workspace.settings/default` for non-administrators) routes to `workspace.configure`.
    if (request.kind === undefined || request.kind === 'workspace.settings') {
      return {
        effect: 'evaluate',
        target: { kind: 'workspace', workspaceId: request.ownerId },
        policyOperation: 'workspace.configure',
        mutating: false,
        nonAdminListFilter: { kind: 'workspace.settings', instanceId: 'default' },
      };
    }
    return {
      effect: 'evaluate',
      target: { kind: 'server' },
      policyOperation: 'api.call',
      mutating: false,
    };
  }

  const { key } = request;
  if (key.scopeKind === 'server') {
    return {
      effect: 'evaluate',
      target: { kind: 'server' },
      policyOperation: 'api.call',
      mutating,
    };
  }
  if (key.scopeKind === 'user') {
    if (mutating && key.ownerId !== actorUserId) {
      // No caller, including a deployment administrator, may write another User's preferences.
      return {
        effect: 'deny',
        check: 'config-user-owner-required',
        targetKind: 'user',
      };
    }
    if (key.kind === 'user.preferences' && key.instanceId === 'default') {
      return {
        effect: 'evaluate',
        target:
          key.ownerId === actorUserId ? { kind: 'user' } : { kind: 'user', userId: key.ownerId },
        policyOperation: 'api.call',
        mutating,
      };
    }
    return {
      effect: 'evaluate',
      target: { kind: 'server' },
      policyOperation: 'api.call',
      mutating,
    };
  }
  // Workspace scope: only `workspace.settings/default` routes to `workspace.configure`; every
  // other Workspace kind or non-default instance requires deployment administrator authority.
  if (key.kind === 'workspace.settings' && key.instanceId === 'default') {
    return {
      effect: 'evaluate',
      target: { kind: 'workspace', workspaceId: key.ownerId },
      policyOperation: 'workspace.configure',
      mutating,
    };
  }
  return {
    effect: 'evaluate',
    target: { kind: 'server' },
    policyOperation: 'api.call',
    mutating,
  };
}
