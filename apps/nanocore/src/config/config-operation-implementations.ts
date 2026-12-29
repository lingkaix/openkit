import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { CONFIG_OPERATION_DEFINITIONS, ConfigReadSet } from '@openkit/app-api-schemas';
import {
  type ConfigEntityKey,
  ConfigEntityKeySchema,
  type ConfigScopeKind,
  type WorkspaceDataSourcesConfigV2,
} from '@openkit/config-schema';
import { allocateEntityId, WorkspaceIdSchema } from '@openkit/protocol';
import type { Actor } from '../auth/identity.js';
import {
  authorityActorFromActor,
  withWorkerWorkspaceMembership,
} from '../auth/workspace-membership-worker-read.js';
import { isScopeAdmitted, refuseScope, type ScopeFailureCategory } from '../bootstrap/readiness.js';
import { projectCommittedSupplyMcpSnapshot } from '../catalog/supply-catalog-sql.js';
import type { CoreServices } from '../composition/core-module.js';
import { evaluateConfigScopeAuthority } from '../operation-admission.js';
import {
  type AdmittedOperationContext,
  type FamilyImplementations,
  publicOperationActor,
} from '../operation-contract.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import {
  type AdmittedConfigAuthority,
  type ConfigScopeAuthorityRequest,
  type ResolvedConfigScopeAuthority,
  resolveConfigScopeAuthority,
} from '../policy/config-scope-authority.js';
import { toStoragePolicyActor } from '../policy/policy-storage.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { getCoreStorageClient, type StorageDbTarget } from '../storage/core-write-entry.js';
import { coreDbPath, userDbPath } from '../storage/fs-layout.js';
import {
  SCOPED_TARGET_DB_FAULT_CHECK,
  type ScopedTargetDbFaultScope,
} from '../storage/storage-worker.js';
import {
  coreTarget,
  userTarget,
  workspaceTarget,
  workspaceTargetOperations,
} from '../storage/workspace-target.js';
import {
  type ConfigApplyTextResult,
  type ConfigListHeadsWithGenerationResult,
  type ConfigReadHeadWithGenerationResult,
  type ConfigValidateTextResult,
  configStorageOperations,
} from '../storage-operations/config.js';
import { VaultBackendError } from '../vault/vault-backend.js';
import {
  SINGLE_CONCEALED_VALUE_FIELDS,
  type VaultReferenceRecord,
} from '../vault/vault-native-codecs.js';
import { reserveProviderKeyWrite } from '../vault/vault-references.js';
import { parseServerProviderKeySecretRef } from '../vault/vault-storage.js';
import { assertEarlierReleaseRootRefused, assertS2ConfigWriteAdmitted } from './boot-config.js';
import type { ConfigBundleApplyResult } from './config-bundle.js';
import { providerKindDescriptor } from './config-kind-descriptors.js';
import { type ConfigStoredRevision, parseStrictConfigJsonc } from './config-spine-contract.js';
import type { RawRevisionRow } from './config-spine-sql.js';
import type { RuntimeConfigManager, RuntimeConfigSnapshot } from './runtime-config.js';
import { findWorkspaceConfig } from './workspace-config-lookup.js';

function toRevisionSummary(record: ConfigStoredRevision<unknown>) {
  return {
    key: record.key,
    revisionId: record.revisionId,
    predecessorId: record.predecessorId,
    documentDigest: record.documentDigest,
    documentVersion: record.documentVersion,
    schemaVersion: record.schemaVersion,
    origin: record.origin,
    removed: record.removed,
    publishedAt: record.publishedAt,
    decisionId: record.decisionId,
    auditEventId: record.auditEventId,
    reason: record.reason,
  };
}

function rowToRevisionSummary(row: RawRevisionRow) {
  return {
    key: ConfigEntityKeySchema.parse({
      scopeKind: row.scope_kind,
      ownerId: row.owner_id,
      kind: row.kind,
      instanceId: row.instance_id,
    }),
    revisionId: row.revision_id,
    predecessorId: row.predecessor_id,
    documentDigest: row.document_digest,
    documentVersion: row.document_version,
    schemaVersion: row.schema_version,
    origin: row.origin,
    removed: row.removed === 1,
    publishedAt: row.published_at,
    decisionId: row.decision_id,
    auditEventId: row.audit_event_id,
    reason: row.reason,
  };
}

/**
 * Consumes admission-owned config-scope authority on public requests; when a handler is invoked
 * directly without operation admission, evaluates the exact same single owner rule fail-closed.
 */
async function resolveAdmittedConfigAuthority(
  services: CoreServices,
  actor: Actor,
  context: AdmittedOperationContext,
  request:
    | ConfigScopeAuthorityRequest
    | {
        readonly operation:
          | 'config.export'
          | 'config.bundle-export'
          | 'config.bundle-apply'
          | 'runtime.tls-renew';
      }
): Promise<AdmittedConfigAuthority> {
  if (context.configAuthority) return context.configAuthority;
  const owner = { dataRoot: services.dataRoot };
  const actorInput = authorityActorFromActor(actor);
  let requirement: ResolvedConfigScopeAuthority;
  switch (request.operation) {
    case 'config.export':
    case 'config.bundle-export':
    case 'config.bundle-apply':
    case 'runtime.tls-renew':
      requirement = {
        effect: 'evaluate',
        target: { kind: 'server' },
        policyOperation: 'api.call',
        mutating:
          request.operation === 'config.bundle-apply' || request.operation === 'runtime.tls-renew',
      };
      break;
    default:
      requirement = resolveConfigScopeAuthority(request, actor.userId);
      break;
  }
  const selector =
    requirement.effect === 'evaluate' && requirement.target.kind === 'workspace'
      ? {
          mode: 'workspace' as const,
          workspaceId: requirement.target.workspaceId,
          memberUserIds: [actor.userId],
          actor: actorInput,
        }
      : {
          mode: 'none' as const,
          memberUserIds: [actor.userId],
          actor: actorInput,
          ...(requirement.effect === 'evaluate' &&
          requirement.target.kind === 'user' &&
          'userId' in requirement.target
            ? { extraUserIds: [requirement.target.userId] }
            : {}),
        };
  const decision = await withWorkerWorkspaceMembership(owner, selector, () =>
    evaluateConfigScopeAuthority(owner, actor, requirement)
  );
  if (!decision.allowed) {
    if (decision.targetKind === 'workspace') {
      throw new OperationError(
        WORKSPACE_ACCESS_DENIED.code,
        WORKSPACE_ACCESS_DENIED.message,
        WORKSPACE_ACCESS_DENIED.status
      );
    }
    throw new OperationError('forbidden', 'Operation is not permitted.', 403);
  }
  return decision.authority;
}

