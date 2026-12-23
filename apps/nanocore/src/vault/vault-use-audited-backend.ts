import { isDeepStrictEqual } from 'node:util';
import { type ActorRef, allocateEntityId } from '@openkit/protocol';
import { prepareAuditEvent } from '../audit-events.js';
import { isCanonicalUserActiveOffMain } from '../auth/identity-storage.js';
import { currentWorkspaceAuthority } from '../auth/operation-authorizer.js';
import type { CoreDb, WorkspaceDb } from '../storage/db.js';
import type { VaultUseOwnerScope, VaultUseResolvingPath } from '../storage/schema/index.js';
import { isTargetIssuedEffectAuthority } from '../storage/workspace-import-authority.js';
import {
  type VaultBackend,
  VaultBackendError,
  type VaultReferenceInventoryEntry,
  type VaultResolveInput,
  type VaultSecretMaterial,
} from './vault-backend.js';
import {
  createVaultUseRecordOffMain,
  getVaultGrantOffMain,
  getVaultInjectionPlanOffMain,
  getVaultReferenceOffMain,
} from './vault-storage.js';

/** Structural owner that locates Vault use storage without holding a SQLite handle on Main. */
export type VaultUseAuditOwner =
  | CoreDb
  | WorkspaceDb
  | { readonly dataRoot: string; readonly scope?: 'core' }
  | { readonly dataRoot: string; readonly scope: 'workspace'; readonly workspaceId: string };

/** Input used to create one audited vault backend wrapper. */
export interface CreateVaultUseAuditedBackendInput {
  /** Backend that owns secret material operations. */
  readonly backend: VaultBackend;
  /** Scope-owning data root that stores non-secret use records off Main. */
  readonly db: VaultUseAuditOwner;
  /** Scope that owns the use record. */
  readonly ownerScope: VaultUseOwnerScope;
  /** Workspace id when ownerScope is workspace. */
  readonly workspaceId?: string;
  /** Consuming audience for the linked Audit; the Server VaultUse itself remains Server-owned. */
  readonly consumerWorkspaceId?: string;
  /** Initiating human retained by the admitted consuming package. */
  readonly actor?: ActorRef;
  /** Path that triggered secret resolution. */
  readonly resolvingPath: VaultUseResolvingPath;
  /** Vault grant id when grant-based. */
  readonly grantId?: string;
  /** Injection plan id when plan-based. */
  readonly planId?: string;
  /** Injection receipt id when available. */
  readonly receiptId?: string;
  /** launch ID when available. */
  readonly launchId?: string;
  /** Capability call id when available. */
  readonly capabilityCallId?: string;
  /** Linked audit event id when available. */
  readonly auditEventId?: string;
  /** Optional deterministic clock. */
  readonly now?: () => string;
  /** Optional deterministic use id factory. */
  readonly createUseId?: () => string;
}

/**
 * Wraps a vault backend so every resolve attempt emits a non-secret VaultUse record.
 *
 * @param input Backend, database, scope, and resolution metadata.
 * @returns The audited resolution of this use.
 */
export function createVaultUseAuditedBackend(
  input: CreateVaultUseAuditedBackendInput
): Pick<VaultBackend, 'resolve'> {
  return new VaultUseAuditedBackend(input);
}

/** Vault backend wrapper that records resolve attempts. */
class VaultUseAuditedBackend implements Pick<VaultBackend, 'resolve'> {
  private readonly input: CreateVaultUseAuditedBackendInput;

  public constructor(input: CreateVaultUseAuditedBackendInput) {
    this.input = input;
  }

