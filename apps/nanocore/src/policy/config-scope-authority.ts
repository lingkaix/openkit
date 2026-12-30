import {
  type ConfigEntityKey,
  ConfigEntityKeySchema,
  type ConfigKindId,
  ConfigKindIdSchema,
  ConfigScopeKindSchema,
} from '@openkit/config-schema';
import { z } from 'zod';
import type { SUPPLY_OPERATION_IDS } from './default-policy.js';

/** Dedicated writes keep their own credential class even when they publish the same catalog. */
export type SupplyPublicationOperation =
  | Exclude<
      (typeof SUPPLY_OPERATION_IDS)[number],
      'administration.mcp-discovery-preview' | 'vault.provider-api-key-set'
    >
  | 'catalog.skill-candidate-submit'
  | 'catalog.skill-candidate-decide'
  | 'catalog.shared-mcp-set-disabled';

type Scope = Pick<ConfigEntityKey, 'scopeKind' | 'ownerId'>;
// The public schema owns the complete selection. Authority only projects the kinds.
const selectedKinds = z.array(z.object({ kind: ConfigKindIdSchema })).optional();
type Item = Pick<ConfigEntityKey, 'kind'>;

/** The key and operation come from admission or the dedicated publisher, not the document body. */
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
  | { readonly operation: SupplyPublicationOperation; readonly catalog: ConfigEntityKey }
  | (Scope & { readonly operation: 'config.list'; readonly kind?: ConfigKindId | undefined })
  | (Scope & {
      readonly operation: 'config.bundle-export';
      readonly keys?: readonly Item[] | undefined;
    })
  | (Scope & { readonly operation: 'config.bundle-apply'; readonly dryRun: boolean });

interface ConfigNonAdminListFilter {
  readonly kind: 'user.preferences' | 'workspace.settings';
  readonly instanceId: 'default';
}

/** Admission passes restrictions to the handler; the handler does not grant access. */
export interface AdmittedConfigAuthority {
  readonly allowChannelRefusalRemoval: boolean;
  readonly omitKind?: 'workspace.data-sources' | undefined;
  readonly nonAdminListFilter?: ConfigNonAdminListFilter | undefined;
}

/** The administrator ceiling never replaces Policy on the exact target. */
export interface ResolvedConfigScopeAuthority {
  readonly effect: 'evaluate';
  readonly requireServerAdmin: boolean;
  readonly target:
    | { readonly kind: 'server' }
    | { readonly kind: 'user' }
    | { readonly kind: 'user'; readonly userId: string }
    | { readonly kind: 'workspace'; readonly workspaceId: string };
  readonly policyOperation:
    | 'api.call'
    | 'workspace.configure'
    | 'workspace.read'
    | 'workspace.write';
  readonly requireWorkspaceRead?: true | undefined;
  readonly withoutConfigure?: 'refuse' | Pick<AdmittedConfigAuthority, 'omitKind'> | undefined;
  readonly mutating: boolean;
  readonly nonAdminListFilter?: ConfigNonAdminListFilter | undefined;
}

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

/** Only generic operations take their target from the submitted configuration request. */
export function parseConfigScopeRequest(
  operationId: string | null,
  input: Readonly<Record<string, unknown>>
): ConfigScopeAuthorityRequest | null {
  switch (operationId) {
    case 'config.list':
    case 'config.bundle-export':
    case 'config.bundle-apply': {
      const scopeKind = ConfigScopeKindSchema.safeParse(input.scopeKind);
      if (!scopeKind.success || typeof input.ownerId !== 'string' || !input.ownerId) return null;
      const scope = { scopeKind: scopeKind.data, ownerId: input.ownerId };
      if (operationId === 'config.bundle-export') {
        const keys = selectedKinds.safeParse(input.keys);
        return keys.success ? { operation: operationId, ...scope, keys: keys.data } : null;
      }
      if (operationId === 'config.bundle-apply') {
        return { operation: operationId, ...scope, dryRun: input.dryRun === true };
      }
      if (input.kind === undefined) return { operation: operationId, ...scope };
      const kind = ConfigKindIdSchema.safeParse(input.kind);
      return kind.success ? { operation: operationId, ...scope, kind: kind.data } : null;
    }
    case 'config.read':
    case 'config.list-revisions':
    case 'config.export':
    case 'config.validate':
    case 'config.apply': {
      const key = ConfigEntityKeySchema.safeParse(input.key);
      return key.success ? { operation: operationId, key: key.data } : null;
    }
    default:
      return null;
  }
}

