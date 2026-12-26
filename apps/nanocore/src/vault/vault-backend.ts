import { Buffer } from 'node:buffer';
import {
  type ProviderSubscriptionAccountSlotId,
  ProviderSubscriptionAccountSlotIdSchema,
  type SubscriptionProviderId,
  SubscriptionProviderIdSchema,
} from '@openkit/config-schema';
import { OperationError } from '../operation-error-core.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import type { VaultReferenceRecord } from '../storage/vault-native-codecs.js';

/** Concrete Vault backend kind supported by NanoCore. */
export type VaultBackendKind = 'encrypted-file';

/** Owner scope recorded with non-secret vault material metadata. */
export type VaultOwnerScope = 'server' | 'user' | 'workspace';

/** Secret material crossing the backend boundary. */
export type VaultSecretMaterial = string | Uint8Array;

/**
 * Converts vault secret material to the UTF-8 string expected by credential consumers.
 *
 * @param material Vault secret material.
 * @returns UTF-8 credential string.
 */
export function vaultSecretMaterialToString(material: VaultSecretMaterial): string {
  return typeof material === 'string' ? material : Buffer.from(material).toString('utf8');
}

/** Stable typed error codes returned by vault backends. */
export type VaultBackendErrorCode =
  | 'backend-unavailable'
  | 'reference-not-found'
  | 'reference-revoked'
  | 'unlock-required'
  | 'vault-locked'
  | 'version-expired';

/** Health states projected by a vault backend. */
export type VaultBackendHealthState = 'available' | 'locked' | 'unavailable';

/** Redacted backend health projection. */
export interface VaultBackendHealth {
  /** Concrete backend kind. */
  readonly kind: VaultBackendKind;
  /** Current availability and lock state. */
  readonly state: VaultBackendHealthState;
  /** Redacted human-readable diagnostic. */
  readonly diagnostic: string;
}

/** Non-secret metadata carried beside backend material. */
export interface VaultEntryMetadata {
  /** Scope that owns the vault reference metadata. */
  readonly ownerScope: VaultOwnerScope;
  /** Workspace id when ownerScope is workspace. */
  readonly workspaceId?: string;
  /** User id when ownerScope is user. */
  readonly userId?: string;
  /** Provider subscription account pair for server-owned subscription credentials. */
  readonly providerSubscriptionAccount?: {
    /** Stable provider-scoped account slot id. */
    readonly accountSlotId: ProviderSubscriptionAccountSlotId;
    /** Subscription provider that owns the slot. */
    readonly subscriptionProviderId: SubscriptionProviderId;
  };
}

/** Non-secret inventory row returned by list operations. */
export interface VaultReferenceInventoryEntry extends VaultEntryMetadata {
  /** Stable vault reference id. */
  readonly referenceId: string;
  /** Backend kind that stores this reference's material. */
  readonly backendKind: VaultBackendKind;
  /** Current material version. */
  readonly currentVersion: number;
  /** Number of versions known to the backend. */
  readonly versionCount: number;
  /** True when every version is revoked. */
  readonly revoked: boolean;
  /** ISO timestamp for the latest material update. */
  readonly updatedAt: string;
}

/** What a use of a Server secret would get now. */
export interface KnownServerSecret {
  /** Stable vault reference id. */
  readonly referenceId: string;
  /** Why a use would be refused, or null. */
  readonly refusal: VaultBackendErrorCode | null;
  /** The subscription account whose credential this is. Only a secret that can be used tells it. */
  readonly account?: VaultEntryMetadata['providerSubscriptionAccount'];
}

/** Input used to resolve secret material. */
export interface VaultResolveInput {
  /** Stable vault reference id. */
  readonly referenceId: string;
  /** Optional explicit version; current version is used when omitted. */
  readonly version?: number;
  /** Whose material this must be. Material of anyone else is refused. */
  readonly owner?: Pick<VaultListReferencesInput, 'ownerScope' | 'workspaceId' | 'userId'>;
}

/** Whose secret a reference is, as its files say it. */
export const vaultOwnerOf = ({ ownerScope, workspaceId, userId }: VaultReferenceRecord) => ({
  ownerScope,
  ...(workspaceId === null ? {} : { workspaceId }),
  ...(userId === null ? {} : { userId }),
});

/** Input used to store initial secret material. */
export interface VaultStoreInput {
  /** Stable vault reference id. */
  readonly referenceId: string;
  /** Secret material to store. */
  readonly material: VaultSecretMaterial;
  /** Non-secret ownership metadata. */
  readonly metadata: VaultEntryMetadata;
}

/** Input used to rotate secret material. */
export interface VaultRotateInput {
  /** The reference as the caller read it. Another current version refuses the change. */
  readonly reference: VaultReferenceRecord;
  /** New secret material version. */
  readonly material: VaultSecretMaterial;
}