async function resolveScopeTarget(
  dataRoot: string,
  scopeKind: ConfigScopeKind,
  ownerId: string,
  access: 'read' | 'write',
  signal?: AbortSignal
): Promise<StorageDbTarget<'core' | 'workspace' | 'user'>> {
  if (scopeKind === 'server') return coreTarget(dataRoot);
  if (scopeKind === 'user') return userTarget(dataRoot, ownerId);
  return await workspaceTarget(dataRoot, ownerId, { access, signal });
}

/**
 * Reads the authoritative `readRevisionGenerationContextInTx` generation digest off-Main for one
 * configuration scope (`server` -> Core installation, `workspace` -> Core + active Workspace
 * generation, `user` -> Core installation).
 */
export async function readConfigScopeTargetGenerationOffMain(
  dataRoot: string,
  scopeKind: ConfigScopeKind,
  ownerId: string,
  signal?: AbortSignal
): Promise<string> {
  const client = getCoreStorageClient(dataRoot);
  if (scopeKind === 'server') {
    const result = await client.read(
      coreTarget(dataRoot),
      configStorageOperations.ops.readGenerationCore,
      { scopeKind: 'server', ownerId },
      { signal }
    );
    return result.targetGeneration;
  }
  if (scopeKind === 'user') {
    const result = await client.read(
      userTarget(dataRoot, ownerId),
      configStorageOperations.ops.readGenerationUser,
      { scopeKind: 'user', ownerId },
      { signal }
    );
    return result.targetGeneration;
  }
  const wsTarget = await workspaceTarget(dataRoot, ownerId, { access: 'read', signal });
  const result = await client.read(
    wsTarget,
    configStorageOperations.ops.readGenerationWorkspace,
    { scopeKind: 'workspace', ownerId },
    { signal }
  );
  return result.targetGeneration;
}

/**
 * Reconciles `runtimeConfig` ONLY against the CURRENT committed SQLite head for `key` (never
 * reinstalling a historical revision returned by a replayed command over a newer head).
 */
async function reconcileCurrentConfigHeadIntoRuntime(
  dataRoot: string,
  runtimeConfig: RuntimeConfigManager,
  target: StorageDbTarget<'core' | 'workspace' | 'user'>,
  key: ConfigEntityKey,
  signal?: AbortSignal
): Promise<{
  readonly currentRevisionId: string | null;
  readonly readSet?: ConfigReadSet | undefined;
} | null> {
  const client = getCoreStorageClient(dataRoot);
  const currentHead =
    key.scopeKind === 'server'
      ? await client.read(
          target as StorageDbTarget<'core'>,
          configStorageOperations.ops.readHeadOrRevisionWithGenerationCore,
          { key },
          { signal }
        )
      : key.scopeKind === 'user'
        ? await client.read(
            target as StorageDbTarget<'user'>,
            configStorageOperations.ops.readHeadOrRevisionWithGenerationUser,
            { key },
            { signal }
          )
        : await client.read(
            target as StorageDbTarget<'workspace'>,
            configStorageOperations.ops.readHeadOrRevisionWithGenerationWorkspace,
            { key },
            { signal }
          );
  if (!currentHead.selected) return null;

  let workspaceName: string | undefined;
  if (key.kind === 'workspace.settings' && !currentHead.selected.removed) {
    const identity = await client.read(
      target as StorageDbTarget<'workspace'>,
      configStorageOperations.ops.readWorkspaceIdentity,
      { workspaceId: key.ownerId },
      { signal }
    );
    if (!identity) {
      throw new OperationError(
        'recovery_required',
        `Workspace ${key.ownerId} is missing its authoritative control_workspaces record.`,
        409
      );
    }
    workspaceName = identity.name;
  }

  runtimeConfig.publishCommittedConfigRevision(
    key,
    currentHead.selected.document,
    currentHead.selected.removed,
    {
      revisionId: currentHead.selected.revisionId,
      documentDigest: currentHead.selected.documentDigest,
      ...(workspaceName !== undefined ? { workspaceName } : {}),
    }
  );
  return {
    currentRevisionId: currentHead.currentRevisionId,
    ...(currentHead.readSet ? { readSet: currentHead.readSet } : {}),
  };
}

/**
 * Composes all 9 real S2 configuration and listener TLS renewal operations onto NanoCore's
 * off-Main Storage Worker and live `RuntimeConfigManager` projection (S2-completion.md).
 */