/** Apply the same entry limits to single edits and each previewed or committed bundle member.
 * On receipt replay the publisher also submits the keys proved by the original publication. */
export function configEntryLimits(operation: string, input: Readonly<Record<string, unknown>>) {
  if (operation !== 'config.apply' && operation !== 'config.bundle-apply') return undefined;
  const manifest = input.manifest;
  const documents =
    manifest && typeof manifest === 'object' && 'documents' in manifest
      ? manifest.documents
      : undefined;
  const members =
    operation === 'config.apply' ? [input.key] : Array.isArray(documents) ? documents : [];
  // Server bundles require Supply authority even if no individual member needs it.
  let supply = operation === 'config.bundle-apply' && input.scopeKind === 'server';
  let identity = false;
  for (const member of members) {
    if (!member || typeof member !== 'object' || !('kind' in member)) continue;
    const { kind } = member;
    supply ||= kind === 'gateway' || kind === 'provider' || kind === 'supply.catalog';
    identity ||= kind === 'subscription';
  }
  return { supply, identity };
}

/** A prior attachment can survive in a revision reason even when the current catalog is empty. */
function sourceRestriction(
  request: ConfigScopeAuthorityRequest
): ResolvedConfigScopeAuthority['withoutConfigure'] {
  const source = 'workspace.data-sources';
  switch (request.operation) {
    case 'config.list':
      return { omitKind: source };
    case 'config.bundle-export':
      return !request.keys || request.keys.some((key) => key.kind === source)
        ? 'refuse'
        : undefined;
    case 'config.read':
    case 'config.list-revisions':
    case 'config.export':
      return request.key.kind === source ? 'refuse' : undefined;
    default:
      return undefined;
  }
}

/** Admission, publication, beforeCommit and replay use the same scope and operation decision. */
export function resolveConfigScopeAuthority(
  request: ConfigScopeAuthorityRequest,
  actorUserId: string
): ResolvedConfigScopeAuthority {
  const { scopeKind, ownerId } =
    'key' in request ? request.key : 'catalog' in request ? request.catalog : request;
  const mutating =
    'catalog' in request ||
    request.operation === 'config.apply' ||
    (request.operation === 'config.bundle-apply' && !request.dryRun);
  if (scopeKind === 'server') {
    return {
      effect: 'evaluate',
      requireServerAdmin: true,
      target: { kind: 'server' },
      policyOperation: 'api.call',
      mutating,
    };
  }

  // Ordinary lists expose exactly the same default key as an ordinary read. Exports and bundles
  // always keep the administrator ceiling, even when they select only this key.
  const kind = scopeKind === 'user' ? 'user.preferences' : 'workspace.settings';
  const ordinary =
    request.operation === 'config.list'
      ? request.kind === undefined || request.kind === kind
      : 'key' in request &&
        request.operation !== 'config.export' &&
        request.key.kind === kind &&
        request.key.instanceId === 'default';
  const nonAdminListFilter: ConfigNonAdminListFilter | undefined =
    request.operation === 'config.list' && ordinary ? { kind, instanceId: 'default' } : undefined;
  if (scopeKind === 'user') {
    const own = ownerId === actorUserId;
    return {
      effect: 'evaluate',
      requireServerAdmin: !ordinary || (mutating && !own),
      target: own ? { kind: 'user' } : { kind: 'user', userId: ownerId },
      policyOperation: 'api.call',
      mutating,
      nonAdminListFilter,
    };
  }
  // A submission records a proposal. Only a later human decision can select it.
  const proposal = request.operation === 'catalog.skill-candidate-submit';
  const localDecision =
    'catalog' in request &&
    request.catalog.kind === 'supply.catalog' &&
    (proposal ||
      request.operation === 'catalog.shared-mcp-set-disabled' ||
      request.operation === 'catalog.skill-candidate-decide');
  return {
    effect: 'evaluate',
    requireServerAdmin: !ordinary && !localDecision,
    target: { kind: 'workspace', workspaceId: ownerId },
    policyOperation: proposal
      ? 'workspace.write'
      : mutating || ordinary
        ? 'workspace.configure'
        : 'workspace.read',
    requireWorkspaceRead: !mutating && ordinary ? true : undefined,
    withoutConfigure: sourceRestriction(request),
    mutating,
    nonAdminListFilter,
  };
}