/**
 * Stores in the metadata of Core that `version` is the current one, and answers with the reference.
 * This write alone decides whether a secret is changed.
 */
export type CommitVaultVersion = (version: number) => Promise<VaultReferenceRecord>;

/** Input used to erase the material of a withdrawn reference. */
export interface VaultEraseInput {
  /** Stable vault reference id. */
  readonly referenceId: string;
  /** Whose material this must be. Material of anyone else stays. */
  readonly owner?: Pick<VaultListReferencesInput, 'ownerScope' | 'workspaceId'>;
}

/** Input used to list non-secret reference metadata. */
export interface VaultListReferencesInput {
  /** Exact reference to authenticate without inspecting unrelated references. */
  readonly referenceId?: string;
  /** Optional owner scope filter. */
  readonly ownerScope?: VaultOwnerScope;
  /** Optional workspace id filter. */
  readonly workspaceId?: string;
  /** Optional user id filter. */
  readonly userId?: string;
}

/**
 * The Vault as the rest of Core uses it.
 *
 * Its files are read and written off the main thread. A refusal is a `VaultBackendError`.
 *
 * The metadata of Core decides every change. The files prepare a version that nobody can use before
 * that, and publish or erase afterwards. What a file step leaves is finished at the next unlock. Until
 * then, a version that is stored and not published refuses each use with `unlock-required`.
 */
export interface VaultBackend {
  /** Concrete backend kind. */
  readonly kind: VaultBackendKind;
  /** Returns redacted backend health. */
  health(): VaultBackendHealth;
  /** Resolves one secret material version. The caller owns the bytes. */
  resolve(input: VaultResolveInput): Promise<VaultSecretMaterial>;
  /** Refuses as `resolve` does, and gives nobody the secret. */
  check(input: VaultResolveInput): Promise<void>;
  /**
   * Stores the material of a new reference, or of an imported one that has none, when `commit` stores
   * the reference. A failure of `commit` is thrown as it is.
   *
   * @throws VaultChangeUnpublishedError when the change is made and its files cannot follow.
   */
  store(input: VaultStoreInput, commit: CommitVaultVersion): Promise<VaultReferenceRecord>;
  /** Gives a reference a new current version when `commit` stores it, with the same failures. */
  rotate(input: VaultRotateInput, commit: CommitVaultVersion): Promise<VaultReferenceRecord>;
  /** Destroys the material of a reference that Core has withdrawn. Returns true when erased or absent, false when not erased yet. */
  erase(input: VaultEraseInput): Promise<boolean>;
  /** Lists non-secret inventory metadata of the asked references, each proven by its files. */
  listReferences(input?: VaultListReferencesInput): Promise<VaultReferenceInventoryEntry[]>;
  /**
   * The active secrets of the Server, each with the answer that a use of its stored version got when
   * Core last checked it. It is for answers that cannot wait, and it permits nothing.
   *
   * @throws VaultBackendError while the Vault is locked, or when the last check could not be made.
   */
  knownSecrets(): ReadonlyMap<string, KnownServerSecret>;
  /** Checks them again. It waits for a running change, changes nothing and never fails. */
  refreshKnownSecrets(): Promise<void>;
}

/** Error raised by vault backends without carrying secret material. */
export class VaultBackendError extends Error {
  /** Stable typed error code. */
  public readonly code: VaultBackendErrorCode;
  /** The message without its code. */
  public readonly reason: string;

  /**
   * Creates a typed redacted vault backend error.
   *
   * @param code Stable vault backend error code.
   * @param message Redacted human-readable message.
   */
  public constructor(code: VaultBackendErrorCode, message: string, options?: ErrorOptions) {
    super(`${code}: ${message}`, options);
    this.name = 'VaultBackendError';
    this.code = code;
    this.reason = message;
  }
}

/** The answer to a change of a secret was lost, so nobody knows whether it was made. */
export class VaultChangeUnknownError extends OperationError {
  constructor(
    options: ErrorOptions,
    message = 'Nobody knows whether this change of the Vault was made. Inspect the inventory before a new request.'
  ) {
    super('recovery_required', message, 409, options);
  }
}

/** A secret was changed and its files could not follow, so nobody can use it before the next unlock. */
export class VaultUnlockRequiredError extends OperationError {
  constructor(options: ErrorOptions, what = 'This secret was changed.') {
    super(
      'vault_unlock_required',
      `${what} The secret can be used after the Vault is unlocked again.`,
      409,
      options
    );
  }
}

/** The change that was asked for is made, and its secret waits for the next unlock. */
export class VaultChangeUnpublishedError extends VaultUnlockRequiredError {
  constructor(
    /** The reference as the change stored it. */
    readonly reference: VaultReferenceRecord,
    options: ErrorOptions
  ) {
    super(options, 'This change of the Vault was made.');
  }
}