export function createConfigOperationImplementations(
  services: CoreServices
): FamilyImplementations<typeof CONFIG_OPERATION_DEFINITIONS> {
  const { dataRoot, runtimeConfig } = services;

  return {
    'config.read': async (input, context) => {
      const actor = publicOperationActor(context);
      await resolveAdmittedConfigAuthority(services, actor, context, {
        operation: 'config.read',
        key: input.key,
      });
      const client = getCoreStorageClient(dataRoot);
      const readPayload = {
        key: input.key,
        ...(input.revisionId ? { revisionId: input.revisionId } : {}),
      };
      let result: ConfigReadHeadWithGenerationResult;
      if (input.key.scopeKind === 'server') {
        result = await client.read(
          coreTarget(dataRoot),
          configStorageOperations.ops.readHeadOrRevisionWithGenerationCore,
          readPayload,
          { signal: context.signal }
        );
      } else if (input.key.scopeKind === 'user') {
        result = await client.read(
          userTarget(dataRoot, input.key.ownerId),
          configStorageOperations.ops.readHeadOrRevisionWithGenerationUser,
          readPayload,
          { signal: context.signal }
        );
      } else {
        const wsTarget = await workspaceTarget(dataRoot, input.key.ownerId, {
          access: 'read',
          signal: context.signal,
        });
        result = await client.read(
          wsTarget,
          configStorageOperations.ops.readHeadOrRevisionWithGenerationWorkspace,
          readPayload,
          { signal: context.signal }
        );
      }
      return {
        key: input.key,
        targetGeneration: result.targetGeneration,
        currentRevisionId: result.currentRevisionId,
        selectedRevision: result.selected ? toRevisionSummary(result.selected) : null,
        document:
          result.selected && !result.selected.removed && result.selected.document
            ? (result.selected.document as Record<string, unknown>)
            : null,
        ...(result.providerKeyBinding ? { providerKeyBinding: result.providerKeyBinding } : {}),
        ...(result.readSet ? { readSet: result.readSet } : {}),
      };
    },

    'config.list': async (input, context) => {
      const actor = publicOperationActor(context);
      const authority = await resolveAdmittedConfigAuthority(services, actor, context, {
        operation: 'config.list',
        scopeKind: input.scopeKind,
        ownerId: input.ownerId,
        ...(input.kind ? { kind: input.kind } : {}),
      });
      const client = getCoreStorageClient(dataRoot);
      const listPayload = {
        scopeKind: input.scopeKind,
        ownerId: input.ownerId,
        ...(input.kind ? { kind: input.kind } : {}),
        includeRemoved: input.includeRemoved,
      };
      let result: ConfigListHeadsWithGenerationResult;
      if (input.scopeKind === 'server') {
        result = await client.read(
          coreTarget(dataRoot),
          configStorageOperations.ops.listHeadsWithGenerationCore,
          listPayload,
          { signal: context.signal }
        );
      } else if (input.scopeKind === 'user') {
        result = await client.read(
          userTarget(dataRoot, input.ownerId),
          configStorageOperations.ops.listHeadsWithGenerationUser,
          listPayload,
          { signal: context.signal }
        );
      } else {
        const wsTarget = await workspaceTarget(dataRoot, input.ownerId, {
          access: 'read',
          signal: context.signal,
        });
        result = await client.read(
          wsTarget,
          configStorageOperations.ops.listHeadsWithGenerationWorkspace,
          listPayload,
          { signal: context.signal }
        );
      }
      const filter =
        context.caller.kind === 'user' && context.caller.isDeploymentAdministrator
          ? undefined
          : authority.nonAdminListFilter;
      const items = result.items
        .map(rowToRevisionSummary)
        .filter(
          (item) =>
            !filter || (item.key.kind === filter.kind && item.key.instanceId === filter.instanceId)
        );
      return {
        targetGeneration: result.targetGeneration,
        items,
      };
    },

    'config.list-revisions': async (input, context) => {
      const actor = publicOperationActor(context);
      await resolveAdmittedConfigAuthority(services, actor, context, {
        operation: 'config.list-revisions',
        key: input.key,
      });
      const target = await resolveScopeTarget(
        dataRoot,
        input.key.scopeKind,
        input.key.ownerId,
        'read',
        context.signal
      );
      const page = await getCoreStorageClient(dataRoot).read(
        target,
        configStorageOperations.ops.listRevisions,
        {
          key: input.key,
          ...(input.afterPublishedAt ? { afterPublishedAt: input.afterPublishedAt } : {}),
          ...(input.afterRevisionId ? { afterRevisionId: input.afterRevisionId } : {}),
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
        },
        { signal: context.signal }
      );
      return {
        key: input.key,
        currentRevisionId: page.currentRevisionId,
        revisions: page.items.map(toRevisionSummary),
        more: page.more,
      };
    },

    'config.export': async (input, context) => {
      const actor = publicOperationActor(context);
      await resolveAdmittedConfigAuthority(services, actor, context, {
        operation: 'config.export',
      });
      const target = await resolveScopeTarget(
        dataRoot,
        input.key.scopeKind,
        input.key.ownerId,
        'read',
        context.signal
      );
      const exported = await getCoreStorageClient(dataRoot).read(
        target,
        configStorageOperations.ops.exportText,
        {
          key: input.key,
          ...(input.revisionId ? { revisionId: input.revisionId } : {}),
        },
        { signal: context.signal }
      );
      return {
        key: input.key,
        currentRevisionId: exported.currentRevisionId,
        revisionId: exported.revisionId,
        documentDigest: exported.documentDigest,
        documentVersion: exported.documentVersion,
        text: exported.text,
      };
    },

    'config.validate': async (input, context) => {
      const actor = publicOperationActor(context);
      const { allowChannelRefusalRemoval } = await resolveAdmittedConfigAuthority(
        services,
        actor,
        context,
        { operation: 'config.validate', key: input.key }
      );
      const client = getCoreStorageClient(dataRoot);
      const validatePayload = {
        key: input.key,
        expectedRevisionId: input.expectedRevisionId,
        text: input.text,
        remove: input.remove,
        allowChannelRefusalRemoval,
      };
      let validated: ConfigValidateTextResult;
      if (input.key.scopeKind === 'server') {
        validated = await client.read(
          coreTarget(dataRoot),
          configStorageOperations.ops.validateTextCore,
          validatePayload,
          { signal: context.signal }
        );
      } else if (input.key.scopeKind === 'user') {
        validated = await client.read(
          userTarget(dataRoot, input.key.ownerId),
          configStorageOperations.ops.validateTextUser,
          validatePayload,
          { signal: context.signal }
        );
      } else {
        const wsTarget = await workspaceTarget(dataRoot, input.key.ownerId, {
          access: 'read',
          signal: context.signal,
        });
        validated = await client.read(
          wsTarget,
          configStorageOperations.ops.validateTextWorkspace,
          validatePayload,
          { signal: context.signal }
        );
      }
      return {
        valid: validated.valid,
        key: validated.key,
        targetGeneration: validated.targetGeneration,
        documentDigest: validated.documentDigest,
        warnings: [...validated.warnings],
        horizons: [...validated.horizons],
        unavailableDependents: [...validated.unavailableDependents],
        widening: validated.widening,
        nonLockoutOk: validated.nonLockoutOk,
        errors: [...validated.errors],
        ...(validated.currentReadSet ? { currentReadSet: validated.currentReadSet } : {}),
        ...(validated.readSet ? { readSet: validated.readSet } : {}),
      };
    },

    'config.apply': async (input, context) => {
      const actor = publicOperationActor(context);
      assertS2ConfigWriteAdmitted(dataRoot, runtimeConfig.hasActiveS2Config());
      const client = getCoreStorageClient(dataRoot);
      const initialProviderApiKey = input.initialProviderApiKey;
      const baseApplyPayload = {
        actor: toStoragePolicyActor(actor),
        actorRef: context.actorRef,
        caller: context.caller,
        serverMode: services.mode === 'server',
        requestId: input.requestId,
        key: input.key,
        expectedRevisionId: input.expectedRevisionId,
        text: input.text,
        remove: input.remove,
        reason: input.reason,
        targetGeneration: input.targetGeneration,
        rollbackSourceRevisionId: input.rollbackSourceRevisionId ?? null,
        approvedCandidateId: input.approvedCandidateId ?? null,
        ...(input.expectedProviderKey !== undefined
          ? { expectedProviderKey: input.expectedProviderKey }
          : {}),
        ...(input.expectedReadSet !== undefined ? { expectedReadSet: input.expectedReadSet } : {}),
        ...(initialProviderApiKey !== undefined ? { initialProviderKeyRequested: true } : {}),
      };

      let initialProviderKeyTarget: {
        readonly secretRef: string;
        readonly referenceId: string;
      } | null = null;
      if (
        initialProviderApiKey !== undefined &&
        input.key.scopeKind === 'server' &&
        input.key.ownerId === 'server' &&
        input.key.kind === 'provider' &&
        !input.remove &&
        input.expectedRevisionId === null &&
        input.rollbackSourceRevisionId === undefined &&
        input.approvedCandidateId === undefined &&
        input.expectedProviderKey === undefined &&
        typeof input.text === 'string'
      ) {
        try {
          const raw = parseStrictConfigJsonc(
            input.text,
            undefined,
            `${input.key.kind}/${input.key.instanceId}`
          );
          const parsed = providerKindDescriptor.parseDocument(raw, input.key);
          if (parsed.document.credentialSource.kind === 'vault-key') {
            const secretRef = parsed.document.credentialSource.secretRef;
            const referenceId = parseServerProviderKeySecretRef(secretRef);
            initialProviderKeyTarget = { secretRef, referenceId };
          }
        } catch {
          // Defer invalid JSONC/schema/secretRef handling to applyTextCore after authorization.
          initialProviderKeyTarget = null;
        }
      }

      const verifyReplayedInitialProviderKey = async (
        referenceId: string,
        apiKey: string
      ): Promise<void> => {
        let same: boolean | undefined;
        try {
          same = await services.vault.backend().matchesCreation?.({
            metadata: { ownerScope: 'server' },
            referenceId,
            declarations: SINGLE_CONCEALED_VALUE_FIELDS,
            fields: [{ id: 'value', value: apiKey }],
          });
        } catch {
          // Vault locked, key rotated past v1, or key withdrawn: original creation cannot be proved.
        }
        if (same === false) {
          throw new OperationError(
            'idempotency_key_conflict',
            'This request ID was already used with a different provider API key.',
            409
          );
        }
        if (same === undefined) {
          throw new OperationError(
            'recovery_required',
            'The original provider API-key creation cannot be verified.',
            409
          );
        }
      };

      let target: StorageDbTarget<'core' | 'workspace' | 'user'>;
      let writeResult: { readonly replayed: boolean; readonly value: ConfigApplyTextResult };

      if (initialProviderApiKey !== undefined && initialProviderKeyTarget !== null) {
        target = coreTarget(dataRoot);
        const prior = await client.findReplay(
          target,
          configStorageOperations.ops.applyTextCore,
          baseApplyPayload,
          { signal: context.signal }
        );
        if (prior !== null) {
          await verifyReplayedInitialProviderKey(
            initialProviderKeyTarget.referenceId,
            initialProviderApiKey
          );
          writeResult = { replayed: true, value: prior.value };
        } else {
          const releaseProviderKey = reserveProviderKeyWrite(
            dataRoot,
            initialProviderKeyTarget.secretRef
          );
          if (!releaseProviderKey) {
            throw new OperationError(
              'conflict',
              'The provider key is being updated or removed. Reload the provider before creating it.',
              409
            );
          }
          try {
            const backend = services.vault.backend();
            if (backend.health().state !== 'available') {
              throw new OperationError(
                'vault_backend_not_available',
                'Vault backend is not available.',
                423
              );
            }
            let committedResult:
              | { readonly replayed: boolean; readonly value: ConfigApplyTextResult }
              | undefined;
            try {
              await backend.store(
                {
                  referenceId: initialProviderKeyTarget.referenceId,
                  metadata: { ownerScope: 'server' },
                  material: initialProviderApiKey,
                },
                async (_version, sealed): Promise<VaultReferenceRecord> => {
                  const res = await client.write(
                    target,
                    configStorageOperations.ops.applyTextCore,
                    {
                      ...baseApplyPayload,
                      initialProviderKey: {
                        secretRef: initialProviderKeyTarget.secretRef,
                        sealed,
                      },
                    },
                    { signal: context.signal }
                  );
                  committedResult = res;
                  if (res.value.provisionedProviderKeyReference) {
                    return res.value.provisionedProviderKeyReference;
                  }
                  return {
                    referenceId: initialProviderKeyTarget.referenceId,
                    ownerScope: 'server',
                    workspaceId: null,
                    userId: null,
                    displayName: 'Provider API key',
                    secretKind: 'provider-api-key',
                    status: 'active',
                    currentVersion: 1,
                    createdAt: res.value.revision.publishedAt,
                    updatedAt: res.value.revision.publishedAt,
                  };
                }
              );
            } catch (error) {
              if (error instanceof VaultBackendError) {
                if (error.code === 'vault-locked') {
                  throw new OperationError(
                    'vault_backend_not_available',
                    'Vault backend is not available.',
                    423,
                    { cause: error }
                  );
                }
                if (
                  error.code === 'backend-unavailable' &&
                  error.reason === 'Vault reference already exists.'
                ) {
                  // Route through authoritative Core tx validation/replay without sealed material
                  // so stale generation, existing head, existing/revoked Vault ref, damaged Vault
                  // state, or concurrent replay produce their exact owner outcomes.
                  committedResult = await client.write(
                    target,
                    configStorageOperations.ops.applyTextCore,
                    baseApplyPayload,
                    { signal: context.signal }
                  );
                } else {
                  throw new OperationError(
                    'vault_backend_not_available',
                    'Vault backend is not available.',
                    503,
                    { cause: error }
                  );
                }
              } else {
                throw error;
              }
            }
            if (!committedResult) {
              throw new OperationError(
                'recovery_required',
                'Provider API-key creation did not return a committed result.',
                409
              );
            }
            if (committedResult.replayed) {
              await verifyReplayedInitialProviderKey(
                initialProviderKeyTarget.referenceId,
                initialProviderApiKey
              );
            }
            writeResult = committedResult;
          } finally {
            releaseProviderKey();
          }
        }
      } else {
        const releaseProviderKey =
          input.key.scopeKind === 'server' &&
          input.key.kind === 'provider' &&
          input.remove &&
          input.expectedProviderKey
            ? reserveProviderKeyWrite(dataRoot, input.expectedProviderKey.secretRef)
            : undefined;
        if (releaseProviderKey === null) {
          throw new OperationError(
            'conflict',
            'The provider key is being updated or removed. Reload the provider before removing it.',
            409
          );
        }
        try {
          if (input.key.scopeKind === 'server') {
            target = coreTarget(dataRoot);
            writeResult = await client.write(
              target,
              configStorageOperations.ops.applyTextCore,
              baseApplyPayload,
              { signal: context.signal }
            );
          } else if (input.key.scopeKind === 'user') {
            target = userTarget(dataRoot, input.key.ownerId);
            writeResult = await client.write(
              target,
              configStorageOperations.ops.applyTextUser,
              baseApplyPayload,
              { signal: context.signal }
            );
          } else {
            target = await workspaceTarget(dataRoot, input.key.ownerId, {
              access: 'write',
              signal: context.signal,
            });
            writeResult = await client.write(
              target,
              configStorageOperations.ops.applyTextWorkspace,
              baseApplyPayload,
              { signal: context.signal }
            );
          }
        } catch (error) {
          if (error instanceof OperationError && error.code === 'conflict') {
            if (error.storageCheck === 'config-read-set-required') {
              throw new OperationError(
                'config_read_set_required',
                'Editing an existing Gateway configuration requires the reviewed readSet from config.read. Read the current configuration and approve the change again.',
                409,
                { cause: error }
              );
            }
            if (input.expectedReadSet !== undefined) {
              if (error.storageCheck === 'config-expected-revision-stale') {
                throw new OperationError(
                  'config_revision_conflict',
                  'The configuration revision changed. Read the current configuration and approve the change again.',
                  409,
                  { cause: error }
                );
              }
              if (
                error.storageCheck === 'config-read-set-stale' ||
                error.storageCheck === 'config-target-generation-stale'
              ) {
                throw new OperationError(
                  'config_read_set_conflict',
                  'The reviewed configuration revision, installation generation, or dependencies changed. Read the current configuration and approve the change again.',
                  409,
                  { cause: error }
                );
              }
              if (error.storageCheck === 'config-dependency-unavailable') {
                throw new OperationError(
                  'config_dependency_unavailable',
                  'A reviewed configuration dependency is no longer available. Read the current configuration and approve the change again.',
                  409,
                  { cause: error }
                );
              }
            }
          }
          throw error;
        } finally {
          releaseProviderKey?.();
        }
      }
      const applied = writeResult.value;
      if (!applied.revision.decisionId) {
        throw new OperationError(
          'recovery_required',
          'Committed configuration revision is missing its linked permission decision.',
          409
        );
      }

      // Reconcile the live runtime snapshot ONLY against the current committed SQLite head so a
      // replayed earlier command can never overwrite a newer committed head (S2 §4.8).
      const reconciled = await reconcileCurrentConfigHeadIntoRuntime(
        dataRoot,
        runtimeConfig,
        target,
        input.key,
        context.signal
      );
      const committedReadSet =
        !writeResult.replayed &&
        !applied.revision.removed &&
        reconciled?.currentRevisionId === applied.revision.revisionId
          ? reconciled.readSet
          : undefined;

      let externalErasure:
        | { readonly status: 'confirmed' | 'failed' | 'unknown'; readonly referenceId: string }
        | undefined;
      if (!writeResult.replayed && applied.withdrawnProviderKeyReferenceId) {
        const referenceId = applied.withdrawnProviderKeyReferenceId;
        let status: 'confirmed' | 'failed' | 'unknown';
        try {
          const erased = await services.vault.backend().erase({
            referenceId,
            owner: { ownerScope: 'server' },
          });
          status = erased ? 'confirmed' : 'failed';
        } catch {
          status = 'unknown';
        }
        externalErasure = { status, referenceId };
      }

      return {
        outcome: 'active',
        key: input.key,
        revisionId: applied.revision.revisionId,
        predecessorId: applied.revision.predecessorId,
        documentDigest: applied.revision.documentDigest,
        removed: applied.revision.removed,
        decisionId: applied.revision.decisionId,
        auditEventId: applied.revision.auditEventId,
        publishedAt: applied.revision.publishedAt,
        horizons: [...applied.horizons],
        warnings: [...applied.warnings],
        replayed: writeResult.replayed,
        ...(committedReadSet ? { readSet: committedReadSet } : {}),
        ...(externalErasure ? { externalErasure } : {}),
      };
    },

    'config.bundle-export': async (input, context) => {
      const actor = publicOperationActor(context);
      await resolveAdmittedConfigAuthority(services, actor, context, {
        operation: 'config.bundle-export',
      });
      const target = await resolveScopeTarget(
        dataRoot,
        input.scopeKind,
        input.ownerId,
        'read',
        context.signal
      );
      const exported = await getCoreStorageClient(dataRoot).read(
        target,
        configStorageOperations.ops.bundleExport,
        {
          scopeKind: input.scopeKind,
          ownerId: input.ownerId,
          ...(input.keys ? { keys: input.keys } : {}),
        },
        { signal: context.signal }
      );
      return {
        manifest: exported.manifest,
        files: { ...exported.files },
        unboundCredentials: [...exported.unboundCredentials],
      };
    },

    'config.bundle-apply': async (input, context) => {
      const actor = publicOperationActor(context);
      assertS2ConfigWriteAdmitted(dataRoot, runtimeConfig.hasActiveS2Config());
      const client = getCoreStorageClient(dataRoot);

      if (input.dryRun) {
        await resolveAdmittedConfigAuthority(services, actor, context, {
          operation: 'config.bundle-apply',
        });
        const target = await resolveScopeTarget(
          dataRoot,
          input.scopeKind,
          input.ownerId,
          'read',
          context.signal
        );
        const preview = await client.read(
          target,
          configStorageOperations.ops.bundleApplyDryRun,
          {
            scopeKind: input.scopeKind,
            ownerId: input.ownerId,
            targetGeneration: input.targetGeneration,
            expectedRevisions: input.expectedRevisions,
            manifest: input.manifest,
            files: input.files,
            bindings: input.bindings,
            proposer: context.actorRef,
            reason: input.reason,
            requestId: input.requestId,
          },
          { signal: context.signal }
        );
        return {
          dryRun: preview.dryRun,
          scopeKind: preview.scopeKind,
          ownerId: preview.ownerId,
          missingBindings: [...preview.missingBindings],
          results: preview.results.map((r) => ({
            key: r.key,
            revisionId: r.revisionId,
            documentDigest: r.documentDigest,
            horizons: [...r.horizons],
            warnings: [...r.warnings],
          })),
        };
      }

      const bundlePayload = {
        actor: toStoragePolicyActor(actor),
        actorRef: context.actorRef,
        caller: context.caller,
        serverMode: services.mode === 'server',
        scopeKind: input.scopeKind,
        ownerId: input.ownerId,
        targetGeneration: input.targetGeneration,
        expectedRevisions: input.expectedRevisions,
        manifest: input.manifest,
        files: input.files,
        bindings: input.bindings,
        reason: input.reason,
        requestId: input.requestId,
      };

      let target: StorageDbTarget<'core' | 'workspace' | 'user'>;
      let applied: ConfigBundleApplyResult;
      if (input.scopeKind === 'server') {
        target = coreTarget(dataRoot);
        applied = (
          await client.write(target, configStorageOperations.ops.bundleApplyCore, bundlePayload, {
            signal: context.signal,
          })
        ).value;
      } else if (input.scopeKind === 'user') {
        target = userTarget(dataRoot, input.ownerId);
        applied = (
          await client.write(target, configStorageOperations.ops.bundleApplyUser, bundlePayload, {
            signal: context.signal,
          })
        ).value;
      } else {
        target = await workspaceTarget(dataRoot, input.ownerId, {
          access: 'write',
          signal: context.signal,
        });
        applied = (
          await client.write(
            target,
            configStorageOperations.ops.bundleApplyWorkspace,
            bundlePayload,
            { signal: context.signal }
          )
        ).value;
      }

      if (applied.missingBindings.length === 0) {
        // Reconcile each affected key ONLY against its current committed SQLite head so a replayed
        // earlier bundle can never overwrite newer heads.
        for (const member of applied.results) {
          await reconcileCurrentConfigHeadIntoRuntime(
            dataRoot,
            runtimeConfig,
            target,
            member.key as ConfigEntityKey,
            context.signal
          );
        }
      }

      return {
        dryRun: applied.dryRun,
        scopeKind: applied.scopeKind,
        ownerId: applied.ownerId,
        missingBindings: [...applied.missingBindings],
        results: applied.results.map((r) => ({
          key: r.key,
          revisionId: r.revisionId,
          documentDigest: r.documentDigest,
          horizons: [...r.horizons],
          warnings: [...r.warnings],
        })),
      };
    },

    'runtime.tls-renew': async (_input, context) => {
      const actor = publicOperationActor(context);
      await resolveAdmittedConfigAuthority(services, actor, context, {
        operation: 'runtime.tls-renew',
      });
      if (!services.renewListenerTls) {
        throw new OperationError(
          'listener_tls_unavailable',
          'No TLS listener is configured on this server.',
          409
        );
      }
      const outcome = await services.renewListenerTls();
      return {
        status: outcome.status,
        certificateNotAfter: outcome.certificateNotAfter,
        auditEventId: allocateEntityId('aud'),
      };
    },
  };
}

