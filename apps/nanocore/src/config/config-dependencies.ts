import type { ConfigReadSet } from '@openkit/app-api-schemas';
import {
  type AgentConfigV2,
  type ConfigEntityKey,
  type ConfigKindId,
  formatSubscriptionInstanceId,
  type GatewayConfigV1,
  isGatewayLogicalRouteMember,
  type ProviderConfigV2,
  type WorkspaceSettingsConfigV2,
} from '@openkit/config-schema';
import type { ConfigReadSetDependency } from '@openkit/config-schema/config-identity';
import { supplyPolicyDependencyInTx } from '../catalog/supply-catalog-sql.js';
import {
  StorageOperationRefusalError,
  type StorageReadTx,
} from '../storage/core-write-operation-table.js';
import { inspectServerProviderKeyBindingInTx } from '../vault/vault-storage.js';
import { openChannelRefusalDigest } from '../workspace/channel-refusal.js';
import {
  agentKindDescriptor,
  findGatewayMembersReferencingProvider,
  gatewayKindDescriptor,
  localAiKindDescriptor,
  providerKindDescriptor,
  subscriptionKindDescriptor,
} from './config-kind-descriptors.js';
import type { ConfigKindDescriptor, ConfigSqlHandle } from './config-spine-contract.js';
import { hasConfigTables, listConfigHeadsInTx, readConfigHeadInTx } from './config-spine-sql.js';

export function wrapReadTx(tx: StorageReadTx): ConfigSqlHandle {
  return {
    get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      tx.get<T>(sql, ...params),
    all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      tx.all<T>(sql, ...params),
    run: () => {
      throw new StorageOperationRefusalError('invalid_request', {
        owner: 'Entry',
        check: 'config-readonly-tx',
        stage: 'execute',
      });
    },
  };
}

export interface StagedResultingEntry {
  readonly key: ConfigEntityKey;
  readonly document: unknown | null;
  readonly documentDigest: string | null;
  readonly removed: boolean;
}

interface GatewayConcreteRouteOccurrence {
  readonly family: 'logicalModels' | 'transcription';
  readonly logicalModelId: string | null;
  readonly memberId: string;
  readonly providerProfileId: string;
  readonly providerModel: string;
  /** Collision-free canonical occurrence identity across arbitrary nonempty Gateway IDs. */
  readonly occurrenceKey: string;
}

function extractGatewayConcreteRoutes(
  gateway: GatewayConfigV1 | null
): readonly GatewayConcreteRouteOccurrence[] {
  if (!gateway) return [];
  const routes: GatewayConcreteRouteOccurrence[] = [];
  for (const model of gateway.logicalModels) {
    if (!Array.isArray(model.routes)) continue;
    for (const member of model.routes) {
      if (!isGatewayLogicalRouteMember(member)) {
        routes.push({
          family: 'logicalModels',
          logicalModelId: model.id,
          memberId: member.id,
          providerProfileId: member.providerProfileId,
          providerModel: member.providerModel,
          occurrenceKey: JSON.stringify([
            'logicalModels',
            model.id,
            member.id,
            member.providerProfileId,
            member.providerModel,
          ]),
        });
      }
    }
  }
  for (const member of gateway.transcription?.routes ?? []) {
    routes.push({
      family: 'transcription',
      logicalModelId: null,
      memberId: member.id,
      providerProfileId: member.providerProfileId,
      providerModel: member.providerModel,
      occurrenceKey: JSON.stringify([
        'transcription',
        null,
        member.id,
        member.providerProfileId,
        member.providerModel,
      ]),
    });
  }
  return routes;
}

function readResultingEntityInTx<K extends ConfigKindId, T>(
  sql: ConfigSqlHandle,
  staged: ReadonlyMap<string, StagedResultingEntry>,
  key: ConfigEntityKey,
  descriptor: ConfigKindDescriptor<K, T>
): {
  readonly revisionId: string | null;
  readonly documentDigest: string;
  readonly document: T | null;
} | null {
  const stagedEntry = staged.get(`${key.kind}/${key.instanceId}`);
  if (stagedEntry) {
    if (!stagedEntry.documentDigest) return null;
    return {
      revisionId: null,
      documentDigest: stagedEntry.documentDigest,
      document: stagedEntry.removed ? null : (stagedEntry.document as T),
    };
  }
  const head = readConfigHeadInTx(sql, descriptor, key);
  if (!head) return null;
  return {
    revisionId: head.revisionId,
    documentDigest: head.documentDigest,
    document: head.document,
  };
}

