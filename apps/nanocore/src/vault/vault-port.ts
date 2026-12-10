import type {
  PortOutcome,
  PortReadBackKey,
  PortRefusal,
  PortResult,
  PortScope,
} from '@openkit/protocol';
import type { WorkerCredentialHelperCommand } from '@openkit/worker-protocol';
import type {
  CredentialHelperUseEffectInput,
  performCredentialHelperUse,
} from './credential-helper-use.js';
import type { HarnessLoginSelection, HarnessLoginSelectionInput } from './login-selection.js';
import type {
  VaultBackendHealth,
  VaultListReferencesInput,
  VaultReferenceInventoryEntry,
  VaultRevokeInput,
  VaultRotateInput,
  VaultStoreInput,
} from './vault-backend.js';
import type {
  CreateVaultGrantInput,
  NarrowVaultGrantConstraints,
  RevokeVaultGrantInput,
  VaultGrantRecord,
} from './vault-grants.js';

/** Closed refusal codes returned by P10 `VaultPort`. */
export type VaultRefusalCode =
  | 'vault_locked'
  | 'backend_unavailable'
  | 'reference_not_found'
  | 'reference_revoked'
  | 'version_expired'
  | 'ordinary_secret_read_forbidden'
  | 'unsafe_warm_reuse_forbidden'
  | 'grant_narrowing_invalid'
  | 'grant_not_found'
  | 'authority_denied'
  | 'recovery_required';

/** Protected credential-helper injection outcome carrying redacted receipt and bounded helper reply. */
export type VaultProtectedInjectionResult = Awaited<ReturnType<typeof performCredentialHelperUse>>;

/**
 * P10 Vault public port (`apps/nanocore/src/vault/vault-backend.ts`).
 * Owns encrypted Vault reference lifecycle, grant issuance/narrowing/revocation, harness login
 * selection, and protected credential-helper use without exposing raw `VaultSecretMaterial` reads.
 */
export interface VaultPort {
  checkHealth(): PortResult<VaultBackendHealth, VaultRefusalCode>;

  storeReference(
    input: VaultStoreInput & { readonly requestId: string }
  ): Promise<PortOutcome<VaultReferenceInventoryEntry, VaultRefusalCode>>;

  rotateReference(
    input: VaultRotateInput & { readonly requestId: string; readonly scope?: PortScope }
  ): Promise<PortOutcome<VaultReferenceInventoryEntry, VaultRefusalCode>>;

  revokeReference(
    input: VaultRevokeInput & { readonly requestId: string; readonly scope?: PortScope }
  ): Promise<PortOutcome<VaultReferenceInventoryEntry, VaultRefusalCode>>;

  listReferences(
    input?: VaultListReferencesInput & { readonly includeRawMaterial?: boolean }
  ): PortResult<readonly VaultReferenceInventoryEntry[], VaultRefusalCode>;

  createGrant(
    input: CreateVaultGrantInput & { readonly requestId?: string }
  ): Promise<PortOutcome<VaultGrantRecord, VaultRefusalCode>>;

  narrowGrant(input: {
    readonly grantId: string;
    readonly replacementGrantId: string;
    readonly constraints: NarrowVaultGrantConstraints;
    readonly requestId?: string;
    readonly now?: () => string;
  }): Promise<
    PortOutcome<
      { readonly revokedGrant: VaultGrantRecord; readonly grant: VaultGrantRecord },
      VaultRefusalCode
    >
  >;

  revokeGrant(
    input: RevokeVaultGrantInput & { readonly requestId?: string }
  ): Promise<PortOutcome<VaultGrantRecord, VaultRefusalCode>>;

  useProtectedCredential(input: {
    readonly effectInput: CredentialHelperUseEffectInput;
    readonly command: WorkerCredentialHelperCommand;
    readonly attemptId: string;
    readonly exposureUncertain?: boolean;
  }): Promise<PortOutcome<VaultProtectedInjectionResult, VaultRefusalCode>>;

  selectHarnessLogin(
    input: HarnessLoginSelectionInput
  ): PortResult<HarnessLoginSelection, VaultRefusalCode>;
}

/** Handle-free narrow dependencies used to bind P10 `VaultPort` without exposing `VaultBackend.resolve`. */
export interface VaultPortDependencies {
  health(): VaultBackendHealth;
  store(input: VaultStoreInput): VaultReferenceInventoryEntry;
  rotate(input: VaultRotateInput): VaultReferenceInventoryEntry;
  revoke(input: VaultRevokeInput): VaultReferenceInventoryEntry;
  listReferences(input?: VaultListReferencesInput): VaultReferenceInventoryEntry[];
  createGrant(input: CreateVaultGrantInput): Promise<VaultGrantRecord>;
  narrowGrant(input: {
    readonly grantId: string;
    readonly replacementGrantId: string;
    readonly constraints: NarrowVaultGrantConstraints;
    readonly now?: () => string;
  }): Promise<{ readonly revokedGrant: VaultGrantRecord; readonly grant: VaultGrantRecord }>;
  revokeGrant(input: RevokeVaultGrantInput): Promise<VaultGrantRecord>;
  performProtectedUse(
    effectInput: CredentialHelperUseEffectInput,
    command: WorkerCredentialHelperCommand,
    attemptId: string
  ): Promise<VaultProtectedInjectionResult>;
  selectLogin(input: HarnessLoginSelectionInput): HarnessLoginSelection;
  classifyFailure(error: unknown): {
    readonly status: 'refused-before-post' | 'unknown-after-post';
    readonly code: VaultRefusalCode;
    readonly message: string;
  };
}