/**
 * Classifies ONLY proved, worker-attributed local database failures encountered while opening or
 * reading a single Workspace or User SQLite database during startup hydration
 * (`A-FLT-64`, `A-FLT-65`, `A-FLT-68`).
 *
 * Requires positive `diagnostic.check === SCOPED_TARGET_DB_FAULT_CHECK[expectedScope]` stamped by
 * `storage-worker.ts` at the target database boundary after Core selection/admission succeeded.
 * Returns `null` for unattributed or mismatched-scope errors, catch-all `sql-failed`, cancelled
 * reads, shared/transient worker failures (`busy`, `no-space`, `unavailable`, `commit-unknown`),
 * non-inspection stages, Core/enumeration errors, or unknown errors so those always propagate and
 * stop startup fail-closed (`A-FLT-66`).
 */
function classifyScopedInspectionDatabaseFailure(
  error: unknown,
  expectedScope: ScopedTargetDbFaultScope,
  signal?: AbortSignal
): ScopeFailureCategory | null {
  if (signal?.aborted) return null;
  if (!(error instanceof ControlStoreWorkerError)) return null;
  if (error.commit !== 'not-committed') return null;
  if (error.diagnostic?.check !== SCOPED_TARGET_DB_FAULT_CHECK[expectedScope]) {
    return null;
  }

  const stage = error.diagnostic.stage;
  if (error.code === 'integrity' && (stage === 'open' || stage === 'execute')) {
    return 'corrupt';
  }
  if (stage !== 'open') return null;

  switch (error.code) {
    case 'not-open':
      return 'corrupt';
    case 'owner-unsupported':
    case 'migration_unsupported_user':
    case 'migration_unsupported_workspace':
      return 'unsupported';
    case 'migration_missing':
    case 'migration_failed':
      return 'migration-failed';
    default:
      return null;
  }
}

