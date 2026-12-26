import type { SERVER_MCP_OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import { allocateEntityId } from '@openkit/protocol';
import { z } from 'zod';
import { prepareAuditEvent, recordServerAuditEvent } from '../audit-events.js';
import { requireAdministratorOperation } from '../auth/operation-authorizer.js';
import {
  type AdmittedOperationContext,
  type FamilyImplementations,
  publicOperationActor,
} from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { StorageOperationRefusalError } from '../storage/core-write-operation-table.js';
import type { StorageCaller } from '../storage/storage-caller.js';
import {
  type VaultReferenceRecord,
  vaultCredentialWriterOf,
} from '../storage/vault-native-codecs.js';
import { assertCoreMayRotateCredentialFamily } from './credential-writer.js';
import { endUsesAfter } from './ended-credential-uses.js';
import { isVaultRefusal, recordVaultChange } from './recorded-vault-change.js';
import {
  actionMcpCapability,
  isActiveServerMcpReference,
  isServerMcpGrant,
  isServerMcpReference,
  serverConnectorCapability,
} from './server-mcp-authority.js';
import { isUsableSecret } from './usable-secret.js';
import { VaultGrantNarrowingError } from './vault-grants.js';
import { closeRevokedCredentialBindings } from './vault-operation-implementations.js';
import {
  advanceVaultReferenceOffMain,
  createVaultGrantCommandOffMain,
  createVaultReferenceOffMain,
  findVaultGrantCommandReplayOffMain,
  getVaultGrantOffMain,
  getVaultReferenceOffMain,
  listVaultGrantsOffMain,
  listVaultReferencesOffMain,
  narrowVaultGrantCommandOffMain,
  revokeVaultGrantOffMain,
  revokeVaultReferenceOffMain,
} from './vault-storage.js';
import type { VaultUnlockState } from './vault-unlock-state.js';

type ServerMcpVaultOperationId =
  | 'vault.server-mcp-reference-list'
  | 'vault.server-mcp-secret-create'
  | 'vault.server-mcp-secret-rotate'
  | 'vault.server-mcp-secret-revoke'
  | 'vault.server-mcp-grant-create'
  | 'vault.server-mcp-grant-list'
  | 'vault.server-mcp-grant-revoke'
  | 'vault.server-mcp-grant-narrow';

export interface ServerMcpVaultOperationDependencies {
  readonly dataRoot: string;
  readonly vaultUnlockState: VaultUnlockState;
  readonly closeServerMcpSessions?: (workspaceId?: string, mcpId?: string) => Promise<void>;
  readonly closeMcpCredentialGrants?: (grantIds: readonly string[]) => Promise<void>;
  readonly hasServerConnectorVersion?: (
    entryId: string,
    versionDigest: string,
    caller: StorageCaller,
    signal?: AbortSignal
  ) => Promise<boolean>;
}

function projectReference(value: VaultReferenceRecord) {
  return {
    referenceId: value.referenceId,
    ownerScope: 'server' as const,
    workspaceId: null,
    secretKind: 'mcp-credential' as const,
    currentVersion: value.currentVersion,
    status: value.status,
  };
}

function callerFromContext(context: AdmittedOperationContext): StorageCaller {
  if (context.caller) return context.caller;
  const actor = publicOperationActor(context);
  return {
    kind: 'user',
    userId: actor.userId,
    isDeploymentAdministrator:
      actor.kind === 'local' || actor.tokenScope === 'server-admin' || Boolean(actor.adminTokenId),
  };
}

function fail(error: unknown): never {
  if (error instanceof OperationError) throw error;
  if (error instanceof StorageOperationRefusalError) {
    throw new OperationError(error.code, error.message, error.status, { cause: error });
  }
  if (error instanceof VaultGrantNarrowingError) {
    throw new OperationError('invalid_request', error.message, error.status, { cause: error });
  }
  if (error instanceof z.ZodError) {
    throw new OperationError(
      'invalid_request',
      'Invalid Server MCP secret or grant constraints.',
      400,
      { cause: error }
    );
  }
  throw new OperationError(
    'recovery_required',
    'Server MCP Vault operation could not complete. Inspect current resources before another request.',
    409,
    { cause: error }
  );
}

/** Off-Main Server MCP secret and grant administration composed directly onto Vault storage. */
export function createServerMcpVaultOperationImplementations(
  dependencies: ServerMcpVaultOperationDependencies
): Pick<FamilyImplementations<typeof SERVER_MCP_OPERATION_DEFINITIONS>, ServerMcpVaultOperationId> {
  const { dataRoot, vaultUnlockState } = dependencies;
  const coreOwner = { dataRoot };

  const backend = () => {
    const value = vaultUnlockState.backend();
    if (value.health().state !== 'available') {
      throw new OperationError(
        'vault_backend_not_available',
        'Vault backend is not available.',
        423
      );
    }
    return value;
  };

  /** Every change that takes a Server MCP credential out of use goes through here. */
  const changeCredential = <T>(
    store: () => Promise<T>,
    {
      erase,
      closeBindings,
    }: {
      readonly erase?: () => Promise<unknown>;
      readonly closeBindings?: () => Promise<void>;
    } = {}
  ): Promise<T> =>
    endUsesAfter(
      store,
      async () => {
        const ended = await Promise.allSettled([
          closeBindings?.(),
          dependencies.closeServerMcpSessions?.(),
        ]);
        const failures = ended.flatMap((step) =>
          step.status === 'rejected' ? [step.reason as unknown] : []
        );
        if (failures.length > 0)
          throw failures.length === 1 ? failures[0] : new AggregateError(failures);
      },
      erase
    );

  /** The one Audit event of a change of material. Its id keeps it the only one. */
  const auditEventOf = (
    context: AdmittedOperationContext,
    requestId: string,
    change: 'secret-create' | 'secret-rotate',
    referenceId: string
  ) => ({
    auditEventId: allocateEntityId('aud'),
    workspaceId: null,
    actor: context.actorRef,
    ...(context.delegatedBy === undefined ? {} : { delegatedBy: context.delegatedBy }),
    ...(context.authentication ? { authentication: context.authentication } : {}),
    requestId,
    action: `vault.server-mcp-${change}`,
    resource: `vault-reference:${referenceId}`,
  });

  /** Records a change that is not made, or whose end is unknown. A change that is made holds its record. */
  const recordFailure = <T>(
    event: ReturnType<typeof auditEventOf>,
    done: 'created' | 'rotated',
    change: () => Promise<T>
  ): Promise<T> =>
    recordVaultChange(
      change,
      async (outcome) => {
        if (outcome === 'succeeded') return;
        await recordServerAuditEvent(dataRoot, {
          ...event,
          outcome,
          errorCode: 'recovery_required',
          summary:
            outcome === 'unknown'
              ? `Nobody knows whether this Server MCP credential was ${done}.`
              : `The Server MCP credential was not ${done}. Nothing changed.`,
        });
      },
      { isUnrecorded: isVaultRefusal }
    );

  const requireReference = async (id: string) => {
    const value = await getVaultReferenceOffMain(dataRoot, { ownerScope: 'server' }, id);
    if (!isServerMcpReference(value)) {
      throw new OperationError('vault_reference_not_found', 'Server MCP reference not found.', 404);
    }
    return value;
  };

  const requiresInspection = () =>
    new OperationError('recovery_required', 'Server MCP credential requires inspection.', 409);

  const requireCurrentBackendReference = async (id: string) => {
    const vault = backend();
    const value = await requireReference(id);
    if (value.status !== 'active') {
      throw new OperationError(
        'vault_reference_not_active',
        'Server MCP reference is not active.',
        409
      );
    }
    if (!isActiveServerMcpReference(vault, value)) throw requiresInspection();
    return { vault, value };
  };

  const projectServerGrant = (
    value: import('../storage/vault-native-codecs.js').VaultGrantRecord
  ) => ({
    issuance: value.issuance,
    grantId: value.grantId,
    vaultReferenceId: value.vaultReferenceId,
    ownerScope: 'server' as const,
    workspaceId: null,
    userId: null,
    subjectSummary: value.subjectSummary,
    targetAgentId: value.targetAgentId,
    targetLaunchId: value.targetLaunchId,
    targetCapabilityId: value.targetCapabilityId,
    allowedInjectionPaths: [...value.allowedInjectionPaths],
    lifetime: 'server' as const,
    policyDecisionId: value.policyDecisionId,
    approvalId: value.approvalId,
    status: value.status,
    createdAt: value.createdAt,
    expiresAt: value.expiresAt,
  });

  const requireGrant = async (id: string) => {
    const value = await getVaultGrantOffMain(dataRoot, { ownerScope: 'server' }, id);
    if (!isServerMcpGrant(value)) {
      throw new OperationError('vault_grant_not_found', 'Server MCP grant not found.', 404);
    }
    await requireReference(value.vaultReferenceId);
    return projectServerGrant(value);
  };

  return {
    'vault.server-mcp-reference-list': async () => {
      try {
        const refs = await listVaultReferencesOffMain(dataRoot, { ownerScope: 'server' });
        return {
          items: refs.filter(isServerMcpReference).map(projectReference),
        };
      } catch (error) {
        fail(error);
      }
    },

    'vault.server-mcp-secret-create': async (input, context) => {
      try {
        const vault = backend();
        const actor = publicOperationActor(context);
        const referenceId = allocateEntityId('vault');
        requireAdministratorOperation(coreOwner, actor, 'api.call', undefined, 'mcp');
        await context.recheckAdmission?.();
        const event = auditEventOf(context, input.requestId, 'secret-create', referenceId);
        const created = await recordFailure(event, 'created', () =>
          vault.store(
            { referenceId, material: input.material, metadata: { ownerScope: 'server' } },
            async (_version, sealed) => {
              const { reference } = await createVaultReferenceOffMain(dataRoot, {
                sealed,
                referenceId,
                ownerScope: 'server',
                secretKind: 'mcp-credential',
                displayName: 'Shared MCP credential',
                audit: prepareAuditEvent({
                  ...event,
                  outcome: 'succeeded',
                  summary: 'Server MCP credential created.',
                }),
              });
              return reference;
            }
          )
        );
        return projectReference(created);
      } catch (error) {
        fail(error);
      }
    },

    'vault.server-mcp-secret-rotate': async (input, context) => {
      try {
        const { vault, value: current } = await requireCurrentBackendReference(input.referenceId);
        assertCoreMayRotateCredentialFamily(current);
        await context.recheckAdmission?.();
        const event = auditEventOf(context, input.requestId, 'secret-rotate', input.referenceId);
        const updated = await changeCredential(() =>
          recordFailure(event, 'rotated', () =>
            vault.rotate(
              { reference: current, material: input.material },
              (currentVersion, sealed) =>
                advanceVaultReferenceOffMain(dataRoot, {
                  sealed,
                  owner: { ownerScope: 'server' },
                  referenceId: input.referenceId,
                  currentVersion,
                  expectedWriterGeneration: vaultCredentialWriterOf(current).generation,
                  audit: prepareAuditEvent({
                    ...event,
                    outcome: 'succeeded',
                    summary: 'Server MCP credential rotated.',
                  }),
                })
            )
          )
        );
        return projectReference(updated);
      } catch (error) {
        fail(error);
      }
    },

    'vault.server-mcp-secret-revoke': async (input, context) => {
      try {
        await requireReference(input.referenceId);
        await context.recheckAdmission?.();
        const audit = prepareAuditEvent({
          workspaceId: null,
          actor: context.actorRef,
          ...(context.delegatedBy === undefined ? {} : { delegatedBy: context.delegatedBy }),
          ...(context.authentication ? { authentication: context.authentication } : {}),
          requestId: input.requestId,
          action: 'vault.server-mcp-secret-revoke',
          outcome: 'succeeded',
          resource: `vault-reference:${input.referenceId}`,
          summary: 'Server MCP credential revoked.',
        });
        // Metadata first fences future use even when backend revocation or session cleanup fails.
        const result = await changeCredential(
          () =>
            revokeVaultReferenceOffMain(dataRoot, {
              owner: { ownerScope: 'server' },
              referenceId: input.referenceId,
              audit,
            }),
          {
            erase: () => vaultUnlockState.backend().erase({ referenceId: input.referenceId }),
            closeBindings: async () => {
              await closeRevokedCredentialBindings(
                {
                  coreDb: coreOwner,
                  ...(dependencies.closeMcpCredentialGrants
                    ? { closeMcpCredentialGrants: dependencies.closeMcpCredentialGrants }
                    : {}),
                },
                { referenceId: input.referenceId, owner: { ownerScope: 'server' } }
              );
            },
          }
        );
        return projectReference(result);
      } catch (error) {
        fail(error);
      }
    },

    'vault.server-mcp-grant-create': async (input, context) => {
      try {
        let expiresAtIso: string | null = null;
        if (input.expiresAt !== undefined) {
          const parsedExpiry = Date.parse(input.expiresAt);
          if (!Number.isFinite(parsedExpiry)) {
            throw new OperationError(
              'invalid_request',
              'Grant expiry must be a valid timestamp.',
              400
            );
          }
          expiresAtIso = new Date(parsedExpiry).toISOString();
        }
        const caller = callerFromContext(context);
        const target = input.connectorTarget;
        const actionTarget = input.actionMcpTarget;
        const commandInput = {
          caller,
          actor: context.actorRef,
          commandName: 'vault.server-mcp-grant-create',
          requestId: input.requestId,
          vaultReferenceId: input.referenceId,
          ownerScope: 'server' as const,
          lifetime: 'server' as const,
          allowedInjectionPaths: ['gateway-only'] as const,
          subjectSummary: target
            ? 'Server connector Gateway-only credential'
            : actionTarget
              ? 'Server MCP person Action Gateway-only credential'
              : 'Shared MCP Gateway-only credential',
          targetAgentId: target || actionTarget ? null : (input.targetAgentId ?? null),
          targetLaunchId: target || actionTarget ? null : (input.targetLaunchId ?? null),
          targetCapabilityId: target
            ? serverConnectorCapability(target)
            : actionTarget
              ? actionMcpCapability({ scope: { kind: 'server' }, ...actionTarget })
              : (input.targetCapabilityId ?? null),
          expiresAt: expiresAtIso,
        };
        const existingGrant = await findVaultGrantCommandReplayOffMain(dataRoot, commandInput);
        if (existingGrant) {
          return await requireGrant(existingGrant.grantId);
        }
        const { vault, value } = await requireCurrentBackendReference(input.referenceId);
        if (!(await isUsableSecret(vault, value))) throw requiresInspection();
        if (expiresAtIso !== null && Date.parse(expiresAtIso) <= Date.now()) {
          throw new OperationError('invalid_request', 'Grant expiry must be in the future.', 400);
        }
        if (target) {
          if (!dependencies.hasServerConnectorVersion) {
            throw new OperationError(
              'storage_unavailable',
              'Server connector catalog is unavailable.',
              503
            );
          }
          if (
            !(await dependencies.hasServerConnectorVersion(
              target.entryId,
              target.versionDigest,
              callerFromContext(context),
              context.signal
            ))
          ) {
            throw new OperationError('not_found', 'Server connector version not found.', 404);
          }
        }
        await context.recheckAdmission?.();
        const grantId = allocateEntityId('grant');
        const audit = prepareAuditEvent({
          workspaceId: null,
          actor: context.actorRef,
          ...(context.delegatedBy === undefined ? {} : { delegatedBy: context.delegatedBy }),
          ...(context.authentication ? { authentication: context.authentication } : {}),
          requestId: input.requestId,
          action: 'vault.server-mcp-grant-create',
          outcome: 'succeeded',
          resource: `vault-reference:${input.referenceId}`,
          vaultGrantId: grantId,
          summary: 'Server MCP grant created.',
        });
        const created = await createVaultGrantCommandOffMain(dataRoot, {
          ...commandInput,
          grantId,
          audit,
        });
        return await requireGrant(created.grantId);
      } catch (error) {
        fail(error);
      }
    },

    'vault.server-mcp-grant-list': async () => {
      try {
        const [grants, refs] = await Promise.all([
          listVaultGrantsOffMain(dataRoot, { ownerScope: 'server' }),
          listVaultReferencesOffMain(dataRoot, { ownerScope: 'server' }),
        ]);
        const serverMcpRefIds = new Set(
          refs.filter(isServerMcpReference).map((item) => item.referenceId)
        );
        return {
          items: grants
            .filter((item) => isServerMcpGrant(item) && serverMcpRefIds.has(item.vaultReferenceId))
            .map(projectServerGrant),
        };
      } catch (error) {
        fail(error);
      }
    },

    'vault.server-mcp-grant-revoke': async (input, context) => {
      try {
        const existing = await requireGrant(input.grantId);
        await context.recheckAdmission?.();
        const audit = prepareAuditEvent({
          workspaceId: null,
          actor: context.actorRef,
          ...(context.delegatedBy === undefined ? {} : { delegatedBy: context.delegatedBy }),
          ...(context.authentication ? { authentication: context.authentication } : {}),
          requestId: input.requestId,
          action: 'vault.server-mcp-grant-revoke',
          outcome: 'succeeded',
          resource: `vault-grant:${existing.grantId}`,
          vaultGrantId: existing.grantId,
          summary: 'Server MCP grant revoked.',
        });
        const result = await changeCredential(() =>
          revokeVaultGrantOffMain(dataRoot, {
            owner: { ownerScope: 'server' },
            grantId: input.grantId,
            audit,
          })
        );
        return await requireGrant(result.grantId);
      } catch (error) {
        fail(error);
      }
    },

    'vault.server-mcp-grant-narrow': async (input, context) => {
      try {
        await requireGrant(input.grantId);
        await context.recheckAdmission?.();
        const caller = callerFromContext(context);
        const replacementGrantId = allocateEntityId('grant');
        const audit = prepareAuditEvent({
          workspaceId: null,
          actor: context.actorRef,
          ...(context.delegatedBy === undefined ? {} : { delegatedBy: context.delegatedBy }),
          ...(context.authentication ? { authentication: context.authentication } : {}),
          requestId: input.requestId,
          action: 'vault.server-mcp-grant-narrow',
          outcome: 'succeeded',
          resource: `vault-grant:${input.grantId}`,
          vaultGrantId: replacementGrantId,
          summary:
            'Server MCP grant narrowed through replacement. Explicit binding update is required.',
        });
        const result = await changeCredential(() =>
          narrowVaultGrantCommandOffMain(dataRoot, {
            replacementGrantId,
            caller,
            actor: context.actorRef,
            commandName: 'vault.server-mcp-grant-narrow',
            requestId: input.requestId,
            owner: { ownerScope: 'server' },
            grantId: input.grantId,
            constraints: input.constraints,
            audit,
          })
        );
        return {
          revokedGrant: await requireGrant(result.revokedGrant.grantId),
          grant: await requireGrant(result.grant.grantId),
        };
      } catch (error) {
        fail(error);
      }
    },
  };
}