export function currentConfigReadSet(
  sql: ConfigSqlHandle,
  coreTx: StorageReadTx | undefined,
  key: ConfigEntityKey,
  head: {
    readonly document: unknown;
    readonly revisionId: string;
    readonly removed?: boolean;
  } | null,
  targetGeneration: string
): ConfigReadSet {
  const dependencies =
    key.kind === 'supply.catalog' || (head?.document && !head.removed)
      ? resolveAndValidateDependenciesInTx({
          sql,
          coreTx,
          staged: new Map(),
          key,
          nextDoc: head?.document ?? null,
          previousDoc: head?.document ?? null,
          remove: false,
        }).resolvedDependencies
      : [];
  return {
    expectedRevision: head?.revisionId ?? null,
    targetGeneration,
    dependencies: [...dependencies],
  };
}

/**
 * Authoritatively checks inside the Core SQLite transaction whether any current non-removed
 * Server provider profile already assigns `secretRef` as its `vault-key` reference (even if
 * Vault material has not been stored yet), reading through the Config SQL and descriptor owners.
 */
function isServerProviderSecretRefAssignedToLiveProviderInTx(
  sql: ConfigSqlHandle,
  secretRef: string
): boolean {
  const liveProviderHeads = listConfigHeadsInTx(sql, {
    scopeKind: 'server',
    ownerId: 'server',
    kind: 'provider',
    includeRemoved: false,
  });
  for (const row of liveProviderHeads) {
    const key: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'provider',
      instanceId: row.instance_id,
    };
    const doc = providerKindDescriptor.readBodyInTx(sql, key, row.revision_id);
    if (doc.credentialSource.kind === 'vault-key' && doc.credentialSource.secretRef === secretRef) {
      return true;
    }
  }
  return false;
}

/**
 * Validates and hashes the concrete resolved dependency occurrences of one member against the
 * COMPLETE resulting view (`staged` overlay + SQLite heads + Core Vault references) BEFORE any
 * decision, Audit, or revision write (S2 §4.8:209-211).
 */