/**
 * Hydrates one admitted Workspace's committed SQLite standing configuration heads
 * (`workspace.settings`, `workspace.data-sources`, `supply.catalog`, etc.) and authoritative
 * `control_workspaces` name into `RuntimeConfigManager`. Fails closed (`409 recovery_required`)
 * when the Workspace database, identity record, or `workspace.settings/default` head is missing
 * or unreadable; never falls back to disk or invents settings.
 */
export async function hydrateWorkspaceConfigFromS2Storage(
  dataRoot: string,
  runtimeConfig: RuntimeConfigManager,
  workspaceId: string,
  signal?: AbortSignal
): Promise<void> {
  WorkspaceIdSchema.parse(workspaceId);
  assertEarlierReleaseRootRefused(dataRoot);
  if (!existsSync(coreDbPath(dataRoot))) {
    throw new OperationError(
      'recovery_required',
      `Core database is unavailable while hydrating Workspace ${workspaceId} configuration.`,
      409
    );
  }
  const client = getCoreStorageClient(dataRoot);
  const wsTarget = await workspaceTarget(dataRoot, workspaceId, {
    access: 'read',
    signal,
  });
  if (!existsSync(wsTarget.dbPath)) {
    throw new OperationError(
      'recovery_required',
      `Workspace ${workspaceId} database is missing.`,
      409
    );
  }
  const identity = await client.read(
    wsTarget,
    configStorageOperations.ops.readWorkspaceIdentity,
    { workspaceId },
    { signal }
  );
  if (!identity) {
    throw new OperationError(
      'recovery_required',
      `Workspace ${workspaceId} is missing its authoritative control_workspaces record.`,
      409
    );
  }
  const heads = await client.read(
    wsTarget,
    configStorageOperations.ops.listHeads,
    { scopeKind: 'workspace', ownerId: workspaceId, includeRemoved: false },
    { signal }
  );
  let hydratedSettings = false;
  for (const head of heads) {
    const key = rowToRevisionSummary(head).key;
    const read = await client.read(
      wsTarget,
      configStorageOperations.ops.readHeadOrRevision,
      { key },
      { signal }
    );
    if (read.selected && !read.selected.removed && read.selected.document !== null) {
      runtimeConfig.publishCommittedConfigRevision(key, read.selected.document, false, {
        revisionId: read.selected.revisionId,
        documentDigest: read.selected.documentDigest,
        ...(key.kind === 'workspace.settings' ? { workspaceName: identity.name } : {}),
      });
      if (key.kind === 'workspace.settings' && key.instanceId === 'default') {
        hydratedSettings = true;
      }
    }
  }
  if (!hydratedSettings) {
    throw new OperationError(
      'recovery_required',
      `Workspace ${workspaceId} is missing its authoritative workspace.settings/default head.`,
      409
    );
  }
}