  /**
   * Resolves material and records a VaultUse row for success or typed failure.
   *
   * @param resolveInput Reference and optional version to resolve.
   * @returns Secret material from the wrapped backend.
   * @throws VaultBackendError when the wrapped backend cannot resolve material.
   */
  public async resolve(resolveInput: VaultResolveInput): Promise<VaultSecretMaterial> {
    let version: number;
    let material: VaultSecretMaterial;
    try {
      const entry = await this.assertResolutionScopeAsync(
        resolveInput.referenceId,
        resolveInput.version
      );
      version = resolveInput.version ?? entry.currentVersion;
      material = await this.input.backend.resolve({ ...resolveInput, version });
    } catch (error) {
      if (error instanceof VaultBackendError)
        await this.recordUse(resolveInput, 'failed', error.code, resolveInput.version ?? null);
      throw error;
    }
    // Evidence failure is a storage failure, never another backend resolution failure or an automatic second Use.
    await this.recordUse(resolveInput, 'succeeded', null, version);
    // Native evidence waits cannot retain authority to a locked, revoked or expired generation.
    // The backend owns that validation; do not recurse through audited resolution.
    const current = await this.assertResolutionScopeAsync(
      resolveInput.referenceId,
      resolveInput.version
    );
    if (resolveInput.version === undefined && current.currentVersion !== version)
      throw new VaultBackendError('version-expired', 'Vault material generation changed.');
    await this.input.backend.assertResolutionCurrent({ ...resolveInput, version });
    return material;
  }

  private scopeMatches(entry: VaultReferenceInventoryEntry): boolean {
    return (
      entry.ownerScope === this.input.ownerScope &&
      (entry.ownerScope !== 'workspace' || entry.workspaceId === this.input.workspaceId)
    );
  }

  /**
   * Rejects implicit cross-scope secret resolution before material leaves the backend.
   * Performs cross-scope validation off Main through Vault and Identity registered reads.
   */
  private async assertResolutionScopeAsync(
    referenceId: string,
    requestedVersion?: number
  ): Promise<VaultReferenceInventoryEntry> {
    const [entry] = await this.input.backend.listReferences({ referenceId });
    if (!entry)
      throw new VaultBackendError('reference-not-found', 'Vault reference material was not found.');
    if (!this.scopeMatches(entry)) {
      await this.assertUserLoginUseOffMain(entry, requestedVersion);
    }
    return entry;
  }

  /** Validates the one reviewed cross-scope Login join off Main; zero Main SQLite reads. */
  private async assertUserLoginUseOffMain(
    entry: VaultReferenceInventoryEntry,
    requestedVersion?: number
  ): Promise<void> {
    const input = this.input;
    const refuse: () => never = () => {
      throw new VaultBackendError(
        'backend-unavailable',
        'Vault reference scope does not match resolution scope.'
      );
    };
    if (
      entry.ownerScope !== 'user' ||
      !entry.userId ||
      input.ownerScope !== 'workspace' ||
      input.db.scope !== 'workspace' ||
      input.workspaceId !== input.db.workspaceId ||
      !input.actor ||
      !input.grantId
    )
      refuse();

    const dataRoot = input.db.dataRoot;
    const [grant, reference, userActive] = await Promise.all([
      getVaultGrantOffMain(
        dataRoot,
        { ownerScope: 'workspace', workspaceId: input.workspaceId },
        input.grantId
      ),
      getVaultReferenceOffMain(
        dataRoot,
        { ownerScope: 'user', userId: entry.userId },
        entry.referenceId
      ),
      isCanonicalUserActiveOffMain(dataRoot, entry.userId),
    ]);
    const effectAuthority =
      grant?.issuance === 'target' &&
      (grant.approvalId === null ||
        (isTargetIssuedEffectAuthority(grant.approvalId) && grant.policyDecisionId !== null));
    if (
      !grant ||
      !reference ||
      !effectAuthority ||
      grant.ownerScope !== 'workspace' ||
      grant.workspaceId !== input.workspaceId ||
      grant.vaultReferenceId !== entry.referenceId ||
      grant.status !== 'active' ||
      !grant.allowedInjectionPaths.includes('runtime-token') ||
      (grant.expiresAt !== null &&
        grant.expiresAt <= (input.now ?? (() => new Date().toISOString()))()) ||
      reference.ownerScope !== 'user' ||
      reference.userId !== entry.userId ||
      !userActive ||
      reference.status !== 'active' ||
      reference.login?.provider !== 'codex' ||
      reference.login.quarantined ||
      reference.currentVersion !== entry.currentVersion ||
      !currentWorkspaceAuthority(
        { dataRoot },
        input.workspaceId,
        input.actor,
        'vault.use',
        true,
        undefined,
        { dependencyFailure: 'throw' }
      )
    )
      refuse();
    if (requestedVersion !== undefined && requestedVersion !== entry.currentVersion)
      throw new VaultBackendError('version-expired', 'Vault material generation changed.');

    if (
      input.planId !== undefined ||
      grant.targetAgentId !== null ||
      grant.targetLaunchId !== null ||
      grant.targetCapabilityId !== null ||
      grant.lifetime !== 'workspace'
    ) {
      const plan = input.planId ? await getVaultInjectionPlanOffMain(dataRoot, input.planId) : null;
      if (
        !plan ||
        plan.status !== 'active' ||
        plan.grantId !== grant.grantId ||
        plan.injectionVisibility !== 'runtime-token' ||
        !plan.packageSnapshotId
      )
        refuse();
      // Keep strict comparison against immutable caller consumer identity; full AEP snapshot checks stay in Execution.
      if (!input.launchId || !isDeepStrictEqual(input.actor, input.actor)) refuse();
    }
  }

