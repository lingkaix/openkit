import { Buffer } from 'node:buffer';
import {
  type ProviderSubscriptionAccountSlotId,
  ProviderSubscriptionAccountSlotIdSchema,
  type SubscriptionProviderId,
  SubscriptionProviderIdSchema,
} from '@openkit/config-schema';
import { OperationError } from '../operation-error-core.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import type {
  SealedValue,
  StoredMaterial,
  VaultFieldDeclaration,
  VaultReferenceRecord,
} from './vault-native-codecs.js';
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
  | 'vault-locked'
  | 'version-expired';

/** Health states projected by a vault backend. */
export type VaultBackendHealthState = 'available' | 'locked' | 'unavailable';

/** Redacted backend health projection. */
export interface VaultBackendHealth {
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

/** The server reference and its private subscription identity, from one snapshot. */
export interface VaultReferenceInventoryEntry {
  readonly reference: VaultReferenceRecord;
  readonly providerSubscriptionAccount?: VaultEntryMetadata['providerSubscriptionAccount'];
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
  readonly owner?: VaultEntryMetadata;
}

/** Whose secret a reference is, as its record says it. */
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

export type CommitVaultVersion = (
  version: number,
  sealed: StoredMaterial
) => Promise<VaultReferenceRecord>;

/** Input used to erase the material of a withdrawn reference. */
export interface VaultEraseInput {
  /** Stable vault reference id. */
  readonly referenceId: string;
  /** Whose material this must be. Material of anyone else stays. */
  readonly owner?: VaultEntryMetadata;
}

/** Input used to store structured multi-field secret material. */
export interface VaultStoreFieldsInput {
  readonly referenceId: string;
  readonly declarations: readonly VaultFieldDeclaration[];
  readonly fields: readonly { readonly id: string; readonly value: VaultSecretMaterial }[];
  readonly metadata: VaultEntryMetadata;
}

/** Input used to replace all structured fields of an active secret item. */
export interface VaultRotateFieldsInput {
  readonly reference: VaultReferenceRecord;
  readonly fields: readonly { readonly id: string; readonly value: VaultSecretMaterial }[];
}

/** Input used to decrypt one field of a sealed value returned by `vault.claim`. */
export interface VaultOpenClaimedFieldInput {
  readonly referenceId: string;
  readonly version: number;
  readonly owner: VaultEntryMetadata;
  readonly declarations: readonly VaultFieldDeclaration[];
  readonly sealed: SealedValue;
  readonly fieldId?: string | null;
}

/** The Vault as the rest of Core uses it. Only Vault opens a value. */
export interface VaultBackend {
  /** Returns redacted backend health. */
  health(): VaultBackendHealth;
  /** Resolves one secret material version. The caller owns the bytes. */
  resolve(input: VaultResolveInput): Promise<VaultSecretMaterial>;
  /**
   * Decrypts one declared field of a sealed value returned by `vault.claim` in memory using the
   * current unlocked key, wiping all other decrypted fields before returning.
   */
  openClaimedField?(input: VaultOpenClaimedFieldInput): Buffer;
  /** Opens the complete item for a single confirmed display. */
  openClaimedFields?(input: VaultOpenClaimedFieldInput): ReadonlyMap<string, Buffer>;
  /** Compares a creation retry privately, only while the original version is current. */
  matchesCreation?(input: VaultStoreFieldsInput): Promise<boolean>;
  /** Hold one change turn through the receipt decision, private comparison and possible write. */
  withServerRotation?<T>(
    work: (
      rotate: (
        input: VaultRotateFieldsInput,
        commit: CommitVaultVersion
      ) => Promise<VaultReferenceRecord>,
      compare: (input: VaultStoreFieldsInput, version: number) => Promise<boolean>
    ) => Promise<T>
  ): Promise<T>;
  /** Refuses as `resolve` does, and gives nobody the secret. */
  check(input: VaultResolveInput): Promise<void>;
  /** Commits a new value and its record together. */
  store(input: VaultStoreInput, commit: CommitVaultVersion): Promise<VaultReferenceRecord>;
  /** Commits a new multi-field value and its record together. */
  storeFields?(
    input: VaultStoreFieldsInput,
    commit: CommitVaultVersion
  ): Promise<VaultReferenceRecord>;
  /** Gives a reference a new current version when `commit` stores it, with the same failures. */
  rotate(input: VaultRotateInput, commit: CommitVaultVersion): Promise<VaultReferenceRecord>;
  /** Replaces all declared fields of a reference in one transaction. */
  rotateFields?(
    input: VaultRotateFieldsInput,
    commit: CommitVaultVersion
  ): Promise<VaultReferenceRecord>;
  /** Destroys the material of a reference that Core has withdrawn. Returns true when erased or absent, false when not erased yet. */
  erase(input: VaultEraseInput): Promise<boolean>;
  /** Lists Server references, including withdrawn subscription accounts. */
  listReferences(): Promise<VaultReferenceInventoryEntry[]>;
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

export * from './vault-port.js';