/**
 * Installs one admitted Workspace's standing settings into `RuntimeConfigManager`: on an S2 SQLite
 * Data Root (`core.sqlite` present), hydrates from committed SQLite heads via
 * `hydrateWorkspaceConfigFromS2Storage` instead of scanning retired Workspace settings files.
 */
export async function publishWorkspaceConfigurationFromS2Storage(
  dataRoot: string,
  runtimeConfig: RuntimeConfigManager,
  workspaceId: string,
  name: string,
  signal?: AbortSignal
): Promise<void> {
  if (existsSync(coreDbPath(dataRoot))) {
    const existing = findWorkspaceConfig(runtimeConfig.current(), workspaceId);
    if (existing && existing.config.workspace.name === name) return;
    await hydrateWorkspaceConfigFromS2Storage(dataRoot, runtimeConfig, workspaceId, signal);
    return;
  }
  await runtimeConfig.publishWorkspaceConfiguration(workspaceId, name);
}

/**
 * Hydrates all active S2 SQLite standing configuration heads (`core`, active `workspace`s, and
 * `user`s) off-Main through the Storage Worker into `runtimeConfig` during startup recovery so
 * committed S2 configuration values survive restart without configuration files.
 *
 * Isolates proved local database faults on a single Workspace or User through `refuseScope`
 * without mutating its bytes, continues remaining healthy scopes, and rethrows Core, enumeration,
 * cancelled, shared, or unknown failures.
 */