/** Nobody knows whether the change of a secret, or of its record, was made. */
export const isUnknownVaultEnd = (error: unknown): boolean =>
  error instanceof VaultChangeUnknownError ||
  (error instanceof ControlStoreWorkerError && error.commit === 'unknown');

/**
 * Verifies that non-secret entry metadata matches its declared owner scope.
 *
 * @param metadata Metadata to validate before storing material.
 * @throws VaultBackendError when scope-specific ids are inconsistent.
 */
export function assertVaultEntryMetadata(metadata: VaultEntryMetadata): void {
  const value: unknown = metadata;

  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new VaultBackendError(
      'backend-unavailable',
      'Vault entry metadata does not match its owner scope.'
    );
  }

  const candidate = value as Partial<VaultEntryMetadata> & Record<string, unknown>;
  const pairValue: unknown = candidate.providerSubscriptionAccount;
  const pair =
    typeof pairValue === 'object' && pairValue !== null && !Array.isArray(pairValue)
      ? (pairValue as Record<string, unknown>)
      : undefined;
  const allowedKeys = [
    'ownerScope',
    ...(candidate.ownerScope === 'workspace' ? ['workspaceId'] : []),
    ...(candidate.ownerScope === 'user' ? ['userId'] : []),
    ...(pairValue !== undefined ? ['providerSubscriptionAccount'] : []),
  ].sort();
  const actualKeys = Object.keys(candidate).sort();
  const validPair =
    pairValue === undefined ||
    (pair !== undefined &&
      candidate.ownerScope === 'server' &&
      Object.keys(pair).sort().join(',') === 'accountSlotId,subscriptionProviderId' &&
      typeof pair.accountSlotId === 'string' &&
      ProviderSubscriptionAccountSlotIdSchema.safeParse(pair.accountSlotId).success &&
      typeof pair.subscriptionProviderId === 'string' &&
      SubscriptionProviderIdSchema.safeParse(pair.subscriptionProviderId).success);
  const valid =
    validPair &&
    actualKeys.length === allowedKeys.length &&
    actualKeys.every((key, index) => key === allowedKeys[index]) &&
    ((candidate.ownerScope === 'workspace' &&
      typeof candidate.workspaceId === 'string' &&
      candidate.workspaceId.length > 0) ||
      (candidate.ownerScope === 'user' &&
        typeof candidate.userId === 'string' &&
        candidate.userId.length > 0) ||
      candidate.ownerScope === 'server');

  if (!valid) {
    throw new VaultBackendError(
      'backend-unavailable',
      'Vault entry metadata does not match its owner scope.'
    );
  }
}

/** Input used to create a locked backend projection. */
export interface CreateLockedVaultBackendInput {
  /** Concrete backend kind. */
  readonly kind: VaultBackendKind;
  /** Redacted lock diagnostic. */
  readonly diagnostic: string;
}

/**
 * Creates a backend projection that truthfully reports locked state.
 *
 * @param input Locked backend kind and diagnostic.
 * @returns Vault backend whose material operations fail with vault-locked.
 */
export function createLockedVaultBackend(input: CreateLockedVaultBackendInput): VaultBackend {
  return new LockedVaultBackend(input.kind, input.diagnostic);
}

/** Locked backend implementation used before a concrete backend is unlocked. */
class LockedVaultBackend implements VaultBackend {
  public readonly kind: VaultBackendKind;

  private readonly diagnostic: string;

  /**
   * Creates a locked backend implementation.
   *
   * @param kind Concrete backend kind.
   * @param diagnostic Redacted lock diagnostic.
   */
  public constructor(kind: VaultBackendKind, diagnostic: string) {
    this.kind = kind;
    this.diagnostic = diagnostic;
  }

  /**
   * Returns the locked health projection.
   *
   * @returns Redacted locked backend health.
   */
  public health(): VaultBackendHealth {
    return {
      diagnostic: this.diagnostic,
      kind: this.kind,
      state: 'locked',
    };
  }

  public async resolve(): Promise<never> {
    throw this.lockedError();
  }

  public async check(): Promise<never> {
    throw this.lockedError();
  }

  public async store(): Promise<never> {
    throw this.lockedError();
  }

  public async rotate(): Promise<never> {
    throw this.lockedError();
  }

  /** The next unlock erases it. */
  public async erase(): Promise<boolean> {
    return false;
  }

  public async listReferences(): Promise<never> {
    throw this.lockedError();
  }

  public knownSecrets(): never {
    throw this.lockedError();
  }

  public async refreshKnownSecrets(): Promise<void> {}

  /**
   * Builds the shared locked-state error.
   *
   * @returns Typed locked vault backend error.
   */
  private lockedError(): VaultBackendError {
    return new VaultBackendError('vault-locked', this.diagnostic);
  }
}

export * from './vault-port.js';