  /**
   * Records one non-secret use row and its linked audit event atomically in one transaction.
   */
  private async recordUse(
    resolveInput: VaultResolveInput,
    outcome: 'succeeded' | 'failed',
    failureCode: string | null,
    materialVersion: number | null
  ): Promise<void> {
    const auditEventId = this.auditEventId();
    const usedAt = (this.input.now ?? (() => new Date().toISOString()))();
    const audit =
      !this.input.auditEventId && auditEventId
        ? prepareAuditEvent({
            action: 'vault.resolve',
            ...(this.input.actor ? { actor: this.input.actor } : {}),
            launchId: this.input.launchId ?? null,
            auditEventId,
            capabilityCallId: this.input.capabilityCallId ?? null,
            category: 'system',
            errorCode: failureCode,
            outcome,
            resource: `vault:${resolveInput.referenceId}`,
            severity: outcome === 'succeeded' ? 'info' : 'error',
            summary:
              outcome === 'succeeded'
                ? 'Vault reference resolved.'
                : 'Vault reference resolution failed.',
            vaultGrantId: this.input.grantId ?? null,
            workspaceId: isWorkspaceDb(this.input.db)
              ? (this.input.workspaceId ?? this.input.db.workspaceId)
              : (this.input.consumerWorkspaceId ?? null),
            now: new Date(usedAt),
          })
        : undefined;

    await createVaultUseRecordOffMain(this.input.db.dataRoot, {
      launchId: this.input.launchId ?? null,
      auditEventId,
      backendKind: this.input.backend.kind,
      capabilityCallId: this.input.capabilityCallId ?? null,
      failureCode,
      grantId: this.input.grantId ?? null,
      materialVersion,
      outcome,
      ownerScope: this.input.ownerScope,
      planId: this.input.planId ?? null,
      receiptId: this.input.receiptId ?? null,
      resolvingPath: this.input.resolvingPath,
      usedAt,
      useId: (this.input.createUseId ?? (() => allocateEntityId('vu')))(),
      vaultReferenceId: resolveInput.referenceId,
      workspaceId: this.input.workspaceId ?? null,
      ...(audit ? { audit } : {}),
    });
  }

  /**
   * Returns the linked audit event id for this use record.
   *
   * @returns Explicit or generated audit event id.
   */
  private auditEventId(): string | null {
    if (this.input.auditEventId) {
      return this.input.auditEventId;
    }

    return allocateEntityId('aud');
  }
}

/**
 * Checks whether a vault-use database handle is workspace-scoped.
 *
 * @param db Database handle.
 * @returns Whether the handle owns a workspace database.
 */
function isWorkspaceDb(
  db: VaultUseAuditOwner
): db is { readonly dataRoot: string; readonly scope: 'workspace'; readonly workspaceId: string } {
  return 'scope' in db && db.scope === 'workspace' && typeof db.workspaceId === 'string';
}
