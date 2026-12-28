import type { SERVER_MCP_OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import { allocateEntityId } from '@openkit/protocol';
import { z } from 'zod';
import { prepareAuditEvent, recordServerAuditEvent } from '../audit-events.js';
import { connectorOriginForRegion } from '../catalog/action-http.js';
import {
  type AdmittedOperationContext,
  type FamilyImplementations,
  publicOperationActor,
} from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { requireAdministratorOperation } from '../policy/operation-authorizer.js';
import { StorageOperationRefusalError } from '../storage/core-write-operation-table.js';
import type { StorageCaller } from '../storage/storage-caller.js';
import { assertCoreMayRotateCredentialFamily } from './credential-writer.js';
import {
  normalizeItemDestinations,
  originOfEndpoint,
  VaultGrantLimitError,
  validateGrantFieldAndDestination,
} from './destination.js';
import { endUsesAfter } from './ended-credential-uses.js';
import { isVaultRefusal, recordVaultChange } from './recorded-vault-change.js';
import {
  actionMcpCapability,
  isActiveServerMcpReference,
  isServerMcpGrant,
  isServerMcpReference,
  type ServerConnectorTarget,
  serverConnectorCapability,
} from './server-mcp-authority.js';
import { isUsableSecret } from './usable-secret.js';
import { VaultBackendError } from './vault-backend.js';
import { createPublicVaultItem } from './vault-creation.js';
import { VaultGrantNarrowingError } from './vault-grants.js';
import { prepareCreateVaultFields, prepareRotateVaultFields } from './vault-material.js';
import {
  type VaultReferenceRecord,
  vaultCredentialWriterOf,
  vaultReferenceFieldsOf,
  vaultReferencePeopleMaySee,
  vaultReferenceWorkersMayHold,
} from './vault-native-codecs.js';
import { closeRevokedCredentialBindings } from './vault-operation-implementations.js';
import {
  advanceVaultReferenceOffMain,
  createVaultGrantCommandOffMain,
  findServerRotation,
  findVaultGrantCommandReplayOffMain,
  getVaultGrantOffMain,
  getVaultReferenceOffMain,
  listVaultGrantsOffMain,
  listVaultReferencesOffMain,
  narrowVaultGrantCommandOffMain,
  revokeVaultGrantOffMain,
  revokeVaultReferenceOffMain,
  ServerRotationReplay,
  type ServerRotationRequest,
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
    target: ServerConnectorTarget,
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
    displayName: value.displayName,
    fields: vaultReferenceFieldsOf(value).map((field) => ({ id: field.id, type: field.type })),
    workersMayHold: vaultReferenceWorkersMayHold(value),
    peopleMaySee: vaultReferencePeopleMaySee(value),
    destinations: value.destinations ? [...value.destinations] : null,
    expiresAt: value.expiresAt ?? null,
    endedAt: value.endedAt ?? null,
    endedReason: value.endedReason ?? null,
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
  if (error instanceof VaultGrantLimitError) {
    throw new OperationError(error.code, error.message, error.status, { cause: error });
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

  // The backend checks the base again before sealing, and storage checks it at commit.
  const staleVersion = (error: unknown) =>
    (error instanceof VaultBackendError && error.code === 'version-expired') ||
    (error instanceof OperationError &&
      error.code === 'vault_reference_conflict' &&
      error.storageCheck === 'reviewed-version');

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
      {
        isUnrecorded: (error) =>
          isVaultRefusal(error) || staleVersion(error) || error instanceof ServerRotationReplay,
      }
    );

  const requireReference = async (id: string) => {
    const value = await getVaultReferenceOffMain(dataRoot, { ownerScope: 'server' }, id);
    if (!isServerMcpReference(value)) {
      throw new OperationError('vault_reference_not_found', 'Server MCP reference not found.', 404);
    }
    return value;
  };

  const versionConflict = (currentVersion: number, cause?: unknown) =>
    new OperationError(
      'vault_version_conflict',
      'The Server credential version changed. Review the current version.',
      409,
      { cause, details: { currentVersion, endedConnectorGrantIds: [] } }
    );
  const failVersion = async (
    error: unknown,
    id: string,
    context: { readonly recheckAdmission?: () => Promise<void> }
  ): Promise<never> => {
    if (staleVersion(error)) {
      const current = await requireReference(id);
      await context.recheckAdmission?.();
      throw versionConflict(current.currentVersion, error);
    }
    fail(error);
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

  const projectServerGrant = (value: import('./vault-native-codecs.js').VaultGrantRecord) => ({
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
    field: value.field ?? null,
    destination: value.destination ?? null,
    connectionId: value.connectionId ?? null,
    endedAt: value.endedAt ?? null,
    endedReason: value.endedReason ?? null,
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
        const vault = vaultUnlockState.backend();
        const actor = publicOperationActor(context);
        requireAdministratorOperation(coreOwner, actor, 'api.call', undefined, 'mcp');
        let normalizedDestinations: readonly string[] | null | undefined;
        if (input.destinations !== undefined) {
          try {
            normalizedDestinations = normalizeItemDestinations(input.destinations);
          } catch (error) {
            throw new OperationError(
              'invalid_request',
              error instanceof Error ? error.message : 'Invalid destination list.',
              400,
              { cause: error }
            );
          }
        }
        let expiresAtIso: string | null | undefined;
        if (input.expiresAt !== undefined) {
          if (input.expiresAt === null) {
            expiresAtIso = null;
          } else {
            const expMs = Date.parse(input.expiresAt);
            if (!Number.isFinite(expMs)) {
              throw new OperationError('invalid_request', 'Invalid Vault item expiry.', 400);
            }
            expiresAtIso = new Date(expMs).toISOString();
          }
        }
        let prepared: ReturnType<typeof prepareCreateVaultFields>;
        try {
          prepared = prepareCreateVaultFields({ material: input.material, fields: input.fields });
        } catch (error) {
          throw new OperationError(
            'invalid_request',
            error instanceof Error ? error.message : 'Invalid Vault fields.',
            400,
            { cause: error }
          );
        }
        const created = await createPublicVaultItem({
          dataRoot,
          backend: vault,
          context,
          prepared,
          material: input.material,
          command: {
            requestId: input.requestId,
            actor: context.actorRef,
            caller: callerFromContext(context),
            ownerScope: 'server',
            secretKind: 'mcp-credential',
            displayName: input.displayName ?? 'Shared MCP credential',
            fields: prepared.declarations,
            ...(input.workersMayHold !== undefined ? { workersMayHold: input.workersMayHold } : {}),
            ...(input.peopleMaySee !== undefined ? { peopleMaySee: input.peopleMaySee } : {}),
            ...(normalizedDestinations !== undefined
              ? { destinations: normalizedDestinations }
              : {}),
            ...(expiresAtIso !== undefined ? { expiresAt: expiresAtIso } : {}),
          },
          create: (referenceId, save) => {
            const event = auditEventOf(context, input.requestId, 'secret-create', referenceId);
            return recordFailure(event, 'created', () =>
              save(
                prepareAuditEvent({
                  ...event,
                  outcome: 'succeeded',
                  summary: 'Server MCP credential created.',
                })
              )
            );
          },
        });
        return projectReference(created);
      } catch (error) {
        fail(error);
      }
    },

    'vault.server-mcp-secret-rotate': async (input, context) => {
      try {
        const current = await requireReference(input.referenceId);
        const vault = vaultUnlockState.backend();
        if (!vault.withServerRotation) throw requiresInspection();
        const confirmedAccounts = (input.confirmedAccounts ?? []).map(
          ({ grantId, connectorTarget }) => ({
            grantId,
            targetCapabilityId: serverConnectorCapability({
              ...connectorTarget,
              expectedVersion: input.expectedVersion,
            }),
            destination: originOfEndpoint(connectorTarget.connection.endpoint),
          })
        );
        let destinations: readonly string[] | null | undefined;
        if (input.destinations !== undefined) {
          try {
            destinations = normalizeItemDestinations(input.destinations);
          } catch (error) {
            throw new OperationError('invalid_request', 'Invalid destination list.', 400, {
              cause: error,
            });
          }
        }
        const expiresAt =
          input.expiresAt == null ? input.expiresAt : new Date(input.expiresAt).toISOString();
        const request: ServerRotationRequest = {
          ownerScope: 'server',
          actor: context.actorRef,
          caller: callerFromContext(context),
          requestId: input.requestId,
          referenceId: input.referenceId,
          fields: [...vaultReferenceFieldsOf(current)],
          serverReplacement: { expectedVersion: input.expectedVersion, confirmedAccounts },
          ...(input.workersMayHold !== undefined ? { workersMayHold: input.workersMayHold } : {}),
          ...(input.peopleMaySee !== undefined ? { peopleMaySee: input.peopleMaySee } : {}),
          ...(destinations !== undefined
            ? { destinations: destinations === null ? null : [...destinations] }
            : {}),
          ...(expiresAt !== undefined ? { expiresAt } : {}),
        };
        await context.recheckAdmission?.();
        return await vault.withServerRotation(async (rotate, compare) => {
          const prior = await findServerRotation(dataRoot, request);
          let prepared: ReturnType<typeof prepareRotateVaultFields>;
          try {
            prepared = prepareRotateVaultFields(request.fields, {
              material: input.material,
              fields: input.fields,
            });
          } catch (error) {
            throw new OperationError('invalid_request', 'Invalid Vault replacement fields.', 400, {
              cause: error,
            });
          }
          const replay = async (answer: ServerRotationReplay['answer']) => {
            let same: boolean | undefined;
            try {
              same = await compare(
                {
                  referenceId: input.referenceId,
                  metadata: { ownerScope: 'server' },
                  declarations: prepared.declarations,
                  fields: prepared.values,
                },
                answer.originalVersion
              );
            } catch {
              // A later version, a withdrawal or an unavailable key proves neither equality nor difference.
            }
            await context.recheckAdmission?.();
            if (same === undefined && !answer.receiptExpired) throw requiresInspection();
            if (!same)
              throw new OperationError(
                'idempotency_key_conflict',
                'This request ID was already used.',
                409
              );
            return { ...projectReference(answer), endedConnectorGrantIds: null };
          };
          try {
            if (prior) return await replay(prior.value);
            const { value: active } = await requireCurrentBackendReference(input.referenceId);
            assertCoreMayRotateCredentialFamily(active);
            if (input.expectedVersion !== active.currentVersion) {
              await context.recheckAdmission?.();
              throw versionConflict(active.currentVersion);
            }
            if (expiresAt && Date.parse(expiresAt) <= Date.now())
              throw new OperationError(
                'invalid_request',
                'Vault item expiry must be in the future.',
                400
              );
            for (const { connectorTarget } of input.confirmedAccounts ?? []) {
              const target = { ...connectorTarget, expectedVersion: input.expectedVersion };
              if (
                !dependencies.hasServerConnectorVersion ||
                !(await dependencies.hasServerConnectorVersion(
                  target,
                  request.caller,
                  context.signal
                ))
              )
                throw new OperationError(
                  'invalid_request',
                  'The confirmed connector version is unavailable.',
                  400
                );
            }
            const event = auditEventOf(
              context,
              input.requestId,
              'secret-rotate',
              input.referenceId
            );
            let endedConnectorGrantIds: string[] | null = null;
            const updated = await changeCredential(() =>
              recordFailure(event, 'rotated', () =>
                rotate(
                  { reference: active, fields: prepared.values },
                  async (currentVersion, sealed) => {
                    await context.recheckAdmission?.();
                    const result = await advanceVaultReferenceOffMain(dataRoot, {
                      serverRotation: request,
                      sealed,
                      owner: { ownerScope: 'server' },
                      referenceId: input.referenceId,
                      currentVersion,
                      expectedWriterGeneration: vaultCredentialWriterOf(active).generation,
                      audit: prepareAuditEvent({
                        ...event,
                        outcome: 'succeeded',
                        summary: 'Server MCP credential rotated.',
                      }),
                    });
                    endedConnectorGrantIds = result.endedConnectorGrantIds ?? null;
                    return result;
                  }
                )
              )
            );
            return { ...projectReference(updated), endedConnectorGrantIds };
          } catch (error) {
            if (error instanceof ServerRotationReplay) return await replay(error.answer);
            if (
              staleVersion(error) ||
              (error instanceof OperationError && error.code === 'vault_version_conflict')
            ) {
              const winner = await findServerRotation(dataRoot, request);
              if (winner) return await replay(winner.value);
            }
            throw error;
          } finally {
            for (const entry of prepared.values)
              if (Buffer.isBuffer(entry.value)) entry.value.fill(0);
          }
        });
      } catch (error) {
        return failVersion(error, input.referenceId, context);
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
        // For a general connector the caller's field and endpoint origin are the receipt
        // terms. The current item's limits apply only after a miss and version check.
        const initialRef =
          target?.slot === 'secret'
            ? null
            : await getVaultReferenceOffMain(dataRoot, { ownerScope: 'server' }, input.referenceId);
        const legacyConnector = target && target.slot !== 'secret' ? target : undefined;
        const resolvedConnectorEndpoint = legacyConnector
          ? connectorOriginForRegion(legacyConnector.connection.region)
          : undefined;
        const destination =
          target?.slot === 'secret'
            ? originOfEndpoint(target.connection.endpoint)
            : input.destination;
        const validatedDestinationAndField = initialRef
          ? validateGrantFieldAndDestination({
              reference: initialRef,
              injectionPath: 'gateway-only',
              field: input.field,
              destination,
              actionMcpEndpoint: actionTarget?.endpoint,
              connectorDigestVerified: Boolean(legacyConnector),
              resolvedConnectorEndpoint,
            })
          : {
              field: input.field ?? null,
              destination: actionTarget?.endpoint ?? destination ?? null,
            };
        const commandInput = {
          caller,
          actor: context.actorRef,
          commandName: 'vault.server-mcp-grant-create',
          ...(target?.slot === 'secret' ? { expectedVersion: target.expectedVersion } : {}),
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
          field: validatedDestinationAndField.field,
          destination: validatedDestinationAndField.destination,
        };
        const existingGrant = await findVaultGrantCommandReplayOffMain(dataRoot, commandInput);
        if (existingGrant) {
          const result = await requireGrant(existingGrant.grantId);
          if (target?.slot === 'secret') await context.recheckAdmission?.();
          return result;
        }
        const { vault, value } = await requireCurrentBackendReference(input.referenceId);
        if (target?.slot === 'secret' && target.expectedVersion !== value.currentVersion) {
          await context.recheckAdmission?.();
          throw versionConflict(value.currentVersion);
        }
        if (!(await isUsableSecret(vault, value))) {
          // A replacement can win between the metadata read and the exact-version value check.
          if (target?.slot === 'secret') {
            const current = await requireReference(input.referenceId);
            if (current.currentVersion !== target.expectedVersion) {
              await context.recheckAdmission?.();
              throw versionConflict(current.currentVersion);
            }
          }
          throw requiresInspection();
        }
        const verifiedLimits = validateGrantFieldAndDestination({
          reference: value,
          injectionPath: 'gateway-only',
          field: input.field,
          destination,
          actionMcpEndpoint: actionTarget?.endpoint,
          connectorDigestVerified: Boolean(legacyConnector),
          resolvedConnectorEndpoint,
        });
        commandInput.field = verifiedLimits.field;
        commandInput.destination = verifiedLimits.destination;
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
          if (!(await dependencies.hasServerConnectorVersion(target, caller, context.signal))) {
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
        if (
          input.connectorTarget?.slot === 'secret' &&
          (error instanceof OperationError || error instanceof StorageOperationRefusalError) &&
          error.code === 'idempotency_key_conflict'
        )
          await context.recheckAdmission?.();
        return failVersion(error, input.referenceId, context);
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
