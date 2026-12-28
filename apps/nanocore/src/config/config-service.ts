import {
  CONFIG_KIND_METADATA,
  type ConfigEntityKey,
  ConfigEntityKeySchema,
  type ConfigKindId,
  type ConfigScopeKind,
} from '@openkit/config-schema';
import type { ActorRef } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import type { ListenerTlsRenewalOutcome } from '../bootstrap/listeners.js';
import { supplyCatalogKindDescriptor } from '../catalog/supply-catalog-sql.js';
import { OperationError } from '../operation-error-core.js';
import {
  applyConfigBundleInTx,
  type ConfigBundleApplyResult,
  type ExportedConfigBundle,
  exportConfigBundleInTx,
} from './config-bundle.js';
import {
  type AnyConfigKindDescriptor,
  applyTextConfigChangeInTx,
  type ProviderRemovalVaultHooks,
  providerKindDescriptor,
  removeProviderProfileInCoreTx,
  STANDARD_CONFIG_KIND_DESCRIPTORS,
} from './config-kind-descriptors.js';
import {
  type ConfigExtensionWarning,
  type ConfigFieldHorizon,
  type ConfigPolicyAuthorizer,
  type ConfigSqlHandle,
  type ConfigStoredRevision,
  parseStrictConfigJsonc,
} from './config-spine-contract.js';
import {
  listConfigHeadsInTx,
  listConfigRevisionsInTx,
  readConfigHeadInTx,
  readConfigRevisionInTx,
} from './config-spine-sql.js';
import { buildTelemetryConfigCorrelationAttributes } from './config-turn-continuity.js';
import {
  formatScopedCacheKey,
  ScopedConfigLruCache,
  ServerConfigSnapshotCache,
} from './config-view-cache.js';

/** Complete descriptor registry for all 13 non-Policy S2 configuration kinds (including Supply). */
export const ALL_S2_CONFIG_KIND_DESCRIPTORS: ReadonlyMap<ConfigKindId, AnyConfigKindDescriptor> =
  new Map<ConfigKindId, AnyConfigKindDescriptor>([
    ...STANDARD_CONFIG_KIND_DESCRIPTORS,
    ['supply.catalog', supplyCatalogKindDescriptor as unknown as AnyConfigKindDescriptor],
  ]);

/** Transactional database scope port supplied by the owning Storage Worker / host. */
export interface ConfigServiceStoragePort {
  runRead<T>(scopeKind: ConfigScopeKind, ownerId: string, fn: (tx: ConfigSqlHandle) => T): T;
  runWrite<T>(scopeKind: ConfigScopeKind, ownerId: string, fn: (tx: ConfigSqlHandle) => T): T;
  readTargetGeneration(scopeKind: ConfigScopeKind, ownerId: string): string;
}

/** Optional non-lockout guard preventing a publication from locking out deployment administration. */
export type NonLockoutCheck = (input: {
  readonly key: ConfigEntityKey;
  readonly nextDocument: unknown | null;
  readonly remove: boolean;
}) => { readonly allowed: boolean; readonly reason?: string | undefined };

/** Configuration for the unified S2 Config runtime service. */
export interface ConfigServiceOptions {
  readonly storage: ConfigServiceStoragePort;
  readonly authorizer: ConfigPolicyAuthorizer;
  readonly nonLockoutCheck?: NonLockoutCheck | undefined;
  readonly renewListenerTls?: (() => Promise<ListenerTlsRenewalOutcome>) | undefined;
  readonly now?: (() => string) | undefined;
  readonly maxScopedCacheEntries?: number | undefined;
}

/** Unified S2 Config publication, read, bundle, and listener TLS renewal service. */
export class S2ConfigService {
  readonly #storage: ConfigServiceStoragePort;
  readonly #authorizer: ConfigPolicyAuthorizer;
  readonly #nonLockoutCheck: NonLockoutCheck | undefined;
  readonly #renewListenerTls: (() => Promise<ListenerTlsRenewalOutcome>) | undefined;
  readonly #now: () => string;
  readonly #serverCache: ServerConfigSnapshotCache<
    ReadonlyMap<string, ConfigStoredRevision<unknown>>
  >;
  readonly #scopedCache: ScopedConfigLruCache<ConfigStoredRevision<unknown>>;
  #serverCommitSeq = 0;