export async function hydrateRuntimeConfigFromS2Storage(
  dataRoot: string,
  runtimeConfig: RuntimeConfigManager,
  signal?: AbortSignal
): Promise<{ readonly hydratedCount: number }> {
  assertEarlierReleaseRootRefused(dataRoot);
  if (!existsSync(coreDbPath(dataRoot))) {
    return { hydratedCount: 0 };
  }

  const client = getCoreStorageClient(dataRoot);
  let hydratedCount = 0;

  const hydrateScope = async (
    target: StorageDbTarget<'core' | 'workspace' | 'user'>,
    scopeKind: ConfigScopeKind,
    ownerId: string,
    workspaceName?: string | undefined
  ): Promise<void> => {
    const heads = await client.read(
      target,
      configStorageOperations.ops.listHeads,
      { scopeKind, ownerId, includeRemoved: false },
      { signal }
    );
    for (const head of heads) {
      const key = rowToRevisionSummary(head).key;
      const read = await client.read(
        target,
        configStorageOperations.ops.readHeadOrRevision,
        { key },
        { signal }
      );
      if (read.selected && !read.selected.removed && read.selected.document !== null) {
        runtimeConfig.publishCommittedConfigRevision(key, read.selected.document, false, {
          revisionId: read.selected.revisionId,
          documentDigest: read.selected.documentDigest,
          ...(key.kind === 'workspace.settings' && workspaceName !== undefined
            ? { workspaceName }
            : {}),
        });
        hydratedCount += 1;
      }
    }
  };

  await hydrateScope(coreTarget(dataRoot), 'server', 'server');

  const activeWorkspaces = await client.read(
    coreTarget(dataRoot),
    workspaceTargetOperations.ops.activeSelections,
    {},
    { signal }
  );
  for (const ws of activeWorkspaces) {
    if (!isScopeAdmitted(dataRoot, 'workspace', ws.workspaceId)) continue;
    const wsTarget = await workspaceTarget(dataRoot, ws.workspaceId, {
      access: 'read',
      signal,
    });
    if (!existsSync(wsTarget.dbPath)) {
      refuseScope(dataRoot, {
        scope: 'workspace',
        id: ws.workspaceId,
        check: 'database',
        reasonCategory: 'missing',
      });
      continue;
    }
    try {
      const identity = await client.read(
        wsTarget,
        configStorageOperations.ops.readWorkspaceIdentity,
        { workspaceId: ws.workspaceId },
        { signal }
      );
      if (!identity) {
        refuseScope(dataRoot, {
          scope: 'workspace',
          id: ws.workspaceId,
          check: 'database',
          reasonCategory: 'missing',
          cause: new OperationError(
            'recovery_required',
            `Workspace ${ws.workspaceId} is missing its authoritative control_workspaces record.`,
            409
          ),
        });
        continue;
      }
      await hydrateScope(wsTarget, 'workspace', ws.workspaceId, identity.name);
    } catch (error) {
      const reasonCategory = classifyScopedInspectionDatabaseFailure(error, 'workspace', signal);
      if (!reasonCategory) throw error;
      refuseScope(dataRoot, {
        scope: 'workspace',
        id: ws.workspaceId,
        check: 'database',
        reasonCategory,
        cause: error,
      });
    }
  }

  const usersDir = join(dataRoot, 'users');
  if (existsSync(usersDir)) {
    for (const userId of readdirSync(usersDir)
      .filter((entry) => entry.startsWith('usr_'))
      .sort()) {
      if (!isScopeAdmitted(dataRoot, 'user', userId)) continue;
      if (!existsSync(userDbPath(dataRoot, userId))) continue;
      try {
        await hydrateScope(userTarget(dataRoot, userId), 'user', userId);
      } catch (error) {
        const reasonCategory = classifyScopedInspectionDatabaseFailure(error, 'user', signal);
        if (!reasonCategory) throw error;
        refuseScope(dataRoot, {
          scope: 'user',
          id: userId,
          check: 'database',
          reasonCategory,
          cause: error,
        });
      }
    }
  }

  return { hydratedCount };
}