export function resolveAndValidateDependenciesInTx(args: {
  readonly sql: ConfigSqlHandle;
  readonly coreTx?: StorageReadTx | undefined;
  readonly staged: ReadonlyMap<string, StagedResultingEntry>;
  readonly key: ConfigEntityKey;
  readonly nextDoc: unknown | null;
  readonly previousDoc: unknown | null;
  readonly remove: boolean;
  readonly initialProviderKeySecretRef?: string | null | undefined;
  readonly previewInitialProvider?: boolean;
}): {
  readonly resolvedDependencies: readonly ConfigReadSetDependency[];
  readonly unavailableDependents: readonly string[];
} {
  const {
    sql,
    coreTx,
    staged,
    key,
    nextDoc,
    previousDoc,
    remove,
    initialProviderKeySecretRef = null,
  } = args;
  const resolved: ConfigReadSetDependency[] = [];
  const unavailableDependents: string[] = [];

  if (key.kind === 'supply.catalog') {
    resolved.push(supplyPolicyDependencyInTx(coreTx));
  } else if (key.kind === 'gateway' && !remove && nextDoc) {
    const prevRouteOccurrences = new Set(
      extractGatewayConcreteRoutes(previousDoc as GatewayConfigV1 | null).map(
        (r) => r.occurrenceKey
      )
    );
    for (const route of extractGatewayConcreteRoutes(nextDoc as GatewayConfigV1)) {
      const provKey: ConfigEntityKey = {
        scopeKind: 'server',
        ownerId: 'server',
        kind: 'provider',
        instanceId: route.providerProfileId,
      };
      const resultingProvider = readResultingEntityInTx(
        sql,
        staged,
        provKey,
        providerKindDescriptor
      );
      if (
        resultingProvider?.document &&
        resultingProvider.document.models.includes(route.providerModel)
      ) {
        resolved.push({
          kind: 'gateway-provider-route',
          target: route.occurrenceKey,
          status: 'resolved',
          revisionId: resultingProvider.revisionId,
          digest: resultingProvider.documentDigest,
        });
        continue;
      }
      // Permit ONLY the exact retained route occurrence (family, logical model, member,
      // providerProfileId, providerModel) that was already broken in the pre-change DB by an
      // earlier Provider removal (S2 §4.8); refuse any newly introduced occurrence even if it
      // targets the same unavailable Provider/model pair.
      const preExistingProvider = readConfigHeadInTx(sql, providerKindDescriptor, provKey);
      const alreadyUnavailableBefore =
        prevRouteOccurrences.has(route.occurrenceKey) &&
        (!preExistingProvider ||
          preExistingProvider.removed ||
          !preExistingProvider.document?.models.includes(route.providerModel));
      if (alreadyUnavailableBefore) {
        resolved.push({
          kind: 'gateway-provider-route',
          target: route.occurrenceKey,
          status: 'retained-unavailable',
          revisionId: resultingProvider?.revisionId ?? null,
          digest: resultingProvider?.documentDigest ?? null,
        });
        continue;
      }
      throw new StorageOperationRefusalError('conflict', {
        owner: 'Entry',
        check: 'config-dependency-unavailable',
        stage: 'validate',
      });
    }
  } else if (key.kind === 'provider') {
    const gatewayKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'gateway',
      instanceId: 'default',
    };
    const resultingGateway = readResultingEntityInTx(
      sql,
      staged,
      gatewayKey,
      gatewayKindDescriptor
    );
    if (remove) {
      const deps = findGatewayMembersReferencingProvider(
        resultingGateway?.document ?? null,
        key.instanceId
      );
      for (const dep of deps) {
        unavailableDependents.push(dep);
        resolved.push({
          kind: 'provider-removed-gateway-dependent',
          target: dep,
          status: 'dependent-unavailable',
          revisionId: resultingGateway?.revisionId ?? null,
          digest: resultingGateway?.documentDigest ?? null,
        });
      }
    } else if (nextDoc) {
      const nextProvider = nextDoc as ProviderConfigV2;
      const prevProvider = previousDoc as ProviderConfigV2 | null;
      const cred = nextProvider.credentialSource;
      if (cred.kind === 'vault-key') {
        if (!coreTx) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Entry',
            check: 'config-core-tx-missing',
            stage: 'validate',
          });
        }
        const binding = inspectServerProviderKeyBindingInTx(coreTx, cred.secretRef);
        if (
          initialProviderKeySecretRef === cred.secretRef ||
          (args.previewInitialProvider && binding.state === 'absent')
        ) {
          if (
            binding.state !== 'absent' ||
            isServerProviderSecretRefAssignedToLiveProviderInTx(sql, cred.secretRef)
          ) {
            throw new StorageOperationRefusalError('conflict', {
              owner: 'Entry',
              check: 'config-initial-provider-key-already-exists',
              stage: 'validate',
            });
          }
          resolved.push({
            kind: 'provider-vault-key',
            target: cred.secretRef,
            status: 'initial-provision',
            detail: 'v1',
          });
        } else if (binding.state === 'active') {
          resolved.push({
            kind: 'provider-vault-key',
            target: cred.secretRef,
            status: 'resolved',
            detail: `v${binding.materialVersion}`,
          });
        } else if (
          prevProvider?.credentialSource.kind === 'vault-key' &&
          prevProvider.credentialSource.secretRef === cred.secretRef
        ) {
          resolved.push({
            kind: 'provider-vault-key',
            target: cred.secretRef,
            status: 'retained-unavailable',
          });
        } else {
          throw new StorageOperationRefusalError('conflict', {
            owner: 'Entry',
            check: 'config-dependency-unavailable',
            stage: 'validate',
          });
        }
      } else if (cred.kind === 'subscription') {
        const subId = formatSubscriptionInstanceId(cred.subscriptionProviderId, cred.accountSlotId);
        const subKey: ConfigEntityKey = {
          scopeKind: 'server',
          ownerId: 'server',
          kind: 'subscription',
          instanceId: subId,
        };
        const subHead = readResultingEntityInTx(sql, staged, subKey, subscriptionKindDescriptor);
        if (subHead?.document) {
          resolved.push({
            kind: 'provider-subscription',
            target: subId,
            status: 'resolved',
            revisionId: subHead.revisionId,
            digest: subHead.documentDigest,
          });
        } else if (
          prevProvider?.credentialSource.kind === 'subscription' &&
          prevProvider.credentialSource.subscriptionProviderId === cred.subscriptionProviderId &&
          prevProvider.credentialSource.accountSlotId === cred.accountSlotId
        ) {
          resolved.push({
            kind: 'provider-subscription',
            target: subId,
            status: 'retained-unavailable',
            revisionId: subHead?.revisionId ?? null,
            digest: subHead?.documentDigest ?? null,
          });
        } else {
          throw new StorageOperationRefusalError('conflict', {
            owner: 'Entry',
            check: 'config-dependency-unavailable',
            stage: 'validate',
          });
        }
      } else if (cred.kind === 'local-backend') {
        const localKey: ConfigEntityKey = {
          scopeKind: 'server',
          ownerId: 'server',
          kind: 'local-ai',
          instanceId: cred.backendId,
        };
        const localHead = readResultingEntityInTx(sql, staged, localKey, localAiKindDescriptor);
        if (localHead?.document) {
          resolved.push({
            kind: 'provider-local-backend',
            target: cred.backendId,
            status: 'resolved',
            revisionId: localHead.revisionId,
            digest: localHead.documentDigest,
          });
        } else if (
          prevProvider?.credentialSource.kind === 'local-backend' &&
          prevProvider.credentialSource.backendId === cred.backendId
        ) {
          resolved.push({
            kind: 'provider-local-backend',
            target: cred.backendId,
            status: 'retained-unavailable',
            revisionId: localHead?.revisionId ?? null,
            digest: localHead?.documentDigest ?? null,
          });
        } else {
          throw new StorageOperationRefusalError('conflict', {
            owner: 'Entry',
            check: 'config-dependency-unavailable',
            stage: 'validate',
          });
        }
      }

      // If a non-removal Provider replacement drops a model still referenced by the resulting
      // Gateway, refuse before writing (S2 §4.8 / configuration-candidate.ts).
      if (resultingGateway?.document) {
        const nextModels = new Set(nextProvider.models);
        const prevModels = new Set(prevProvider?.models ?? []);
        for (const route of extractGatewayConcreteRoutes(resultingGateway.document)) {
          if (route.providerProfileId !== nextProvider.id) continue;
          if (nextModels.has(route.providerModel)) {
            resolved.push({
              kind: 'provider-gateway-route-bound',
              target: route.occurrenceKey,
              status: 'resolved',
              revisionId: resultingGateway.revisionId,
              digest: resultingGateway.documentDigest,
            });
          } else if (prevModels.has(route.providerModel)) {
            throw new StorageOperationRefusalError('conflict', {
              owner: 'Entry',
              check: 'config-dependency-unavailable',
              stage: 'validate',
            });
          }
        }
      }
    }
  } else if (key.kind === 'agent' && !remove && nextDoc) {
    const agent = nextDoc as AgentConfigV2;
    const gatewayKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'gateway',
      instanceId: 'default',
    };
    const resultingGateway = readResultingEntityInTx(
      sql,
      staged,
      gatewayKey,
      gatewayKindDescriptor
    );
    const modelIds = new Set<string>([
      agent.models.preferredLogicalModelId,
      ...(agent.models.allowedLogicalModelIds === 'all' ? [] : agent.models.allowedLogicalModelIds),
    ]);
    const gwModels = new Set(resultingGateway?.document?.logicalModels.map((m) => m.id) ?? []);
    for (const modelId of [...modelIds].sort()) {
      resolved.push({
        kind: 'agent-logical-model',
        target: modelId,
        status: gwModels.has(modelId) ? 'resolved' : 'retained-unavailable',
        revisionId: resultingGateway?.revisionId ?? null,
        digest: resultingGateway?.documentDigest ?? null,
      });
    }
  } else if (key.kind === 'workspace.settings' && !remove && nextDoc && coreTx) {
    const pending = openChannelRefusalDigest(sql, key.ownerId);
    if (pending)
      resolved.push({
        kind: 'workspace-channel-refusal',
        target: key.ownerId,
        status: 'resolved',
        digest: pending,
      });
    const settings = nextDoc as WorkspaceSettingsConfigV2;
    const agentIds = new Set<string>();
    if (settings.defaultAgentId) agentIds.add(settings.defaultAgentId);
    for (const entry of settings.agents) {
      if (typeof entry === 'string') agentIds.add(entry);
    }
    const coreSql = wrapReadTx(coreTx);
    if (hasConfigTables(coreTx)) {
      for (const agentId of [...agentIds].sort()) {
        const agentHead = readConfigHeadInTx(coreSql, agentKindDescriptor, {
          scopeKind: 'server',
          ownerId: 'server',
          kind: 'agent',
          instanceId: agentId,
        });
        resolved.push({
          kind: 'workspace-agent-ref',
          target: agentId,
          status: agentHead && !agentHead.removed ? 'resolved' : 'retained-unavailable',
          revisionId: agentHead?.revisionId ?? null,
          digest: agentHead?.documentDigest ?? null,
        });
      }
    }
  }

  resolved.sort((a, b) =>
    a.kind !== b.kind
      ? a.kind < b.kind
        ? -1
        : 1
      : a.target < b.target
        ? -1
        : a.target > b.target
          ? 1
          : 0
  );
  return {
    resolvedDependencies: resolved,
    unavailableDependents: [...new Set(unavailableDependents)].sort(),
  };
}