  public constructor(options: ConfigServiceOptions) {
    this.#storage = options.storage;
    this.#authorizer = options.authorizer;
    this.#nonLockoutCheck = options.nonLockoutCheck;
    this.#renewListenerTls = options.renewListenerTls;
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#serverCache = new ServerConfigSnapshotCache();
    this.#scopedCache = new ScopedConfigLruCache(options.maxScopedCacheEntries ?? 256);
  }

  /** Resolves the registered descriptor for a kind or fails closed. */
  public descriptorFor(kind: ConfigKindId): AnyConfigKindDescriptor {
    const descriptor = ALL_S2_CONFIG_KIND_DESCRIPTORS.get(kind);
    if (!descriptor) {
      throw new OperationError('invalid_request', `Unsupported configuration kind: ${kind}.`, 400);
    }
    return descriptor;
  }

  /** Reads one standing configuration key (`config.read`) using cache-with-generation-verification. */
  public read(keyInput: ConfigEntityKey): ConfigStoredRevision<unknown> | null {
    const key = ConfigEntityKeySchema.parse(keyInput);
    const descriptor = this.descriptorFor(key.kind);
    if (key.scopeKind === 'server') {
      const snap = this.#serverCache.readVerified(() => this.#loadAuthoritativeServerSnapshot());
      return snap.get(`${key.kind}:${key.instanceId}`) ?? null;
    }
    const generation = this.#storage.readTargetGeneration(key.scopeKind, key.ownerId);
    return this.#storage.runRead(key.scopeKind, key.ownerId, (tx) => {
      const head = readConfigHeadInTx(tx, descriptor, key);
      if (!head) return null;
      const cacheKey = formatScopedCacheKey({
        scopeKind: key.scopeKind,
        ownerId: key.ownerId,
        generation,
        kind: key.kind,
        instanceId: key.instanceId,
        revisionId: head.revisionId,
      });
      const cached = this.#scopedCache.get(cacheKey);
      if (cached) return cached;
      this.#scopedCache.set(cacheKey, head);
      return head;
    });
  }

  /** Lists active (and optionally removed) keys in one scope (`config.list`). */
  public list(args: {
    readonly scopeKind: ConfigScopeKind;
    readonly ownerId: string;
    readonly kind?: ConfigKindId | undefined;
    readonly includeRemoved?: boolean | undefined;
  }) {
    return this.#storage.runRead(args.scopeKind, args.ownerId, (tx) =>
      listConfigHeadsInTx(tx, args)
    );
  }

  /** Lists immutable revisions for one key newest-first (`config.list-revisions`). */
  public listRevisions(args: {
    readonly key: ConfigEntityKey;
    readonly limit?: number | undefined;
  }) {
    const key = ConfigEntityKeySchema.parse(args.key);
    const descriptor = this.descriptorFor(key.kind);
    return this.#storage.runRead(key.scopeKind, key.ownerId, (tx) =>
      listConfigRevisionsInTx(tx, descriptor, key, { limit: args.limit })
    );
  }

  /** Exports editable JSONC text for one standing key (`config.export`). */
  public exportText(args: {
    readonly key: ConfigEntityKey;
    readonly revisionId?: string | undefined;
  }): { readonly revisionId: string; readonly documentDigest: string; readonly text: string } {
    const key = ConfigEntityKeySchema.parse(args.key);
    const descriptor = this.descriptorFor(key.kind);
    return this.#storage.runRead(key.scopeKind, key.ownerId, (tx) => {
      const record = args.revisionId
        ? readConfigRevisionInTx(tx, descriptor, key, args.revisionId)
        : readConfigHeadInTx(tx, descriptor, key);
      if (!record || record.removed || !record.document) {
        throw new OperationError(
          'not_found',
          `Standing configuration ${key.kind}/${key.instanceId} has no exportable active revision.`,
          404
        );
      }
      return {
        revisionId: record.revisionId,
        documentDigest: record.documentDigest,
        text: descriptor.formatExportText(record.document),
      };
    });
  }

  /**
   * Validates a proposed JSONC text edit or removal without mutating storage (`config.validate`),
   * returning exact activation horizons and located descriptive warnings.
   */
  public validateText(args: {
    readonly key: ConfigEntityKey;
    readonly text?: string | null | undefined;
    readonly remove?: boolean | undefined;
    readonly actor: ActorRef;
  }): {
    readonly valid: true;
    readonly horizons: readonly ConfigFieldHorizon[];
    readonly warnings: readonly ConfigExtensionWarning[];
    readonly currentRevisionId: string | null;
  } {
    const key = ConfigEntityKeySchema.parse(args.key);
    const descriptor = this.descriptorFor(key.kind);
    const meta = CONFIG_KIND_METADATA[key.kind];
    return this.#storage.runRead(key.scopeKind, key.ownerId, (tx) => {
      const current = readConfigHeadInTx(tx, descriptor, key);
      if (args.remove) {
        if (!meta.removable) {
          throw new OperationError(
            'non_removable_config_kind',
            `Mandatory singleton kind "${key.kind}" cannot be removed.`,
            409
          );
        }
        const lockout = this.#nonLockoutCheck?.({ key, nextDocument: null, remove: true });
        if (lockout && !lockout.allowed) {
          throw new OperationError(
            'admin_lockout_refused',
            lockout.reason ?? 'Configuration removal would lock out deployment administration.',
            409
          );
        }
        const diff = descriptor.diff({
          key,
          base: current?.document ?? null,
          next: null,
          remove: true,
        });
        const auth = this.#authorizer({
          actor: args.actor,
          key,
          action: 'remove',
          widening: diff.widening,
        });
        if (!auth.allowed) {
          throw new OperationError(
            'forbidden',
            auth.reason ?? 'Configuration removal denied.',
            403
          );
        }
        return {
          valid: true,
          horizons: diff.horizons,
          warnings: [],
          currentRevisionId: current?.revisionId ?? null,
        };
      }
      if (typeof args.text !== 'string') {
        throw new OperationError(
          'invalid_request',
          'Text payload is required for validation.',
          400
        );
      }
      const parsed = descriptor.parseDocument(
        parseStrictConfigJsonc(args.text, undefined, `${key.kind}/${key.instanceId}`),
        key
      );
      const lockout = this.#nonLockoutCheck?.({
        key,
        nextDocument: parsed.document,
        remove: false,
      });
      if (lockout && !lockout.allowed) {
        throw new OperationError(
          'admin_lockout_refused',
          lockout.reason ?? 'Configuration change would lock out deployment administration.',
          409
        );
      }
      const diff = descriptor.diff({
        key,
        base: current?.document ?? null,
        next: parsed.document,
        remove: false,
      });
      const auth = this.#authorizer({
        actor: args.actor,
        key,
        action: 'validate',
        widening: diff.widening,
      });
      if (!auth.allowed) {
        throw new OperationError('forbidden', auth.reason ?? 'Configuration change denied.', 403);
      }
      return {
        valid: true,
        horizons: diff.horizons,
        warnings: parsed.warnings,
        currentRevisionId: current?.revisionId ?? null,
      };
    });
  }

  /**
   * Atomically validates, checks non-lockout + Policy Kernel, and commits a new standing revision
   * (`config.apply`), installing the committed Server snapshot in commit order or failing closed
   * if the write outcome is unknown.
   */
  public applyText(args: {
    readonly key: ConfigEntityKey;
    readonly expectedRevisionId: string | null;
    readonly text?: string | null | undefined;
    readonly remove?: boolean | undefined;
    readonly proposer: ActorRef;
    readonly reason: string;
    readonly requestKey: string;
    readonly decisionId: string;
    readonly auditEventId: string;
    readonly rollbackSourceRevisionId?: string | null | undefined;
  }) {
    const key = ConfigEntityKeySchema.parse(args.key);
    const descriptor = this.descriptorFor(key.kind);
    const generation = this.#storage.readTargetGeneration(key.scopeKind, key.ownerId);
    const publishedAt = this.#now();

    if (this.#nonLockoutCheck) {
      const nextDoc =
        args.remove || args.text == null
          ? null
          : descriptor.parseDocument(
              parseStrictConfigJsonc(args.text, undefined, `${key.kind}/${key.instanceId}`),
              key
            ).document;
      const lockout = this.#nonLockoutCheck({
        key,
        nextDocument: nextDoc,
        remove: Boolean(args.remove),
      });
      if (!lockout.allowed) {
        throw new OperationError(
          'admin_lockout_refused',
          lockout.reason ?? 'Configuration change would lock out deployment administration.',
          409
        );
      }
    }

    try {
      const result = this.#storage.runWrite(key.scopeKind, key.ownerId, (tx) =>
        applyTextConfigChangeInTx({
          tx,
          descriptor,
          key,
          expectedRevisionId: args.expectedRevisionId,
          text: args.text ?? null,
          remove: args.remove,
          proposer: args.proposer,
          reason: args.reason,
          requestKey: args.requestKey,
          decisionId: args.decisionId,
          auditEventId: args.auditEventId,
          publishedAt,
          targetGeneration: generation,
          authorizer: this.#authorizer,
          rollbackSourceRevisionId: args.rollbackSourceRevisionId,
        })
      );

      if (key.scopeKind === 'server') {
        this.#serverCache.publishCommitted(this.#loadAuthoritativeServerSnapshot());
      } else {
        this.#scopedCache.invalidateOwner(key.scopeKind, key.ownerId);
      }

      const telemetryAttributes = buildTelemetryConfigCorrelationAttributes({
        turnConfigRefs: [
          {
            key,
            revisionId: result.revision.revisionId,
            documentDigest: result.revision.documentDigest,
          },
        ],
        activePolicyRevisionId: null,
        agentId: 'config-service',
        logicalModelId: 'none',
      });

      return { ...result, telemetryAttributes };
    } catch (error) {
      // Fail closed on unknown server commit outcomes so no stale snapshot is served.
      if (key.scopeKind === 'server' && !(error instanceof OperationError)) {
        this.#serverCache.discardForReverify();
      }
      throw error;
    }
  }

  /** Exports a portable secret-free Setup Bundle v1 (`config.bundle-export`). */
  public bundleExport(args: {
    readonly scopeKind: ConfigScopeKind;
    readonly ownerId: string;
    readonly keys?:
      | readonly { readonly kind: ConfigKindId; readonly instanceId: string }[]
      | undefined;
    readonly optionalContent?:
      | readonly { readonly path: string; readonly bytes: Uint8Array }[]
      | undefined;
  }): ExportedConfigBundle {
    return this.#storage.runRead(args.scopeKind, args.ownerId, (tx) =>
      exportConfigBundleInTx({
        tx,
        scopeKind: args.scopeKind,
        ownerId: args.ownerId,
        keys: args.keys,
        descriptors: ALL_S2_CONFIG_KIND_DESCRIPTORS,
        optionalContent: args.optionalContent,
      })
    );
  }

  /** Dry-run validates or atomically applies a Setup Bundle v1 in one scope (`config.bundle-apply`). */
  public bundleApply(args: {
    readonly scopeKind: ConfigScopeKind;
    readonly ownerId: string;
    readonly expectedRevisions: Readonly<Record<string, string | null>>;
    readonly manifest: unknown;
    readonly files: Readonly<Record<string, string>>;
    readonly bindings?: Parameters<typeof applyConfigBundleInTx>[0]['bindings'];
    readonly dryRun: boolean;
    readonly proposer: ActorRef;
    readonly reason: string;
    readonly requestId: string;
    readonly decisionIdPrefix: string;
    readonly auditEventIdPrefix: string;
    readonly verifyDestinationContentDigest?: (path: string, expectedDigest: string) => boolean;
  }): ConfigBundleApplyResult {
    const generation = this.#storage.readTargetGeneration(args.scopeKind, args.ownerId);
    const publishedAt = this.#now();
    const execute = (tx: ConfigSqlHandle): ConfigBundleApplyResult =>
      applyConfigBundleInTx({
        tx,
        scopeKind: args.scopeKind,
        ownerId: args.ownerId,
        targetGeneration: generation,
        expectedRevisions: args.expectedRevisions,
        manifest: args.manifest,
        files: args.files,
        bindings: args.bindings,
        dryRun: args.dryRun,
        proposer: args.proposer,
        reason: args.reason,
        requestId: args.requestId,
        decisionIdPrefix: args.decisionIdPrefix,
        auditEventIdPrefix: args.auditEventIdPrefix,
        publishedAt,
        authorizer: this.#authorizer,
        descriptors: ALL_S2_CONFIG_KIND_DESCRIPTORS,
        ...(args.verifyDestinationContentDigest
          ? { verifyDestinationContentDigest: args.verifyDestinationContentDigest }
          : {}),
      });
    const result = args.dryRun
      ? this.#storage.runRead(args.scopeKind, args.ownerId, execute)
      : this.#storage.runWrite(args.scopeKind, args.ownerId, execute);
    if (!args.dryRun && result.missingBindings.length === 0) {
      if (args.scopeKind === 'server') {
        this.#serverCache.publishCommitted(this.#loadAuthoritativeServerSnapshot());
      } else {
        this.#scopedCache.invalidateOwner(args.scopeKind, args.ownerId);
      }
    }
    return result;
  }

  /**
   * Executes Provider profile removal under S2 R1 #5 (atomic tombstoning + exact `secretRef`
   * revocation only on winning delete, separate external erasure reporting).
   */
  public async removeProviderProfile(args: {
    readonly providerId: string;
    readonly expectedRevisionId: string;
    readonly expectedMaterialVersion?: number | undefined;
    readonly proposer: ActorRef;
    readonly reason: string;
    readonly requestKey: string;
    readonly decisionId: string;
    readonly auditEventId: string;
    readonly vaultHooks: ProviderRemovalVaultHooks;
  }) {
    const generation = this.#storage.readTargetGeneration('server', 'server');
    const publishedAt = this.#now();
    const txResult = this.#storage.runWrite('server', 'server', (tx) =>
      removeProviderProfileInCoreTx({
        tx,
        providerId: args.providerId,
        expectedRevisionId: args.expectedRevisionId,
        expectedMaterialVersion: args.expectedMaterialVersion,
        proposer: args.proposer,
        reason: args.reason,
        decisionId: args.decisionId,
        auditEventId: args.auditEventId,
        publishedAt,
        targetGeneration: generation,
        requestKey: args.requestKey,
        vaultHooks: args.vaultHooks,
        authorizer: this.#authorizer,
      })
    );
    this.#serverCache.publishCommitted(this.#loadAuthoritativeServerSnapshot());

    if (txResult.pendingExternalErasureRef && args.vaultHooks.eraseExternalMaterialAfterCommit) {
      let status: 'confirmed' | 'failed' | 'unknown';
      try {
        status = await args.vaultHooks.eraseExternalMaterialAfterCommit(
          txResult.pendingExternalErasureRef
        );
      } catch {
        status = 'unknown';
      }
      return {
        revision: txResult.revision,
        replayed: txResult.replayed,
        unavailableDependents: txResult.unavailableDependents,
        externalErasure: { status, referenceId: txResult.pendingExternalErasureRef },
      };
    }
    return {
      revision: txResult.revision,
      replayed: txResult.replayed,
      unavailableDependents: txResult.unavailableDependents,
    };
  }

  /**
   * Executes listener-only same-path TLS renewal (`runtime.tls-renew`), touching zero SQLite
   * configuration revisions or snapshots.
   */
  public async renewListenerTls(): Promise<ListenerTlsRenewalOutcome> {
    if (!this.#renewListenerTls) {
      throw new OperationError(
        'listener_tls_unavailable',
        'No TLS listener is configured on this server.',
        409
      );
    }
    return await this.#renewListenerTls();
  }

  /** Invalidates cached scoped views after restore, generation advance, or database close. */
  public invalidateScopedCache(scopeKind: 'workspace' | 'user', ownerId: string): number {
    return this.#scopedCache.invalidateOwner(scopeKind, ownerId);
  }

  /** Forces fail-closed SQL re-verification of the Server snapshot cache. */
  public discardServerCacheForReverify(): void {
    this.#serverCache.discardForReverify();
  }

  #loadAuthoritativeServerSnapshot(): {
    readonly commitSeq: number;
    readonly revisionTuple: string;
    readonly value: ReadonlyMap<string, ConfigStoredRevision<unknown>>;
  } {
    const value = this.#storage.runRead('server', 'server', (tx) => {
      const heads = listConfigHeadsInTx(tx, {
        scopeKind: 'server',
        ownerId: 'server',
        includeRemoved: true,
      });
      const map = new Map<string, ConfigStoredRevision<unknown>>();
      for (const row of heads) {
        const descriptor = ALL_S2_CONFIG_KIND_DESCRIPTORS.get(row.kind);
        if (!descriptor) continue;
        const key = ConfigEntityKeySchema.parse({
          scopeKind: 'server',
          ownerId: 'server',
          kind: row.kind,
          instanceId: row.instance_id,
        });
        const record = readConfigHeadInTx(tx, descriptor, key);
        if (record) map.set(`${row.kind}:${row.instance_id}`, record);
      }
      return map;
    });
    const tupleEntries = [...value.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => [k, v.revisionId]);
    const commitSeq = ++this.#serverCommitSeq;
    return {
      commitSeq,
      revisionTuple: policyDigest(['openkit.server-config-snapshot.v1', tupleEntries]),
      value,
    };
  }
}

export { providerKindDescriptor };
