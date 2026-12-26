import { type ActorRef, type AuditEvent, allocateEntityId } from '@openkit/protocol';
import { prepareAuditEvent } from '../audit-events.js';
import { isCanonicalUserActiveOffMain } from '../auth/identity-storage.js';
import { currentWorkspaceAuthority } from '../policy/operation-authorizer.js';
import type { CoreDb, WorkspaceDb } from '../storage/db.js';
import type { VaultUseOwnerScope, VaultUseResolvingPath } from '../storage/schema/index.js';
import { isTargetIssuedEffectAuthority } from '../workspace/workspace-import-authority.js';
import {
  type VaultBackend,
  VaultBackendError,
  type VaultSecretMaterial,
  vaultOwnerOf,
} from './vault-backend.js';
import type { VaultReferenceRecord } from './vault-references.js';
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
  /** Initiating human or acting Worker retained by the admitted consuming package. */
  readonly actor?: ActorRef;
  /** Evidence of who handed on the work for non-User actors; grants nothing. */
  readonly delegatedBy?: AuditEvent['delegatedBy'];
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
  /** Permission decision that allowed this Vault use when available. */
  readonly permissionDecisionId?: string;
  /** Linked audit event id when available. */
  readonly auditEventId?: string;
  /** Optional deterministic clock. */
  readonly now?: () => string;
  /** Optional deterministic use id factory. */
  readonly createUseId?: () => string;
}

/** The secret that one use asks for. */
export interface VaultUseRequest {
  readonly referenceId: string;
  /** The version that the caller decided on. Without it a use gets the version that Core knows. */
  readonly version?: number;
  /** The reference, when the caller has just read it. Core then does not read it again before the use. */
  readonly reference?: VaultReferenceRecord;
}

/** Opens a secret and records that. */
export interface VaultUseAuditedBackend {
  resolve(use: VaultUseRequest): Promise<VaultSecretMaterial>;
}

/**
 * Opens secrets for one purpose and records each attempt as a VaultUse without the secret.
 *
 * What Core stores about a reference decides whether it can be used, and with which version. The files
 * of the Vault only hold the material.
 */
export function createVaultUseAuditedBackend(
  input: CreateVaultUseAuditedBackendInput
): VaultUseAuditedBackend {
  return new AuditedVaultUse(input);
}

class AuditedVaultUse implements VaultUseAuditedBackend {
  private readonly input: CreateVaultUseAuditedBackendInput;

  public constructor(input: CreateVaultUseAuditedBackendInput) {
    this.input = input;
  }

  /**
   * Resolves material and records a VaultUse row for success or typed failure.
   *
   * @throws VaultBackendError when the reference cannot be used now or its material cannot be opened.
   */
  public async resolve(use: VaultUseRequest): Promise<VaultSecretMaterial> {
    let version: number;
    let material: VaultSecretMaterial;
    try {
      const reference = await this.requireUsable(
        use.referenceId,
        use.reference ?? (await this.readReference(use)),
        use.version
      );
      version = reference.currentVersion;
      material = await this.input.backend.resolve({
        referenceId: use.referenceId,
        version,
        owner: vaultOwnerOf(reference),
      });
    } catch (error) {
      if (error instanceof VaultBackendError)
        await this.recordUse(use, 'failed', error.code, use.version ?? null);
      throw error;
    }
    // Evidence failure is a storage failure, never another backend resolution failure or an automatic second Use.
    await this.recordUse(use, 'succeeded', null, version);
    // The secret can have been withdrawn or replaced, or the Vault locked, while Core recorded the use.
    await this.requireUsable(use.referenceId, await this.readReference(use), version);
    if (this.input.backend.health().state !== 'available')
      throw new VaultBackendError('vault-locked', 'Vault backend is locked.');
    return material;
  }

  private readReference({ referenceId, reference }: VaultUseRequest) {
    const { ownerScope, workspaceId, userId } = reference ?? { ...this.input, userId: null };
    return getVaultReferenceOffMain(
      this.input.db.dataRoot,
      {
        ownerScope,
        ...(ownerScope === 'workspace' && workspaceId ? { workspaceId } : {}),
        ...(ownerScope === 'user' && userId ? { userId } : {}),
      },
      referenceId
    );
  }