/**
 * Refreshes one Workspace's committed `supply.catalog/default` projection off-Main from its active
 * Workspace SQLite generation into `runtimeConfig`, with zero legacy `catalog.json` reads or file
 * fallback (S2 §4.8, d762defc).
 */
export async function refreshWorkspaceSupplyCatalogFromS2Storage(
  dataRoot: string,
  workspaceId: string,
  runtimeConfig: Pick<RuntimeConfigManager, 'publishCommittedConfigRevision'>,
  options?: {
    readonly signal?: AbortSignal | undefined;
  }
): Promise<{
  readonly revisionId: string | null;
  readonly documentDigest: string | null;
}> {
  const client = getCoreStorageClient(dataRoot);
  const wsTarget = await workspaceTarget(dataRoot, workspaceId, {
    access: 'read',
    signal: options?.signal,
  });
  const supplyKey: ConfigEntityKey = {
    scopeKind: 'workspace',
    ownerId: workspaceId,
    kind: 'supply.catalog',
    instanceId: 'default',
  };
  const read = await client.read(
    wsTarget,
    configStorageOperations.ops.readHeadOrRevision,
    { key: supplyKey },
    { signal: options?.signal }
  );
  if (!read.selected || read.selected.removed || read.selected.document === null) {
    runtimeConfig.publishCommittedConfigRevision(supplyKey, null, true);
    return { revisionId: null, documentDigest: null };
  }
  runtimeConfig.publishCommittedConfigRevision(supplyKey, read.selected.document, false, {
    revisionId: read.selected.revisionId,
    documentDigest: read.selected.documentDigest,
  });
  return {
    revisionId: read.selected.revisionId,
    documentDigest: read.selected.documentDigest,
  };
}

/**
 * Refreshes one Workspace's live standing-configuration snapshot off-Main from its currently active
 * (post-swap) SQLite generation without reading any legacy file on disk (S2 §§4.6–4.8, A-STO-124).
 */
export async function refreshRestoredWorkspaceConfigFromS2Storage(
  dataRoot: string,
  workspaceId: string,
  runtimeConfig: RuntimeConfigManager,
  options?: {
    readonly assertCurrent?: () => void;
    readonly signal?: AbortSignal;
  }
): Promise<RuntimeConfigSnapshot> {
  const client = getCoreStorageClient(dataRoot);
  const wsTarget = await workspaceTarget(dataRoot, workspaceId, {
    access: 'read',
    signal: options?.signal,
  });

  const identity = await client.read(
    wsTarget,
    configStorageOperations.ops.readWorkspaceIdentity,
    { workspaceId },
    { signal: options?.signal }
  );
  if (!identity || !identity.settingsHead) {
    throw new OperationError(
      'recovery_required',
      `Restored Workspace ${workspaceId} is missing its authoritative SQLite name or workspace.settings/default head.`,
      409
    );
  }

  const dataSourcesKey: ConfigEntityKey = {
    scopeKind: 'workspace',
    ownerId: workspaceId,
    kind: 'workspace.data-sources',
    instanceId: 'default',
  };
  const dataSourcesRead = await client.read(
    wsTarget,
    configStorageOperations.ops.readHeadOrRevision,
    { key: dataSourcesKey },
    { signal: options?.signal }
  );
  const workspaceDataSources =
    dataSourcesRead.selected &&
    !dataSourcesRead.selected.removed &&
    dataSourcesRead.selected.document !== null
      ? {
          revisionId: dataSourcesRead.selected.revisionId,
          documentDigest: dataSourcesRead.selected.documentDigest,
          document: dataSourcesRead.selected.document as WorkspaceDataSourcesConfigV2,
        }
      : null;

  const supplyKey: ConfigEntityKey = {
    scopeKind: 'workspace',
    ownerId: workspaceId,
    kind: 'supply.catalog',
    instanceId: 'default',
  };
  const supplyRead = await client.read(
    wsTarget,
    configStorageOperations.ops.readHeadOrRevision,
    { key: supplyKey },
    { signal: options?.signal }
  );
  const workspaceMcpCatalog =
    supplyRead.selected && !supplyRead.selected.removed && supplyRead.selected.document !== null
      ? (() => {
          const projected = projectCommittedSupplyMcpSnapshot({
            key: supplyKey,
            revisionId: supplyRead.selected.revisionId,
            documentDigest: supplyRead.selected.documentDigest,
            document: supplyRead.selected.document,
          });
          return {
            revisionId: projected.revisionId,
            documentDigest: projected.documentDigest,
            catalog: projected.catalog,
            entryIdentities: projected.entryIdentities,
          };
        })()
      : null;

  return runtimeConfig.reloadRecoveredWorkspaceFromSql(
    workspaceId,
    {
      workspaceName: identity.name,
      workspaceSettings: identity.settingsHead,
      workspaceDataSources,
      workspaceMcpCatalog,
    },
    options?.assertCurrent
  );
}