function makeVaultRefusal(
  code: VaultRefusalCode,
  message: string,
  requestId?: string
): PortRefusal<VaultRefusalCode> {
  return {
    code,
    message,
    owner: 'vault',
    ...(requestId !== undefined ? { requestId } : {}),
  };
}

function makeVaultReadBackKey(
  scope: PortScope,
  operation: string,
  requestId: string,
  correlationId?: string
): PortReadBackKey {
  return {
    owner: 'vault',
    scope,
    operation,
    requestId,
    ...(correlationId !== undefined ? { correlationId } : {}),
  };
}

function scopeFromMetadata(metadata: VaultStoreInput['metadata']): PortScope {
  if (metadata.ownerScope === 'workspace' && metadata.workspaceId) {
    return { kind: 'workspace', workspaceId: metadata.workspaceId };
  }
  if (metadata.ownerScope === 'user' && metadata.userId) {
    return { kind: 'user', userId: metadata.userId };
  }
  return { kind: 'server' };
}

/** Binds P10 `VaultPort` while keeping raw secret resolution private inside `VaultBackend`. */
export function bindVaultPort(dependencies: VaultPortDependencies): VaultPort {
  const settle = async <T>(
    scope: PortScope,
    operation: string,
    requestId: string,
    run: () => Promise<T>,
    correlationId?: string
  ): Promise<PortOutcome<T, VaultRefusalCode>> => {
    try {
      const value = await run();
      return { status: 'committed', value };
    } catch (error) {
      const classified = dependencies.classifyFailure(error);
      if (classified.status === 'unknown-after-post') {
        return {
          status: 'unknown-after-post',
          readBackKey: makeVaultReadBackKey(scope, operation, requestId, correlationId),
          reason: classified.message,
        };
      }
      return {
        status: 'refused-before-post',
        refusal: makeVaultRefusal(classified.code, classified.message, requestId),
      };
    }
  };

  return {
    checkHealth() {
      return { ok: true, value: dependencies.health() };
    },

    storeReference({ requestId, ...storeInput }) {
      return settle(
        scopeFromMetadata(storeInput.metadata),
        'vault.storeReference',
        requestId,
        async () => dependencies.store(storeInput),
        storeInput.referenceId
      );
    },

    rotateReference({ requestId, scope, ...rotateInput }) {
      return settle(
        scope ?? { kind: 'server' },
        'vault.rotateReference',
        requestId,
        async () => dependencies.rotate(rotateInput),
        rotateInput.referenceId
      );
    },

    revokeReference({ requestId, scope, ...revokeInput }) {
      return settle(
        scope ?? { kind: 'server' },
        'vault.revokeReference',
        requestId,
        async () => dependencies.revoke(revokeInput),
        revokeInput.referenceId
      );
    },

    listReferences(input) {
      if (input?.includeRawMaterial === true) {
        return {
          ok: false,
          refusal: makeVaultRefusal(
            'ordinary_secret_read_forbidden',
            'VaultPort forbids ordinary plaintext secret reads; use protected credential injection.'
          ),
        };
      }
      try {
        const filter = input
          ? {
              ...(input.referenceId !== undefined ? { referenceId: input.referenceId } : {}),
              ...(input.ownerScope !== undefined ? { ownerScope: input.ownerScope } : {}),
              ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
              ...(input.userId !== undefined ? { userId: input.userId } : {}),
            }
          : undefined;
        return { ok: true, value: dependencies.listReferences(filter) };
      } catch (error) {
        const classified = dependencies.classifyFailure(error);
        return { ok: false, refusal: makeVaultRefusal(classified.code, classified.message) };
      }
    },

    createGrant({ requestId, ...grantInput }) {
      const scope: PortScope =
        grantInput.ownerScope === 'workspace' && grantInput.workspaceId
          ? { kind: 'workspace', workspaceId: grantInput.workspaceId }
          : { kind: 'server' };
      return settle(
        scope,
        'vault.createGrant',
        requestId ?? grantInput.grantId,
        () => dependencies.createGrant(grantInput),
        grantInput.grantId
      );
    },

    narrowGrant({ requestId, ...narrowInput }) {
      return settle(
        { kind: 'server' },
        'vault.narrowGrant',
        requestId ?? narrowInput.replacementGrantId,
        () => dependencies.narrowGrant(narrowInput),
        narrowInput.grantId
      );
    },

    revokeGrant({ requestId, ...revokeInput }) {
      return settle(
        { kind: 'server' },
        'vault.revokeGrant',
        requestId ?? revokeInput.grantId,
        () => dependencies.revokeGrant(revokeInput),
        revokeInput.grantId
      );
    },

    async useProtectedCredential({ effectInput, command, attemptId, exposureUncertain }) {
      if (exposureUncertain === true) {
        return {
          status: 'refused-before-post',
          refusal: makeVaultRefusal(
            'unsafe_warm_reuse_forbidden',
            'Protected credential reuse is forbidden after uncertain exposure; fence and replace incarnation.',
            effectInput.receiptId
          ),
        };
      }
      const workspaceId = effectInput.packageSnapshot.scope.workspaceId;
      const scope: PortScope = workspaceId
        ? { kind: 'workspace', workspaceId }
        : { kind: 'server' };
      return settle(
        scope,
        'vault.useProtectedCredential',
        effectInput.receiptId,
        () => dependencies.performProtectedUse(effectInput, command, attemptId),
        attemptId
      );
    },

    selectHarnessLogin(input) {
      return { ok: true, value: dependencies.selectLogin(input) };
    },
  };
}