  /** Answers with the reference only when this use may have the asked version of it now. */
  private async requireUsable(
    referenceId: string,
    reference: VaultReferenceRecord | null,
    version: number | undefined
  ): Promise<VaultReferenceRecord> {
    if (!reference || reference.referenceId !== referenceId || reference.status === 'unbound')
      throw new VaultBackendError('reference-not-found', 'Vault reference was not found.');
    if (reference.status !== 'active')
      throw new VaultBackendError('reference-revoked', 'Vault reference is revoked.');
    const isOfThisScope =
      reference.ownerScope === this.input.ownerScope &&
      (reference.ownerScope !== 'workspace' || reference.workspaceId === this.input.workspaceId);
    if (!isOfThisScope) await this.assertUserLoginUseOffMain(reference);
    if (version !== undefined && version !== reference.currentVersion)
      throw new VaultBackendError('version-expired', 'Vault material generation changed.');
    return reference;
  }

  /** Validates the one reviewed cross-scope Login join off Main; zero Main SQLite reads. */
  private async assertUserLoginUseOffMain(reference: VaultReferenceRecord): Promise<void> {
    const input = this.input;
    const refuse: () => never = () => {
      throw new VaultBackendError(
        'backend-unavailable',
        'Vault reference scope does not match resolution scope.'
      );
    };
    if (
      reference.ownerScope !== 'user' ||
      !reference.userId ||
      input.ownerScope !== 'workspace' ||
      input.db.scope !== 'workspace' ||
      input.workspaceId !== input.db.workspaceId ||
      !input.actor ||
      !input.grantId
    )
      refuse();

    const dataRoot = input.db.dataRoot;
    const [grant, userActive] = await Promise.all([
      getVaultGrantOffMain(
        dataRoot,
        { ownerScope: 'workspace', workspaceId: input.workspaceId },
        input.grantId
      ),
      isCanonicalUserActiveOffMain(dataRoot, reference.userId),
    ]);
    const effectAuthority =
      grant?.issuance === 'target' &&
      (grant.approvalId === null ||
        (isTargetIssuedEffectAuthority(grant.approvalId) && grant.policyDecisionId !== null));
    if (
      !grant ||
      !effectAuthority ||
      grant.ownerScope !== 'workspace' ||
      grant.workspaceId !== input.workspaceId ||
      grant.vaultReferenceId !== reference.referenceId ||
      grant.status !== 'active' ||
      !grant.allowedInjectionPaths.includes('runtime-token') ||
      (grant.expiresAt !== null &&
        grant.expiresAt <= (input.now ?? (() => new Date().toISOString()))()) ||
      !userActive ||
      reference.login?.provider !== 'codex' ||
      reference.login.quarantined ||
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
      if (!input.launchId) refuse();
    }
  }

  /**
   * Records one non-secret use row and its linked audit event atomically in one transaction.
   */
  private async recordUse(
    { referenceId }: VaultUseRequest,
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
            ...(this.input.delegatedBy ? { delegatedBy: this.input.delegatedBy } : {}),
            launchId: this.input.launchId ?? null,
            auditEventId,
            capabilityCallId: this.input.capabilityCallId ?? null,
            permissionDecisionId: this.input.permissionDecisionId ?? null,
            category: 'system',
            errorCode: failureCode,
            outcome,
            resource: `vault:${referenceId}`,
            severity: outcome === 'succeeded' ? 'info' : 'error',
            summary:
              outcome === 'succeeded'
                ? 'Vault reference resolved.'
                : 'Vault reference resolution failed.',
            vaultGrantId: this.input.grantId ?? null,
            workspaceId: isWorkspaceDb(this.input.db)
              ? (this.input.workspaceId ?? this.input.db.workspaceId)
              : this.input.ownerScope === 'workspace'
                ? (this.input.workspaceId ?? null)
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
      vaultReferenceId: referenceId,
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
