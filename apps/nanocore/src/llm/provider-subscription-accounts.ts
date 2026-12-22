import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  unlinkSync,
} from 'node:fs';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual, TextDecoder, toUSVString } from 'node:util';
import {
  type AuthResult,
  type CredentialStore,
  createModels,
  type Models,
  type OAuthCredential,
  type ProviderAuthInteraction,
} from '@earendil-works/pi-ai';
import { openaiCodexProvider } from '@earendil-works/pi-ai/providers/openai-codex';
import { xaiProvider } from '@earendil-works/pi-ai/providers/xai';
import {
  ProviderSubscriptionAccountSlotIdSchema,
  type SubscriptionProviderId,
  SubscriptionProviderIdSchema,
} from '@openkit/config-schema';
import type { AuditEvent } from '@openkit/protocol';
import { allocateEntityId, isEntityId, isRecord } from '@openkit/protocol';
import { createDirectoryExclusive, ensureCanonicalDirectory } from '@openkit/storage';
import type { AuthorityDataRoot } from '../auth/operation-authorizer.js';
import { checkCodexResetAuditOffMain } from '../capability/gateway-storage.js';
import { writeFileAtomic } from '../storage/canonical-write-capacity.js';
import { vaultCredentialWriterOf } from '../storage/vault-native-codecs.js';
import { recordVaultAuditEvent } from '../vault/vault-admin-audit-events.js';
import {
  type VaultBackend,
  VaultBackendError,
  type VaultReferenceInventoryEntry,
} from '../vault/vault-backend.js';
import {
  advanceActiveVaultReferenceVersion,
  createVaultReferenceWithInsertEvidence,
  revokeVaultReference,
  type VaultReferenceRecord,
} from '../vault/vault-references.js';
import { getVaultReferenceOffMain } from '../vault/vault-storage.js';
import { createVaultUseAuditedBackend } from '../vault/vault-use-audited-backend.js';

import {
  type CodexPresentedCredential,
  consumeCodexReset,
  proveCodexCredentialCurrent,
  readCodexQuota,
} from './codex-quota.js';
import type { PiAiFailure } from './pi-ai-failure.js';
import { proveXaiBearerCurrent } from './xai-quota.js';

/** Private request-local identity on stock-returned credential objects; never serialized. */
const credentialVersion = Symbol('subscription-credential-version');
/** Private attribution on stock-derived auth; no additional process-local cache or durable state. */
const presentedInferenceAuth = Symbol('subscription-presented-auth');

/**
 * Carries the version returned by this exact fenced read or write into stock OAuth derivation.
 * @param credential Stock credential returned by the existing credential-store operation.
 * @param entry Exact Vault inventory entry observed while the pair fence is held.
 * @returns A request-local credential with non-enumerable material identity.
 */
function versionedCredential(
  credential: OAuthCredential,
  entry: VaultReferenceInventoryEntry
): OAuthCredential {
  return Object.defineProperty({ ...credential }, credentialVersion, {
    value: `${entry.referenceId}:${entry.currentVersion}`,
  });
}

/** Pair runtimes carry their existing account owner without global credential selection. */
const inferenceHandles = new WeakMap<Models, ProviderSubscriptionPairHandle>();

/**
 * Returns the account observation owner only for an actual manager-owned pair runtime.
 * @param models Exact runtime admitted for this inference request.
 * @returns Existing pair handle, or undefined for ordinary provider runtimes.
 */
export function subscriptionInferenceHandle(
  models: Models
): ProviderSubscriptionPairHandle | undefined {
  return inferenceHandles.get(models);
}

/** Request-local presented auth and exact material attribution; never persisted or publicly projected. */
export interface SubscriptionInferenceAuth {
  /** Exact backend reference and material version, including identity across slot recreation. */
  readonly version: string;
  /** Stock resolved auth used by this request. */
  readonly auth: AuthResult['auth'] & { readonly apiKey: string };
  /** Codex quota proof fields, present only for that provider. */
  readonly codex?: CodexPresentedCredential;
}

/** One sanitized process-local observation for the current account and material version. */
export interface SubscriptionInferenceObservation {
  /** Proven current access rejection and its own observation time. */
  readonly accessRejected?: { readonly observedAt: string };
  /** Proven current inference quota exhaustion and its own observation time. */
  readonly quotaExhausted?: { readonly observedAt: string };
  /** Proven current refresh-grant rejection requiring a new login. */
  readonly reloginRequired?: { readonly observedAt: string };
}

/** Maximum accepted durable account record size in bytes. */
const MAX_ACCOUNT_RECORD_BYTES = 16_384;

/** Maximum accepted operator and provider label size in UTF-8 bytes. */
const MAX_LABEL_BYTES = 256;

/** Maximum accepted sanitized status message size in UTF-8 bytes. */
const MAX_MESSAGE_BYTES = 1_024;

/** Safe internal Vault reference identifier syntax. */
const VAULT_REFERENCE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/** Exact provider-subscription Core reference label. */
const VAULT_REFERENCE_DISPLAY_NAME = 'Provider subscription credential';

/** Exact provider-subscription Core secret kind. */
const VAULT_REFERENCE_SECRET_KIND = 'provider-subscription-oauth';

/** Durable account lifecycle states. */
type ProviderSubscriptionAccountStatus =
  | 'logged_out'
  | 'pending'
  | 'logged_in'
  | 'unavailable'
  | 'error';

/** Stable manager error codes used by the internal provider-subscription boundary. */
type ProviderSubscriptionAccountErrorCode =
  | 'provider_subscription_provider_not_found'
  | 'provider_subscription_account_slot_invalid'
  | 'provider_subscription_account_not_found'
  | 'provider_subscription_account_exists'
  | 'provider_subscription_login_active'
  | 'provider_subscription_login_not_active'
  | 'provider_subscription_login_interaction_mismatch'
  | 'provider_subscription_provider_unavailable'
  | 'provider_subscription_vault_locked'
  | 'provider_subscription_vault_unavailable'
  | 'provider_subscription_persistence_failed'
  | 'provider_subscription_projection_failed'
  | 'provider_subscription_codex_request_invalid'
  | 'provider_subscription_reset_conflict';

/** Stable provider and account-slot identity. */
export interface ProviderSubscriptionAccountPair {
  /** Internally supported subscription provider. */
  readonly subscriptionProviderId: SubscriptionProviderId;
  /** Provider-scoped account slot identifier. */
  readonly accountSlotId: string;
}

/** Optional Codex account controls; absence means on, on and off respectively. */
export interface CodexSubscriptionSettings {
  readonly codexAutoUseWeeklyReset?: boolean | undefined;
  readonly codexAutoUseExpiringReset?: boolean | undefined;
  readonly codexUseCredits?: boolean | undefined;
}

/** One current-material observation, reused for at most one minute. */
interface CodexAccountQuota {
  readonly version: string;
  readonly observedAt: string;
  readonly quota: Awaited<ReturnType<typeof readCodexQuota>>;
}

/** One reset result, including its exact vendor retry identity but no credential material. */
export interface CodexAccountResetResult {
  readonly subscriptionProviderId: 'openai-codex';
  readonly accountSlotId: string;
  readonly redeemRequestId: string;
  readonly creditId?: string;
  readonly outcome: 'reset' | 'nothing_to_reset' | 'no_credit' | 'already_redeemed' | 'unknown';
  readonly windowsReset?: boolean;
}

/** Sanitized provider-subscription account projection. */
export interface ProviderSubscriptionAccountSnapshot
  extends ProviderSubscriptionAccountPair,
    CodexSubscriptionSettings {
  /** Immutable account creation timestamp. */
  readonly createdAt: string;
  /** Monotonic latest account projection timestamp. */
  readonly updatedAt: string;
  /** Optional operator-supplied display name. */
  readonly displayName?: string;
  /** Optional safe provider-derived account label. */
  readonly accountLabel?: string;
  /** Optional safe provider-derived plan label. */
  readonly planLabel?: string;
  /** Optional process-local posture of this exact current credential version. */
  readonly inferenceObservation?: SubscriptionInferenceObservation;
  /** Sanitized current account state. */
  readonly status: ProviderSubscriptionAccountStatus;
  /** Stable redacted message for unavailable or error states. */
  readonly message?: string;
}

/** Sanitized process-local device-code login interaction. */
export interface ProviderSubscriptionLoginInteraction {
  /** OpenKit-owned process-local interaction identifier. */
  readonly interactionId: string;
  /** Only supported provider login mode. */
  readonly mode: 'device_code';
  /** Provider-owned device user code. */
  readonly userCode: string;
  /** Sanitized provider verification URL. */
  readonly verificationUrl: string;
  /** Optional provider-derived expiry timestamp. */
  readonly expiresAt?: string;
}

/** Durable account status plus optional manager-owned process-local interaction. */
export type ProviderSubscriptionAccountLifecycleSnapshot = ProviderSubscriptionAccountSnapshot & {
  /** Present only after the active login publishes its first device code. */
  readonly interaction?: ProviderSubscriptionLoginInteraction;
};

/** Pair-scoped stock pi-ai runtime and credential-store view. */
export interface ProviderSubscriptionPairHandle {
  /** Credential store constrained to this handle's provider-slot pair. */
  readonly credentials: CredentialStore;
  /** Provider-only stock pi-ai runtime using the constrained credential store. */
  readonly models: Models;
  /** Resolves stock auth once; only optional material attribution failures are advisory. */
  resolveInferenceAuth(
    signal?: AbortSignal
  ): Promise<(AuthResult & { readonly presented?: SubscriptionInferenceAuth }) | undefined>;
  /** Consumes classified outcomes; rejection requires an explicit original absolute deadline. */
  observeInference(
    presented: SubscriptionInferenceAuth,
    failure?: PiAiFailure,
    absoluteDeadline?: number,
    signal?: AbortSignal
  ): Promise<void>;
  /** Reads the current exact material identity without resolving credential bytes. */
  getCredentialVersion(): Promise<string | undefined>;
  /** Returns only current sanitized observations, discarding replaced material. */
  getObservation(): Promise<SubscriptionInferenceObservation | undefined>;
  /** Clears access on accepted quota reads and quota on available reads of this exact version. */
  observeQuota(
    version: string,
    availability: string,
    accepted?: boolean,
    signal?: AbortSignal
  ): Promise<void>;
}

/** Constructor input for the provider-subscription account manager. */
interface ProviderSubscriptionAccountManagerInput {
  /** Server data-root owner (CoreDb satisfies this structurally). */
  readonly coreDb: AuthorityDataRoot;
  /** Dynamic Vault backend getter resolved independently for every backend operation. */
  readonly vaultBackend: () => VaultBackend;
  /** Awaits the application-owned closure of any already exposed runtime credential bindings. */
  readonly onReferenceRevoked: (referenceId: string) => Promise<void>;
  /** Optional deterministic clock. */
  readonly now?: () => string;
  /** Optional deterministic fresh-reference factory. */
  readonly createReferenceId?: () => string;
}

/** Input accepted when creating one unbound account slot. */
interface CreateProviderSubscriptionAccountInput extends ProviderSubscriptionAccountPair {
  /** Optional operator-supplied display name. */
  readonly displayName?: string;
}

/** Input accepted when changing one account's operator label. */
interface UpdateProviderSubscriptionAccountInput {
  /** Replacement operator-supplied display name. */
  readonly displayName: string;
}

/** Exact strict version-1 durable account authority. */
interface ProviderSubscriptionAccountRecord
  extends ProviderSubscriptionAccountPair,
    CodexSubscriptionSettings {
  /** Durable format discriminator. */
  readonly schemaVersion: 1;
  /** Immutable account creation timestamp. */
  readonly createdAt: string;
  /** Monotonic latest account projection timestamp. */
  readonly updatedAt: string;
  /** Optional operator-supplied display name. */
  readonly displayName?: string;
  /** Optional internal Vault reference binding. */
  readonly vaultReferenceId?: string;
  /** Optional safe provider-derived account label. */
  readonly accountLabel?: string;
  /** Optional safe provider-derived plan label. */
  readonly planLabel?: string;
  /** Sanitized lifecycle projection. */
  readonly status: ProviderSubscriptionAccountStatus;
  /** Required only for unavailable and error projections. */
  readonly message?: string;
}

/** Valid account authority classification. */
type PairInspection =
  | {
      /** Cleanly absent pair with only completed history. */
      readonly kind: 'absent';
    }
  | {
      /** Existing unbound account with only completed history. */
      readonly kind: 'unbound';
      /** Durable account authority. */
      readonly record: ProviderSubscriptionAccountRecord;
    }
  | {
      /** Existing account with one exact live credential. */
      readonly kind: 'live';
      /** Durable account authority. */
      readonly record: ProviderSubscriptionAccountRecord;
      /** Exact live backend inventory row. */
      readonly entry: VaultReferenceInventoryEntry;
      /** Exact active Core reference row. */
      readonly coreReference: VaultReferenceRecord;
    }
  | {
      /** Existing account in the exact already-started removal prefix. */
      readonly kind: 'current-tombstone';
      /** Durable account authority. */
      readonly record: ProviderSubscriptionAccountRecord;
      /** Exact backend-recognized current tombstone. */
      readonly entry: VaultReferenceInventoryEntry;
      /** Exact active-or-revoked Core reference row. */
      readonly coreReference: VaultReferenceRecord;
    }
  | {
      /** Strict unbound account with an authenticated, unpublished first Vault version. */
      readonly kind: 'unpublished';
      /** Durable account authority. */
      readonly record: ProviderSubscriptionAccountRecord;
      /** Exact live material or a tombstone awaiting Core revocation. */
      readonly entry: VaultReferenceInventoryEntry;
      /** Exact active Core reference row. */
      readonly coreReference: VaultReferenceRecord;
    }
  | {
      /** Legacy binding with complete Vault absence and no competing account binding. */
      readonly kind: 'missing-material';
      /** Durable account authority. */
      readonly record: ProviderSubscriptionAccountRecord;
      /** Exact Core row when the legacy publisher reached Core insertion. */
      readonly coreReference: VaultReferenceRecord | null;
    };

/** Cached pair runtime generation used to invalidate released handles. */
interface PairHandleState {
  /** True while this manager generation still owns the handle. */
  active: boolean;
  /** Number of admitted credential removals that have not settled. */
  removalPending: number;
  /** Resets keep the credential version; this local generation rejects predecessor quota reads. */
  quotaResetGeneration: number;
  /** Public pair-scoped handle. */
  handle: ProviderSubscriptionPairHandle;
  /** Exact active or settling process-local login. */
  login: PairLoginState | null;
  /** Fixed process-local terminal login failure. */
  loginError: string | null;
  /** Single ephemeral observation; carries no credential bytes. */
  observation?: (SubscriptionInferenceObservation & { readonly version: string }) | undefined;
}

/** One process-local login owned by an existing cached pair handle. */
interface PairLoginState {
  /** Cancellation owner passed directly to the stock provider. */
  readonly controller: AbortController;
  /** OpenKit-owned interaction identifier. */
  readonly interactionId: string;
  /** First accepted device-code projection. */
  interaction: ProviderSubscriptionLoginInteraction | null;
  /** Rejects start when the provider terminates before publishing a device code. */
  readonly rejectAccepted: (error: ProviderSubscriptionAccountError) => void;
  /** Resolves start with the first accepted device-code projection. */
  readonly resolveAccepted: (snapshot: ProviderSubscriptionAccountLifecycleSnapshot) => void;
  /** True after cancellation or logout owns terminal settlement. */
  settling: boolean;
  /** Provider login, guarded credential persistence, and terminal projection task. */
  task: Promise<void>;
}

/** Content-free classification of one upstream refresh failure. */
type ProviderSubscriptionRefreshErrorClass =
  | 'invalid_grant'
  | 'reused'
  | 'expired'
  | 'network'
  | 'unknown';

/** Internal wrapper that preserves a credential updater's exact rejection identity. */
class CredentialUpdaterFailure {
  /**
   * Wraps one updater rejection without exposing it to persistence or audit projections.
   *
   * @param error Exact updater rejection.
   */
  public constructor(public readonly error: unknown) {}
}

/** Exact lifecycle audit actions emitted by this manager. */
type LifecycleAuditAction =
  | 'provider_subscription.account.create'
  | 'provider_subscription.account.update'
  | 'provider_subscription.account.delete'
  | 'provider_subscription.credential.store'
  | 'provider_subscription.credential.rotate'
  | 'provider_subscription.credential.revoke'
  | 'provider_subscription.reconcile';

/** Exact redacted lifecycle summaries keyed by action and outcome. */
const LIFECYCLE_SUMMARIES: Record<
  LifecycleAuditAction,
  Readonly<Record<'succeeded' | 'failed', string>>
> = {
  'provider_subscription.account.create': {
    failed: 'Provider subscription account creation failed.',
    succeeded: 'Provider subscription account created.',
  },
  'provider_subscription.account.delete': {
    failed: 'Provider subscription account deletion failed.',
    succeeded: 'Provider subscription account deleted.',
  },
  'provider_subscription.account.update': {
    failed: 'Provider subscription account updating failed.',
    succeeded: 'Provider subscription account updated.',
  },
  'provider_subscription.credential.revoke': {
    failed: 'Provider subscription credential revocation failed.',
    succeeded: 'Provider subscription credential revoked.',
  },
  'provider_subscription.credential.rotate': {
    failed: 'Provider subscription credential rotating failed.',
    succeeded: 'Provider subscription credential rotated.',
  },
  'provider_subscription.credential.store': {
    failed: 'Provider subscription credential storing failed.',
    succeeded: 'Provider subscription credential stored.',
  },
  'provider_subscription.reconcile': {
    failed: 'Provider subscription account reconciliation failed.',
    succeeded: 'Provider subscription account reconciled.',
  },
};

/** Typed redacted provider-subscription manager failure. */
export class ProviderSubscriptionAccountError extends Error {
  /** Stable manager error code. */
  public readonly code: ProviderSubscriptionAccountErrorCode;

  /**
   * Creates one redacted manager failure.
   *
   * @param code Stable manager error code.
   * @param message Fixed non-secret error message.
   */
  public constructor(
    code: ProviderSubscriptionAccountErrorCode,
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = 'ProviderSubscriptionAccountError';
    this.code = code;
  }
}

/** Current command attribution; background credential lifecycle keeps its own available facts. */
export interface ProviderSubscriptionAuditContext {
  readonly actor?: AuditEvent['actor'] | undefined;
  readonly authentication?: AuditEvent['authentication'] | undefined;
  readonly requestId?: string | null | undefined;
}

/** Direct provider-subscription account, Vault credential, and pi-ai runtime owner. */
export class ProviderSubscriptionAccountManager {
  /** Keeps the admitted caller through stock credential callbacks, including asynchronous login. */
  private readonly credentialAudit = new AsyncLocalStorage<ProviderSubscriptionAuditContext>();

  /** Runs one known native caller's lifecycle without attributing unrelated background work. */
  public withAuditContext<T>(audit: ProviderSubscriptionAuditContext, operation: () => T): T {
    return this.credentialAudit.run(audit, operation);
  }

  private readonly coreDb: AuthorityDataRoot;

  private readonly vaultBackend: () => VaultBackend;

  private readonly now: () => string;

  private readonly createReferenceId: () => string;

  private readonly onReferenceRevoked: (referenceId: string) => Promise<void>;

  private readonly fences = new Map<string, Promise<void>>();

  private readonly handles = new Map<string, PairHandleState>();

  /** A read projection only: replacing material invalidates the cached observation. */
  private readonly codexQuotas = new Map<string, CodexAccountQuota>();

  private codexExpiryCheck: Promise<void> | undefined;

  /**
   * Creates one manager over a Core database and dynamic Vault projection.
   *
   * @param input Core database, backend getter, required runtime revocation composition and optional deterministic seams.
   */
  public constructor(input: ProviderSubscriptionAccountManagerInput) {
    this.coreDb = input.coreDb;
    this.vaultBackend = input.vaultBackend;
    this.onReferenceRevoked = input.onReferenceRevoked;
    this.now = input.now ?? (() => new Date().toISOString());
    this.createReferenceId = input.createReferenceId ?? (() => allocateEntityId('vault'));
  }

  /**
   * Creates one strict unbound account slot.
   *
   * @param input Provider-slot identity and optional display name.
   * @param audit Current admitted command attribution, when available.
   * @returns Sanitized created account snapshot.
   * @throws ProviderSubscriptionAccountError when the pair is invalid, occupied, or inconsistent.
   */
  public async createAccount(
    input: CreateProviderSubscriptionAccountInput,
    audit?: ProviderSubscriptionAuditContext
  ): Promise<ProviderSubscriptionAccountSnapshot> {
    const pair = this.requirePair(input);

    return this.withLifecycleAudit(
      'provider_subscription.account.create',
      pair,
      () =>
        this.withPairFence(pair, async () => {
          const inspection = await this.inspectPair(pair);
          if (inspection.kind !== 'absent') {
            throw accountExistsError();
          }

          const timestamp = this.canonicalNow();
          const displayName = validateOptionalLabel(input.displayName);
          const record: ProviderSubscriptionAccountRecord = {
            accountSlotId: pair.accountSlotId,
            createdAt: timestamp,
            ...(displayName === undefined ? {} : { displayName }),
            schemaVersion: 1,
            status: 'logged_out',
            subscriptionProviderId: pair.subscriptionProviderId,
            updatedAt: timestamp,
          };

          this.writeAccount(record, true);
          return snapshot(record, 'logged_out');
        }),
      audit
    );
  }

  /**
   * Updates only one account's operator-supplied display name.
   *
   * @param pair Provider-slot identity.
   * @param input Replacement display name.
   * @param audit Current admitted command attribution, when available.
   * @returns Sanitized updated account snapshot.
   * @throws ProviderSubscriptionAccountError when the pair is absent or inconsistent.
   */
  public async updateAccount(
    pair: ProviderSubscriptionAccountPair,
    input: UpdateProviderSubscriptionAccountInput,
    audit?: ProviderSubscriptionAuditContext
  ): Promise<ProviderSubscriptionAccountSnapshot> {
    const exactPair = this.requirePair(pair);

    return this.withLifecycleAudit(
      'provider_subscription.account.update',
      exactPair,
      () =>
        this.withPairFence(exactPair, async () => {
          const inspection = this.requireExistingOrdinaryInspection(
            await this.inspectPair(exactPair)
          );
          const record = inspection.record;
          const updated: ProviderSubscriptionAccountRecord = {
            ...record,
            displayName: validateLabel(input.displayName, MAX_LABEL_BYTES),
            updatedAt: this.monotonicTimestamp(record.updatedAt),
          };

          this.writeAccount(updated);
          return this.accountSnapshot(inspection, updated);
        }),
      audit
    );
  }

  /** Updates only the three Codex controls under the existing account mutation fence. */
  public async updateCodexSettings(
    pair: ProviderSubscriptionAccountPair,
    settings: CodexSubscriptionSettings,
    audit?: ProviderSubscriptionAuditContext
  ): Promise<ProviderSubscriptionAccountSnapshot> {
    const exactPair = requireCodexPair(this.requirePair(pair));
    if (
      !isRecord(settings) ||
      !hasOnlyKeys(settings, CODEX_SETTING_KEYS) ||
      Object.values(settings).some((value) => typeof value !== 'boolean')
    )
      throw codexRequestError();
    return this.withLifecycleAudit(
      'provider_subscription.account.update',
      exactPair,
      () =>
        this.withPairFence(exactPair, async () => {
          const inspection = this.requireExistingOrdinaryInspection(
            await this.inspectPair(exactPair)
          );
          const updated = {
            ...inspection.record,
            ...settings,
            updatedAt: this.monotonicTimestamp(inspection.record.updatedAt),
          };
          this.writeAccount(updated);
          return this.accountSnapshot(inspection, updated);
        }),
      audit
    );
  }

  /** Reads current-material quota; only successful observations may be reused for one minute. */
  public async getCodexQuota(
    pair: ProviderSubscriptionAccountPair,
    signal?: AbortSignal,
    fresh = false
  ): Promise<Pick<CodexAccountQuota, 'observedAt' | 'quota'>> {
    const exactPair = requireCodexPair(this.requirePair(pair));
    signal?.throwIfAborted();
    const handle = await this.getPairHandle(exactPair);
    const version = await handle.getCredentialVersion();
    const pairState = this.handles.get(pairKey(exactPair));
    const quotaGeneration = pairState?.quotaResetGeneration;
    const observedAt = this.canonicalNow();
    /** Rechecks the existing projection at consumption time, including overlapping successful reads. */
    const cachedObservation = (): CodexAccountQuota | undefined => {
      if (fresh || version === undefined) return undefined;
      const cached = this.codexQuotas.get(pairKey(exactPair));
      if (!cached || cached.version !== version) return undefined;
      const age = Date.parse(this.canonicalNow()) - Date.parse(cached.observedAt);
      return age >= 0 && age <= 60_000 ? cached : undefined;
    };
    const cached = cachedObservation();
    if (cached) return cached;
    const quota = await readCodexQuota(
      handle.credentials,
      async () => version !== undefined && (await handle.getCredentialVersion()) === version,
      signal
    );
    if (version === undefined || (await handle.getCredentialVersion()) !== version)
      return { observedAt, quota: null };
    if (quota?.availability === 'available') {
      if (pairState?.quotaResetGeneration !== quotaGeneration)
        return cachedObservation() ?? { observedAt, quota: null };
      const observation = { version, observedAt, quota };
      this.codexQuotas.set(pairKey(exactPair), observation);
      await handle.observeQuota(version, quota.availability, true, signal);
      if (pairState?.quotaResetGeneration !== quotaGeneration)
        return cachedObservation() ?? { observedAt, quota: null };
    }
    // A failed overlapping read cannot erase another call's fresh full-window proof.
    return quota === null ? (cachedObservation() ?? { observedAt, quota }) : { observedAt, quota };
  }

  /** A failed or stale quota read never establishes a credits-off refusal. */
  public async codexInferenceAllowed(
    pair: ProviderSubscriptionAccountPair,
    signal?: AbortSignal
  ): Promise<boolean> {
    if (pair.subscriptionProviderId !== 'openai-codex') return true;
    const exactPair = this.requirePair(pair);
    const useCredits = await this.withPairFence(
      exactPair,
      async () =>
        this.requireExistingOrdinaryInspection(await this.inspectPair(exactPair)).record
          .codexUseCredits
    );
    if (useCredits === true) return true;
    const { quota } = await this.getCodexQuota(exactPair, signal);
    return (
      quota?.availability !== 'available' ||
      !quota.windows.some((window) => window.usedPercent >= 100)
    );
  }

  /** Consumes one exact reset identity; Audit survives unknown transport results and restart. */
  public async useCodexReset(
    pair: ProviderSubscriptionAccountPair,
    redeemRequestId: string,
    options: {
      readonly signal?: AbortSignal | undefined;
      readonly trigger?: 'manual' | 'weekly' | 'expiring';
      /** Failed inference material, checked while holding this same effect fence. */
      readonly expectedVersion?: string;
    } = {}
  ): Promise<CodexAccountResetResult> {
    const exactPair = requireCodexPair(this.requirePair(pair));
    if (!UUID_V4_PATTERN.test(redeemRequestId)) throw codexRequestError();
    return this.withPairFence(exactPair, async () => {
      options.signal?.throwIfAborted();
      const inspection = this.requireExistingOrdinaryInspection(await this.inspectPair(exactPair));
      if (inspection.kind !== 'live') throw providerUnavailableError();
      if (
        options.expectedVersion !== undefined &&
        options.expectedVersion !==
          `${inspection.entry.referenceId}:${inspection.entry.currentVersion}`
      )
        throw providerUnavailableError();
      const record = inspection.record;
      // Valid slot IDs contain underscores; use literal SQL prefix/suffix comparisons, not LIKE.
      const prefix = codexResetResourcePrefix(exactPair);
      const accountResource = `provider-subscription:${exactPair.subscriptionProviderId}:${exactPair.accountSlotId}`;
      const auditCheck = await checkCodexResetAuditOffMain(this.coreDb.dataRoot, {
        redeemRequestId,
        resetResourcePrefix: prefix,
        accountResource,
      });
      const prior = (auditCheck.prior ?? undefined) as CodexResetAuditRow | undefined;
      if (prior && !prior.resource.startsWith(prefix)) throw codexRequestError();
      if (prior && prior.outcome !== 'unknown') return resetAuditResult(exactPair, prior);
      if (prior && auditCheck.replaced) throw resetConflictError();
      if (auditCheck.pendingRequestId && auditCheck.pendingRequestId !== redeemRequestId)
        throw resetConflictError();
      const credential = await this.resolveCredential(inspection.entry.referenceId);
      if (typeof credential.accountId !== 'string' || !credential.accountId)
        throw providerUnavailableError();
      const presented: CodexPresentedCredential = {
        type: 'oauth',
        access: credential.access,
        accountId: credential.accountId,
      };
      const trigger = options.trigger ?? 'manual';
      let resource = prior?.resource;
      if (!resource) {
        // This bounded read uses the credential already protected by the pair fence, not a reentrant handle.
        const quota = await readCodexQuota(
          { read: async () => credential },
          undefined,
          options.signal
        );
        if (quota?.availability !== 'available') throw providerUnavailableError();
        const weekly = quota.windows.find(
          (window) => window.limitWindowSeconds === 604_800 && window.usedPercent >= 100
        );
        if (trigger === 'weekly') {
          if (record.codexAutoUseWeeklyReset === false || !weekly)
            return { ...exactPair, redeemRequestId, outcome: 'no_credit' };
          const suffix = `:${encodeURIComponent(weekly.resetsAt)}`;
          const weeklyCheck = await checkCodexResetAuditOffMain(this.coreDb.dataRoot, {
            redeemRequestId,
            resetResourcePrefix: prefix,
            accountResource,
            weeklyWindowSuffix: suffix,
          });
          if (weeklyCheck.previousWindowExists)
            return { ...exactPair, redeemRequestId, outcome: 'no_credit' };
        }
        const credits = [...(quota.resetCredits?.available ?? [])].sort(
          (a, b) =>
            (a.expiresAt === null ? Infinity : Date.parse(a.expiresAt)) -
            (b.expiresAt === null ? Infinity : Date.parse(b.expiresAt))
        );
        const credit = credits[0];
        if (
          trigger === 'expiring' &&
          (record.codexAutoUseExpiringReset === false ||
            !credit?.expiresAt ||
            Date.parse(credit.expiresAt) < Date.parse(this.canonicalNow()) ||
            Date.parse(credit.expiresAt) - Date.parse(this.canonicalNow()) > 30 * 60_000 ||
            !quota.windows.some((window) => window.usedPercent > 0))
        )
          return { ...exactPair, redeemRequestId, outcome: 'no_credit' };
        if (!credit) {
          const absent = { ...exactPair, redeemRequestId, outcome: 'no_credit' as const };
          await this.recordCodexReset(`${prefix}:`, redeemRequestId, trigger, absent);
          return absent;
        }
        resource = `${prefix}${encodeURIComponent(credit.id)}:${trigger === 'weekly' ? encodeURIComponent(weekly!.resetsAt) : ''}`;
        await this.recordCodexReset(resource, redeemRequestId, trigger);
      }
      options.signal?.throwIfAborted();
      const creditId = decodeURIComponent(resource.slice(prefix.length).split(':')[0]!);
      const result = await consumeCodexReset(
        presented,
        { creditId, redeemRequestId },
        options.signal
      );
      if (result.outcome === 'reset') {
        // Invalidate at confirmation while the effect fence is held, including in-flight reads.
        const pairState = this.handles.get(pairKey(exactPair));
        if (pairState) pairState.quotaResetGeneration += 1;
        this.codexQuotas.delete(pairKey(exactPair));
      }
      const outcome: CodexAccountResetResult = {
        ...exactPair,
        redeemRequestId,
        creditId,
        ...result,
      };
      // Preserve the original trigger even if a human repeats an automatic request's exact identity.
      const originalTrigger = prior
        ? (prior.action.slice('provider_subscription.reset.'.length) as typeof trigger)
        : trigger;
      await this.recordCodexReset(resource, redeemRequestId, originalTrigger, outcome);
      return outcome;
    });
  }

  /** Runs only after the Gateway has exhausted its eligible failover targets. */
  public async tryWeeklyCodexReset(
    pair: ProviderSubscriptionAccountPair,
    signal: AbortSignal | undefined,
    expectedVersion: string
  ): Promise<boolean> {
    if (pair.subscriptionProviderId !== 'openai-codex') return false;
    const account = await this.getStatus(pair);
    if (account.codexAutoUseWeeklyReset === false) return false;
    try {
      const result = await this.useCodexReset(pair, randomUUID(), {
        signal,
        trigger: 'weekly',
        expectedVersion,
      });
      return result.outcome === 'reset';
    } catch (error) {
      if (
        error instanceof ProviderSubscriptionAccountError &&
        [
          'provider_subscription_provider_unavailable',
          'provider_subscription_reset_conflict',
        ].includes(error.code)
      )
        return false;
      throw error;
    }
  }

  /** One enabled-account expiry pass; concurrent passes do not queue duplicate background spends. */
  public async checkExpiringCodexResets(signal?: AbortSignal): Promise<void> {
    if (this.codexExpiryCheck) return this.codexExpiryCheck;
    const pass = (async () => {
      for (const accountSlotId of this.listAccountSlots('openai-codex')) {
        if (signal?.aborted) return;
        try {
          const account = await this.getStatus({
            subscriptionProviderId: 'openai-codex',
            accountSlotId,
          });
          if (account.codexAutoUseExpiringReset === false || account.status !== 'logged_in')
            continue;
          await this.useCodexReset(account, randomUUID(), { signal, trigger: 'expiring' });
        } catch {
          /* A failed or unknown account check cannot spend again or affect another account. */
        }
      }
    })();
    this.codexExpiryCheck = pass;
    try {
      await pass;
    } finally {
      this.codexExpiryCheck = undefined;
    }
  }

  /** Records non-secret exact reset identity and awaits its native Server Audit acknowledgement. */
  private async recordCodexReset(
    resource: string,
    redeemRequestId: string,
    trigger: 'manual' | 'weekly' | 'expiring',
    result?: CodexAccountResetResult
  ): Promise<void> {
    const timestamp = new Date(this.canonicalNow());
    const storedAudit = this.credentialAudit.getStore();
    await recordVaultAuditEvent({
      ...(storedAudit?.actor !== undefined ? { actor: storedAudit.actor } : {}),
      ...(storedAudit?.authentication !== undefined
        ? { authentication: storedAudit.authentication }
        : {}),
      coreDb: this.coreDb,
      requestId: redeemRequestId,
      resource,
      action: `provider_subscription.reset.${trigger}`,
      category: 'system',
      outcome: result && result.outcome !== 'unknown' ? 'succeeded' : 'unknown',
      errorCode: result
        ? `codex_reset_${result.outcome}${result.windowsReset === true ? '_windows_reset' : result.windowsReset === false ? '_windows_not_reset' : ''}`
        : null,
      summary: result
        ? 'Codex banked reset outcome observed.'
        : 'Codex banked reset requested; outcome unknown.',
      occurredAt: timestamp,
      now: timestamp,
    });
  }

  /**
   * Cancels pending login and deletes metadata after exact credential revocation.
   *
   * @param pair Provider-slot identity; configured references do not prevent removal.
   * @param audit Current admitted command attribution, when available.
   * @returns Promise settled after account metadata is absent.
   * @throws ProviderSubscriptionAccountError when the pair is absent or inconsistent.
   */
  public async deleteAccount(
    pair: ProviderSubscriptionAccountPair,
    audit?: ProviderSubscriptionAuditContext
  ): Promise<void> {
    const exactPair = this.requirePair(pair);
    await this.withLifecycleAudit(
      'provider_subscription.account.delete',
      exactPair,
      async () => {
        // Settlement must run outside the mutation fence because login completion also takes it.
        let settledLogin: PairLoginState | null = null;
        for (;;) {
          const pendingLogin = await this.withPairFence(exactPair, async () => {
            let inspection = await this.inspectPair(exactPair, true);
            if (inspection.kind === 'absent') throw accountNotFoundError();
            const state = this.handles.get(pairKey(exactPair));
            if (state?.login) {
              if (state.login !== settledLogin) {
                state.login.settling = true;
                return state.login;
              }
              state.login = null;
              state.loginError = null;
            }
            if (inspection.kind !== 'unbound') {
              await this.removeCredential(exactPair, inspection, true);
              inspection = await this.inspectPair(exactPair);
            }
            if (inspection.kind !== 'unbound') throw persistenceError();
            this.removeAccount(inspection.record);
            this.invalidateHandle(exactPair);
            return null;
          });
          if (pendingLogin === null) return;
          pendingLogin.controller.abort();
          await pendingLogin.task;
          settledLogin = pendingLogin;
        }
      },
      audit
    );
  }

  /**
   * Lists all valid accounts for one provider without resolving credential material.
   *
   * @param subscriptionProviderId Supported subscription provider.
   * @returns Account snapshots ordered by account slot id.
   * @throws ProviderSubscriptionAccountError when any provider pair is inconsistent.
   */
  public async listAccounts(
    subscriptionProviderId: SubscriptionProviderId
  ): Promise<ProviderSubscriptionAccountSnapshot[]> {
    try {
      const providerId = requireProvider(subscriptionProviderId);
      const inventory = this.listInventory();
      const records = this.readProviderRecords(providerId);
      const recordsBySlot = new Map(records.map((record) => [record.accountSlotId, record]));
      const slots = new Set(recordsBySlot.keys());

      for (const entry of inventory) {
        const pair = entry.providerSubscriptionAccount;
        if (!pair || pair.subscriptionProviderId !== providerId) {
          continue;
        }
        if (!ProviderSubscriptionAccountSlotIdSchema.safeParse(pair.accountSlotId).success) {
          throw persistenceError();
        }
        slots.add(pair.accountSlotId);
      }

      const accounts: ProviderSubscriptionAccountSnapshot[] = [];
      for (const accountSlotId of [...slots].sort()) {
        const pair = { accountSlotId, subscriptionProviderId: providerId };
        const inspection = await this.classifyPair(
          pair,
          recordsBySlot.get(accountSlotId) ?? null,
          inventory
        );
        if (inspection.kind === 'current-tombstone' || inspection.kind === 'missing-material') {
          throw persistenceError();
        }
        if (inspection.kind !== 'absent') accounts.push(this.accountSnapshot(inspection));
      }

      return accounts;
    } catch (error) {
      throw normalizeAccountError(error);
    }
  }

  /**
   * Checks current Gateway supply using only non-secret pair metadata and backend health.
   *
   * @param pair Exact subscription account selected by the Provider profile.
   * @returns Fixed member-local reason, or null for a live pair on an available backend.
   * @throws When the supplied pair identity is invalid; account reads retain their strict integrity errors.
   */
  public gatewayUnavailableReason(pair: ProviderSubscriptionAccountPair): string | null {
    const exactPair = this.requirePair(pair);
    try {
      if (this.currentBackend().health().state !== 'available')
        return 'subscription_vault_unavailable';
      const record = this.readAccount(exactPair);
      const entries = this.listInventory().filter((entry) =>
        samePair(entry.providerSubscriptionAccount, exactPair)
      );
      const live = entries.filter((entry) => !entry.revoked);
      if (!record) {
        if (live.length > 0) throw persistenceError();
        return 'subscription_account_absent';
      }
      if (!record.vaultReferenceId) {
        if (live.length > 0) throw persistenceError();
        return 'subscription_account_logged_out';
      }
      const currentLive = live.filter((entry) => entry.referenceId === record.vaultReferenceId);
      if (currentLive.length !== 1 || live.length !== 1) throw persistenceError();
      return null;
    } catch (error) {
      const normalized = normalizeAccountError(error);
      if (
        normalized.code === 'provider_subscription_vault_locked' ||
        normalized.code === 'provider_subscription_vault_unavailable'
      ) {
        return 'subscription_vault_unavailable';
      }
      return 'subscription_account_integrity_unavailable';
    }
  }

  /**
   * Observes current Gateway subscription supply asynchronously off Main and returns a pure
   * in-memory snapshot for model-catalog, transcription, and setup projections.
   */
  public async observeGatewaySupplyAsync(
    pairs: readonly ProviderSubscriptionAccountPair[]
  ): Promise<Pick<ProviderSubscriptionAccountManager, 'gatewayUnavailableReason'>> {
    const reasons = new Map<string, string | null>();
    const uniquePairs = new Map<string, ProviderSubscriptionAccountPair>();
    for (const pair of pairs) {
      const exactPair = this.requirePair(pair);
      uniquePairs.set(`${exactPair.subscriptionProviderId}:${exactPair.accountSlotId}`, exactPair);
    }
    if (uniquePairs.size > 0) {
      let backendAvailable = false;
      let inventory: VaultReferenceInventoryEntry[] | null = null;
      let inventoryFailureReason: string | null = null;
      try {
        const backend = this.currentBackend();
        if (backend.health().state !== 'available') {
          inventoryFailureReason = 'subscription_vault_unavailable';
        } else {
          backendAvailable = true;
          inventory = await this.listInventoryAsync();
        }
      } catch (error) {
        const normalized = normalizeAccountError(error);
        inventoryFailureReason =
          normalized.code === 'provider_subscription_vault_locked' ||
          normalized.code === 'provider_subscription_vault_unavailable'
            ? 'subscription_vault_unavailable'
            : 'subscription_account_integrity_unavailable';
      }

      for (const [key, exactPair] of uniquePairs) {
        if (!backendAvailable || !inventory) {
          reasons.set(key, inventoryFailureReason ?? 'subscription_vault_unavailable');
          continue;
        }
        try {
          const record = await this.readAccountAsync(exactPair);
          const entries = inventory.filter((entry) =>
            samePair(entry.providerSubscriptionAccount, exactPair)
          );
          const live = entries.filter((entry) => !entry.revoked);
          if (!record) {
            if (live.length > 0) throw persistenceError();
            reasons.set(key, 'subscription_account_absent');
            continue;
          }
          if (!record.vaultReferenceId) {
            if (live.length > 0) throw persistenceError();
            reasons.set(key, 'subscription_account_logged_out');
            continue;
          }
          const currentLive = live.filter((entry) => entry.referenceId === record.vaultReferenceId);
          if (currentLive.length !== 1 || live.length !== 1) throw persistenceError();
          reasons.set(key, null);
        } catch (error) {
          const normalized = normalizeAccountError(error);
          reasons.set(
            key,
            normalized.code === 'provider_subscription_vault_locked' ||
              normalized.code === 'provider_subscription_vault_unavailable'
              ? 'subscription_vault_unavailable'
              : 'subscription_account_integrity_unavailable'
          );
        }
      }
    }
    return {
      gatewayUnavailableReason: (pair) => {
        const exactPair = this.requirePair(pair);
        const key = `${exactPair.subscriptionProviderId}:${exactPair.accountSlotId}`;
        return reasons.has(key)
          ? (reasons.get(key) ?? null)
          : 'subscription_account_integrity_unavailable';
      },
    };
  }

  /**
   * Returns the cached provider-only pi-ai runtime for one valid account pair.
   *
   * @param pair Provider-slot identity.
   * @returns Pair-scoped credential store and stock Models runtime.
   * @throws ProviderSubscriptionAccountError when the account is absent or inconsistent.
   */
  public async getPairHandle(
    pair: ProviderSubscriptionAccountPair
  ): Promise<ProviderSubscriptionPairHandle> {
    const exactPair = this.requirePair(pair);

    return this.withPairFence(exactPair, async () => this.pairHandleInsideFence(exactPair))
      .then((state) => state.handle)
      .catch((error) => {
        throw normalizeAccountError(error);
      });
  }

  /** Check emptiness under the same pair fence that commits the first Vault version. */
  public async importXaiLogin(accountSlotId: string, credential: OAuthCredential): Promise<void> {
    const pair = this.requirePair({ subscriptionProviderId: 'xai', accountSlotId });
    const state = await this.withPairFence(pair, async () => this.pairHandleInsideFence(pair));
    await state.handle.credentials.modify('xai', async (current) => {
      if (current) throw accountExistsError();
      if (state.login) throw loginActiveError();
      state.loginError = null;
      return credential;
    });
  }

  /**
   * Starts one stock-provider device-code login for an exact account pair.
   *
   * @param pair Provider-slot identity.
   * @returns Pending account snapshot after the first accepted device code.
   * @throws ProviderSubscriptionAccountError when the account, provider, or login is unavailable.
   */
  public async startLogin(
    pair: ProviderSubscriptionAccountPair
  ): Promise<ProviderSubscriptionAccountLifecycleSnapshot> {
    const exactPair = this.requirePair(pair);

    const admitted = await this.withPairFence(exactPair, async () => {
      const account = await this.reconcileAccountInsideFence(exactPair);
      const state = this.pairHandleInsideFence(exactPair);
      if (state.login) {
        throw loginActiveError();
      }
      const oauth = state.handle.models.getProvider(exactPair.subscriptionProviderId)?.auth.oauth;
      if (!oauth) {
        throw providerUnavailableError();
      }

      let resolveAccepted!: (snapshot: ProviderSubscriptionAccountLifecycleSnapshot) => void;
      let rejectAccepted!: (error: ProviderSubscriptionAccountError) => void;
      const accepted = new Promise<ProviderSubscriptionAccountLifecycleSnapshot>(
        (resolve, reject) => {
          resolveAccepted = resolve;
          rejectAccepted = reject;
        }
      );
      const login: PairLoginState = {
        controller: new AbortController(),
        interaction: null,
        interactionId: randomUUID(),
        rejectAccepted,
        resolveAccepted,
        settling: false,
        task: Promise.resolve(),
      };
      state.login = login;
      state.loginError = null;

      const interaction: ProviderAuthInteraction = {
        notify: (event) => {
          if (
            event.type !== 'device_code' ||
            state.login !== login ||
            login.settling ||
            login.interaction
          ) {
            return;
          }
          login.interaction = {
            interactionId: login.interactionId,
            mode: 'device_code',
            userCode: event.userCode,
            verificationUrl: event.verificationUri,
            ...(event.expiresInSeconds === undefined
              ? {}
              : {
                  expiresAt: new Date(
                    new Date(this.canonicalNow()).getTime() + event.expiresInSeconds * 1_000
                  ).toISOString(),
                }),
          };
          login.resolveAccepted({
            ...account,
            interaction: login.interaction,
            status: 'pending',
          });
        },
        prompt: async (prompt) => {
          if (prompt.type === 'select') {
            return 'device_code';
          }
          throw new Error('Unsupported provider login prompt.');
        },
        signal: login.controller.signal,
      };

      login.task = Promise.resolve()
        .then(() => oauth.login(interaction))
        .then(async (credential) => {
          if (!login.interaction) {
            await this.clearPreAcceptLogin(exactPair, state, login);
            return;
          }
          await state.handle.credentials.modify(exactPair.subscriptionProviderId, async () =>
            state.active && state.login === login && !login.settling ? credential : undefined
          );
          await this.withPairFence(exactPair, async () => {
            if (state.login === login && !login.settling) {
              state.login = null;
              state.loginError = null;
            }
          });
        })
        .catch(async () => {
          if (!login.interaction) {
            await this.clearPreAcceptLogin(exactPair, state, login);
            return;
          }
          await this.withPairFence(exactPair, async () => {
            if (state.login === login && !login.settling) {
              state.login = null;
              state.loginError = 'Provider subscription login failed.';
            }
          });
        });

      return { accepted };
    }).catch((error) => {
      throw normalizeAccountError(error);
    });

    return admitted.accepted.catch((error) => {
      throw normalizeAccountError(error);
    });
  }

  /**
   * Cancels and settles the exact active login interaction.
   *
   * @param pair Provider-slot identity.
   * @param interactionId Exact active process-local interaction identifier.
   * @returns Sanitized account status after provider settlement.
   * @throws ProviderSubscriptionAccountError when no matching interaction is active.
   */
  public async cancelLogin(
    pair: ProviderSubscriptionAccountPair,
    interactionId: string
  ): Promise<ProviderSubscriptionAccountLifecycleSnapshot> {
    const exactPair = this.requirePair(pair);
    const admitted = await this.withPairFence(exactPair, async () => {
      this.requireExistingOrdinaryInspection(await this.inspectPair(exactPair));
      const state = this.pairHandleInsideFence(exactPair);
      const login = state.login;
      if (!login) {
        throw loginNotActiveError();
      }
      if (login.interactionId !== interactionId) {
        throw loginInteractionMismatchError();
      }
      login.settling = true;
      return { login, state };
    }).catch((error) => {
      throw normalizeAccountError(error);
    });

    admitted.login.controller.abort();
    await admitted.login.task;
    return this.withPairFence(exactPair, async () => {
      if (admitted.state.login === admitted.login) {
        admitted.state.login = null;
        admitted.state.loginError = null;
      }
      return this.reconcileAccountInsideFence(exactPair);
    }).catch((error) => {
      throw normalizeAccountError(error);
    });
  }

  /**
   * Returns durable account status plus manager-owned process-local login state.
   *
   * @param pair Provider-slot identity.
   * @returns Sanitized account and optional interaction snapshot.
   * @throws ProviderSubscriptionAccountError when the pair is absent or inconsistent.
   */
  public async getStatus(
    pair: ProviderSubscriptionAccountPair
  ): Promise<ProviderSubscriptionAccountLifecycleSnapshot> {
    const exactPair = this.requirePair(pair);

    return this.withLifecycleAudit('provider_subscription.reconcile', exactPair, () =>
      this.withPairFence(exactPair, async () => {
        let account: ProviderSubscriptionAccountSnapshot;
        try {
          account = await this.reconcileAccountInsideFence(exactPair);
        } catch (error) {
          const failure = normalizeAccountError(error);
          if (
            failure.code !== 'provider_subscription_vault_locked' &&
            failure.code !== 'provider_subscription_vault_unavailable'
          ) {
            throw failure;
          }
          // Unavailable dependencies cannot attest a credential or change durable account state.
          const record = this.readAccount(exactPair);
          if (!record) throw failure;
          return {
            ...snapshot(record, 'logged_out'),
            status: 'unavailable' as const,
            message: failure.message,
          };
        }
        const state = this.pairHandleInsideFence(exactPair);
        if (state.login?.interaction) {
          const { message: _message, ...pending } = account;
          return {
            ...pending,
            interaction: state.login.interaction,
            status: 'pending' as const,
          };
        }
        if (state.loginError) {
          return {
            ...account,
            message: state.loginError,
            status: 'error' as const,
          };
        }
        return account;
      })
    );
  }

  /**
   * Settles active login, revokes unpublished residue directly, and uses Models for ordinary logout.
   *
   * @param pair Provider-slot identity.
   * @returns Sanitized logged-out account status.
   * @throws ProviderSubscriptionAccountError when the pair is absent or logout fails.
   */
  public async logout(
    pair: ProviderSubscriptionAccountPair
  ): Promise<ProviderSubscriptionAccountLifecycleSnapshot> {
    const exactPair = this.requirePair(pair);
    const admitted = await this.withPairFence(exactPair, async () => {
      const inspection = await this.inspectPair(exactPair, true);
      if (inspection.kind === 'absent') {
        throw accountNotFoundError();
      }
      const state = this.pairHandleInsideFence(exactPair);
      if (state.login) {
        state.login.settling = true;
      }
      return { login: state.login, state };
    }).catch((error) => {
      throw normalizeAccountError(error);
    });

    admitted.login?.controller.abort();
    if (admitted.login) {
      await admitted.login.task;
    }
    try {
      const recovered = await this.withPairFence(exactPair, async () => {
        this.requireActiveHandle(admitted.state);
        if (admitted.state.login && admitted.state.login !== admitted.login) {
          throw persistenceError();
        }
        const inspection = await this.inspectPair(exactPair, true);
        if (inspection.kind === 'absent') throw accountNotFoundError();
        if (inspection.kind === 'live' || inspection.kind === 'unbound') return undefined;

        // The SDK reads live credentials on logout. Recovery only needs inventory and revocation.
        await this.removeCredential(exactPair, inspection, true);
        admitted.state.login = null;
        admitted.state.loginError = null;
        return this.reconcileAccountInsideFence(exactPair);
      });
      if (recovered) return recovered;

      await admitted.state.handle.models.logout(exactPair.subscriptionProviderId);
      return await this.withPairFence(exactPair, async () => {
        if (admitted.state.login === admitted.login) {
          admitted.state.login = null;
        }
        admitted.state.loginError = null;
        return this.reconcileAccountInsideFence(exactPair);
      });
    } catch (error) {
      throw normalizeAccountError(error);
    }
  }

  /**
   * Reconciles one account's permitted Core version and sanitized status projections.
   *
   * @param pair Provider-slot identity.
   * @returns Sanitized reconciled account snapshot.
   * @throws ProviderSubscriptionAccountError when the account is absent or inconsistent.
   */
  public async reconcileAccount(
    pair: ProviderSubscriptionAccountPair
  ): Promise<ProviderSubscriptionAccountSnapshot> {
    return this.reconcileAccountWithAudit(this.requirePair(pair), false);
  }

  /**
   * Reconciles every valid account after a whole-inventory failed-closed preflight.
   *
   * @returns Sanitized snapshots ordered by provider and slot.
   * @throws ProviderSubscriptionAccountError when any account authority is inconsistent.
   */
  public async reconcileAll(): Promise<ProviderSubscriptionAccountSnapshot[]> {
    const pairs: ProviderSubscriptionAccountPair[] = [];

    for (const providerId of SubscriptionProviderIdSchema.options) {
      const accounts = await this.listAccounts(providerId);
      pairs.push(
        ...accounts.map(({ accountSlotId, subscriptionProviderId }) => ({
          accountSlotId,
          subscriptionProviderId,
        }))
      );
    }

    const reconciled: ProviderSubscriptionAccountSnapshot[] = [];
    for (const pair of pairs) {
      reconciled.push(await this.reconcileAccountWithAudit(pair, true));
    }
    return reconciled;
  }

  /**
   * Returns or creates the one pair handle while its mutation fence is held.
   *
   * @param pair Exact provider-slot identity.
   * @returns Existing active handle state.
   * @throws ProviderSubscriptionAccountError when the account is absent.
   */
  private pairHandleInsideFence(pair: ProviderSubscriptionAccountPair): PairHandleState {
    if (!this.readAccount(pair)) {
      throw accountNotFoundError();
    }
    const key = pairKey(pair);
    const cached = this.handles.get(key);
    if (cached?.active) {
      return cached;
    }

    const state = this.createPairHandle(pair);
    this.handles.set(key, state);
    return state;
  }

  /**
   * Clears one provider login that terminated before publishing a device code.
   *
   * @param pair Exact provider-slot identity.
   * @param state Existing pair handle state.
   * @param login Exact pre-accept login.
   */
  private async clearPreAcceptLogin(
    pair: ProviderSubscriptionAccountPair,
    state: PairHandleState,
    login: PairLoginState
  ): Promise<void> {
    await this.withPairFence(pair, async () => {
      if (state.login === login && !login.settling) {
        state.login = null;
      }
    });
    login.rejectAccepted(providerUnavailableError());
  }

  /**
   * Creates one cached handle state with a constrained store and no ambient auth.
   *
   * @param pair Provider-slot identity.
   * @returns Mutable internal handle state.
   */
  private createPairHandle(pair: ProviderSubscriptionAccountPair): PairHandleState {
    const state = {
      active: true,
      login: null,
      loginError: null,
      removalPending: 0,
      quotaResetGeneration: 0,
    } as PairHandleState;
    const credentials: CredentialStore = {
      delete: (providerId) => {
        this.requireHandleProvider(state, pair, providerId);
        state.removalPending += 1;
        return this.withPairFence(pair, async () => {
          this.requireActiveHandle(state);
          const inspection = await this.inspectPair(pair, true);
          if (
            inspection.kind === 'absent' ||
            inspection.kind === 'unpublished' ||
            inspection.kind === 'missing-material'
          ) {
            throw persistenceError();
          }
          if (inspection.kind === 'unbound') {
            return;
          }
          await this.withLifecycleAudit(
            'provider_subscription.credential.revoke',
            pair,
            async () => {
              await this.readLiveCredentialForRemoval(inspection);
              await this.removeCredential(pair, inspection, false);
            }
          );
        })
          .catch((error) => {
            throw normalizeCredentialOperationError(error);
          })
          .finally(() => {
            state.removalPending -= 1;
          });
      },
      list: async () => {
        try {
          this.requireActiveHandle(state);
          const record = this.readAccount(pair);
          const inventory = this.listInventory();
          const inspection = await this.classifyPair(pair, record, inventory);
          if (inspection.kind !== 'live' && inspection.kind !== 'unbound') {
            throw persistenceError();
          }
          const inspected = new Set([pairKey(pair)]);
          for (const entry of inventory) {
            const candidate = entry.providerSubscriptionAccount;
            if (candidate && !inspected.has(pairKey(candidate))) {
              inspected.add(pairKey(candidate));
              const candidateInspection = await this.classifyPair(
                candidate,
                this.readAccount(candidate),
                inventory
              );
              if (candidateInspection.kind === 'current-tombstone') {
                throw persistenceError();
              }
            }
          }
          return inspection.kind === 'live'
            ? [{ providerId: pair.subscriptionProviderId, type: 'oauth' as const }]
            : [];
        } catch (error) {
          throw normalizeCredentialOperationError(error);
        }
      },
      modify: (providerId, update) => {
        this.requireHandleProvider(state, pair, providerId);
        const blockedByRemoval = state.removalPending > 0;
        return this.withPairFence(pair, async () => {
          this.requireActiveHandle(state);
          if (blockedByRemoval) {
            throw persistenceError();
          }

          const inspection = this.requireExistingOrdinaryInspection(await this.inspectPair(pair));
          const current =
            inspection.kind === 'live'
              ? versionedCredential(
                  await this.resolveCredential(inspection.entry.referenceId),
                  inspection.entry
                )
              : undefined;
          let replacement: Awaited<ReturnType<typeof update>>;
          try {
            replacement = await update(current);
          } catch (error) {
            await this.recordRefreshFailure(pair, inspection, state, classifyRefreshFailure(error));
            throw new CredentialUpdaterFailure(error);
          }
          if (replacement === undefined) {
            return current;
          }
          const credential = requireOAuthCredential(replacement);

          if (inspection.kind === 'live') {
            return this.withLifecycleAudit(
              'provider_subscription.credential.rotate',
              pair,
              async () => {
                const entry = this.currentBackend().rotate({
                  material: serializeOAuthCredential(credential),
                  referenceId: inspection.entry.referenceId,
                });
                if (
                  entry.referenceId !== inspection.entry.referenceId ||
                  entry.currentVersion !== inspection.entry.currentVersion + 1 ||
                  entry.revoked ||
                  !samePair(entry.providerSubscriptionAccount, pair)
                ) {
                  throw persistenceError();
                }
                state.observation = undefined;
                try {
                  await this.advanceCoreVersion(inspection.coreReference, entry.currentVersion);
                  this.writeLoggedInProjection(inspection.record);
                } catch (cause) {
                  throw new ProviderSubscriptionAccountError(
                    'provider_subscription_projection_failed',
                    'Provider subscription projection failed.',
                    { cause }
                  );
                }
                return versionedCredential(credential, entry);
              }
            );
          }

          return this.withLifecycleAudit(
            'provider_subscription.credential.store',
            pair,
            async () => {
              const referenceId = this.createReferenceId();
              if (!isEntityId('vault', referenceId))
                throw new Error(
                  'Provider subscription requires a canonical Vault reference identity.'
                );
              if (!VAULT_REFERENCE_ID_PATTERN.test(referenceId)) {
                throw persistenceError();
              }

              const created = await createVaultReferenceWithInsertEvidence(this.coreDb, {
                backendKind: 'encrypted-file',
                backendLocator: `encrypted-file://server/vault/${referenceId}`,
                displayName: VAULT_REFERENCE_DISPLAY_NAME,
                now: this.now,
                ownerScope: 'server',
                referenceId,
                secretKind: VAULT_REFERENCE_SECRET_KIND,
              });
              if (!created.inserted || !isExactCoreReference(created.reference, referenceId)) {
                throw persistenceError();
              }
              if (this.listInventory().some((candidate) => candidate.referenceId === referenceId)) {
                throw persistenceError();
              }

              const entry = this.currentBackend().store({
                material: serializeOAuthCredential(credential),
                metadata: {
                  ownerScope: 'server',
                  providerSubscriptionAccount: pair,
                },
                referenceId,
              });
              if (entry.revoked || !isExactInitialEntry(entry, referenceId, pair)) {
                throw persistenceError();
              }
              try {
                this.writeLoggedInProjection({
                  ...inspection.record,
                  vaultReferenceId: referenceId,
                });
              } catch (cause) {
                throw new ProviderSubscriptionAccountError(
                  'provider_subscription_projection_failed',
                  'Provider subscription projection failed.',
                  { cause }
                );
              }
              return versionedCredential(credential, entry);
            }
          );
        }).catch((error) => {
          throw normalizeCredentialOperationError(error);
        });
      },
      read: (providerId) => {
        this.requireHandleProvider(state, pair, providerId);
        return this.withPairFence(pair, async () => {
          this.requireActiveHandle(state);
          const inspection = this.requireExistingOrdinaryInspection(await this.inspectPair(pair));
          return inspection.kind === 'live'
            ? versionedCredential(
                await this.resolveCredential(inspection.entry.referenceId),
                inspection.entry
              )
            : undefined;
        }).catch((error) => {
          throw normalizeCredentialOperationError(error);
        });
      },
    };
    const models = createModels({
      authContext: {
        env: async () => undefined,
        fileExists: async () => false,
      },
      credentials,
    });

    const provider =
      pair.subscriptionProviderId === 'openai-codex' ? openaiCodexProvider() : xaiProvider();
    const oauth = provider.auth.oauth!;
    models.setProvider({
      ...provider,
      auth: {
        ...provider.auth,
        oauth: {
          ...oauth,
          // Capture the credential consumed by stock derivation, including a refresh's post-write version.
          // Sampling current inventory after derivation would misattribute identical-byte replacements.
          toAuth: async (credential) => {
            const derived = await oauth.toAuth(credential);
            const version = (credential as OAuthCredential & { [credentialVersion]?: string })[
              credentialVersion
            ];
            if (!version || typeof derived.apiKey !== 'string' || !derived.apiKey) return derived;
            const auth = { ...derived, apiKey: derived.apiKey };
            const presented: SubscriptionInferenceAuth = {
              version,
              auth,
              ...(pair.subscriptionProviderId === 'openai-codex' &&
              typeof credential.accountId === 'string' &&
              credential.accountId
                ? {
                    codex: {
                      type: 'oauth',
                      access: credential.access,
                      accountId: credential.accountId,
                    },
                  }
                : {}),
            };
            return Object.defineProperty(auth, presentedInferenceAuth, { value: presented });
          },
        },
      },
    });
    /** Reads material identity under the existing fence and drops superseded observations. */
    const currentVersion = async (): Promise<string | undefined> => {
      this.requireActiveHandle(state);
      const inspection = this.requireExistingOrdinaryInspection(await this.inspectPair(pair));
      const version =
        inspection.kind === 'live'
          ? `${inspection.entry.referenceId}:${inspection.entry.currentVersion}`
          : undefined;
      if (state.observation && state.observation.version !== version) state.observation = undefined;
      return version;
    };
    state.handle = {
      credentials,
      models,
      getCredentialVersion: async () => {
        try {
          return await this.withPairFence(pair, async () => currentVersion());
        } catch {
          return undefined;
        }
      },
      resolveInferenceAuth: async (signal) => {
        // Stock resolution failures belong to the attempt; never turn them into a second resolution.
        const resolved = await models.getAuth(
          pair.subscriptionProviderId,
          signal ? { signal } : undefined
        );
        if (!resolved) return undefined;
        try {
          const presented = await this.withPairFence(pair, async () => {
            const proof = (
              resolved.auth as AuthResult['auth'] & {
                [presentedInferenceAuth]?: SubscriptionInferenceAuth;
              }
            )[presentedInferenceAuth];
            if (!proof || (await currentVersion()) !== proof.version) return undefined;
            const inspection = await this.inspectPair(pair);
            if (inspection.kind !== 'live') return undefined;
            const credential = await this.resolveCredential(inspection.entry.referenceId);
            if (credential.access !== resolved.auth.apiKey) return undefined;
            if (
              pair.subscriptionProviderId === 'openai-codex' &&
              (!proof.codex ||
                credential.accountId !== proof.codex.accountId ||
                credential.access !== proof.codex.access)
            )
              return undefined;
            return proof;
          });
          return { ...resolved, ...(presented ? { presented } : {}) };
        } catch {
          // Failed optional attribution cannot discard auth already resolved for the request.
          return resolved;
        }
      },
      observeInference: async (presented, failure, absoluteDeadline, signal) => {
        // Observation dependencies are advisory; they cannot change the admitted inference result.
        try {
          if (signal?.aborted || failure?.kind === 'cancelled') return;
          const rejected = failure?.kind === 'auth_rejected';
          if (rejected) {
            if (!failure.settled || failure.status === 403 || absoluteDeadline === undefined)
              return;
            const proven =
              pair.subscriptionProviderId === 'openai-codex'
                ? presented.codex &&
                  (await proveCodexCredentialCurrent(
                    credentials,
                    presented.codex,
                    absoluteDeadline,
                    async () => (await state.handle.getCredentialVersion()) === presented.version
                  ))
                : typeof presented.auth.apiKey === 'string' &&
                  (await proveXaiBearerCurrent(
                    models,
                    presented.auth.apiKey,
                    absoluteDeadline,
                    async () => (await state.handle.getCredentialVersion()) === presented.version
                  ));
            if (!proven) return;
          } else if (failure && (failure.kind !== 'quota_exhausted' || !failure.settled)) return;
          await this.withPairFence(pair, async () => {
            if (
              signal?.aborted ||
              (await currentVersion()) !== presented.version ||
              (rejected && Date.now() >= absoluteDeadline!)
            )
              return;
            const prior = state.observation;
            const accessRejected = rejected
              ? { observedAt: this.canonicalNow() }
              : failure
                ? prior?.accessRejected
                : undefined;
            const quotaExhausted =
              failure?.kind === 'quota_exhausted'
                ? { observedAt: this.canonicalNow() }
                : prior?.quotaExhausted;
            const reloginRequired = prior?.reloginRequired;
            state.observation =
              accessRejected || quotaExhausted || reloginRequired
                ? {
                    version: presented.version,
                    ...(accessRejected ? { accessRejected } : {}),
                    ...(quotaExhausted ? { quotaExhausted } : {}),
                    ...(reloginRequired ? { reloginRequired } : {}),
                  }
                : undefined;
          });
        } catch {
          /* Failed proof cannot mutate credentials, status or another account. */
        }
      },
      getObservation: async () => {
        try {
          return await this.withPairFence(pair, async () => {
            await currentVersion();
            if (!state.observation) return undefined;
            const { version: _version, ...observation } = state.observation;
            return structuredClone(observation);
          });
        } catch {
          return undefined;
        }
      },
      observeQuota: async (
        version,
        availability,
        accepted = availability === 'available',
        signal
      ) => {
        if (signal?.aborted || (!accepted && availability !== 'available')) return;
        try {
          await this.withPairFence(pair, async () => {
            if (signal?.aborted || (await currentVersion()) !== version || !state.observation)
              return;
            const accessRejected = accepted ? undefined : state.observation.accessRejected;
            const quotaExhausted =
              availability === 'available' ? undefined : state.observation.quotaExhausted;
            const reloginRequired = state.observation.reloginRequired;
            state.observation =
              accessRejected || quotaExhausted || reloginRequired
                ? {
                    version,
                    ...(accessRejected ? { accessRejected } : {}),
                    ...(quotaExhausted ? { quotaExhausted } : {}),
                    ...(reloginRequired ? { reloginRequired } : {}),
                  }
                : undefined;
          });
        } catch {
          /* Quota dependency failure supplies no success predicate. */
        }
      },
    };
    inferenceHandles.set(models, state.handle);
    return state;
  }

  /**
   * Projects already-validated metadata and current process-local outcomes without resolving secrets.
   * @param inspection Ordinary account inspection from the existing validity boundary.
   * @param record Reconciled or updated metadata to project.
   * @returns Sanitized account with observations only for its exact live material version.
   */
  private accountSnapshot(
    inspection: Extract<PairInspection, { kind: 'live' | 'unbound' | 'unpublished' }>,
    record = inspection.record
  ): ProviderSubscriptionAccountSnapshot {
    const state = this.handles.get(pairKey(record));
    const version =
      inspection.kind === 'live'
        ? `${inspection.entry.referenceId}:${inspection.entry.currentVersion}`
        : undefined;
    if (state?.observation && state.observation.version !== version) state.observation = undefined;
    const account = snapshot(record, inspection.kind === 'live' ? 'logged_in' : 'logged_out');
    if (!state?.observation) return account;
    const { version: _version, ...observation } = state.observation;
    return { ...account, inferenceObservation: structuredClone(observation) };
  }

  /** Runs the audited reconciliation for one pair or an entry in aggregate inventory. */
  private async reconcileAccountWithAudit(
    pair: ProviderSubscriptionAccountPair,
    allowUnpublished: boolean
  ): Promise<ProviderSubscriptionAccountSnapshot> {
    return this.withLifecycleAudit('provider_subscription.reconcile', pair, () =>
      this.withPairFence(pair, () => this.reconcileAccountInsideFence(pair, allowUnpublished))
    );
  }

  /**
   * Reconciles one account while its pair fence is held.
   *
   * @param pair Provider-slot identity.
   * @param allowUnpublished Whether aggregate reconciliation may show a read-only projection.
   * @returns Sanitized reconciled snapshot.
   */
  private async reconcileAccountInsideFence(
    pair: ProviderSubscriptionAccountPair,
    allowUnpublished = false
  ): Promise<ProviderSubscriptionAccountSnapshot> {
    const classified = await this.inspectPair(pair, allowUnpublished);
    if (allowUnpublished && classified.kind === 'unpublished') {
      return this.accountSnapshot(classified);
    }
    const inspection = this.requireExistingOrdinaryInspection(classified);
    if (inspection.kind === 'live') {
      await this.advanceCoreVersion(inspection.coreReference, inspection.entry.currentVersion);
      const record = this.loggedInRecord(inspection.record);
      if (!isDeepStrictEqual(record, inspection.record)) {
        this.writeAccount(record);
      }
      return this.accountSnapshot(inspection, record);
    }

    const record = this.loggedOutRecord(inspection.record);
    if (!isDeepStrictEqual(record, inspection.record)) {
      this.writeAccount(record);
    }
    return this.accountSnapshot(inspection, record);
  }

  /**
   * Resolves and validates the latest credential before destructive removal.
   *
   * @param inspection Live or current-tombstone inspection.
   */
  private async readLiveCredentialForRemoval(
    inspection: Extract<PairInspection, { kind: 'live' | 'current-tombstone' }>
  ): Promise<void> {
    if (inspection.kind === 'live') {
      await this.resolveCredential(inspection.entry.referenceId);
    }
  }

  /**
   * Completes backend, Core, and account credential removal in fixed order.
   *
   * @param pair Provider-slot identity.
   * @param inspection Exact credential or residue admitted for removal.
   * @param audit Whether to emit credential-revoke evidence for this direct removal.
   */
  private async removeCredential(
    pair: ProviderSubscriptionAccountPair,
    inspection: Exclude<PairInspection, { kind: 'absent' | 'unbound' }>,
    audit: boolean
  ): Promise<void> {
    const operation = async (): Promise<void> => {
      let coreReference = inspection.coreReference;
      if (inspection.kind === 'live') {
        coreReference = await this.advanceCoreVersion(
          inspection.coreReference,
          inspection.entry.currentVersion
        );
      }
      const entry = inspection.kind === 'missing-material' ? undefined : inspection.entry;
      if (entry && !entry.revoked) {
        const tombstone = this.currentBackend().revoke({
          referenceId: entry.referenceId,
        });
        if (
          !tombstone.revoked ||
          tombstone.referenceId !== entry.referenceId ||
          tombstone.backendKind !== entry.backendKind ||
          tombstone.ownerScope !== entry.ownerScope ||
          tombstone.workspaceId !== entry.workspaceId ||
          tombstone.userId !== entry.userId ||
          tombstone.currentVersion !== entry.currentVersion ||
          !samePair(tombstone.providerSubscriptionAccount, pair)
        ) {
          throw persistenceError();
        }
      }
      if (coreReference) {
        const { currentVersion, referenceId } = coreReference;
        if (coreReference.status === 'active') {
          coreReference = await revokeVaultReference(this.coreDb, { now: this.now, referenceId });
        }
        if (
          coreReference.status !== 'revoked' ||
          coreReference.currentVersion !== currentVersion ||
          !isExactCoreReference(coreReference, referenceId)
        ) {
          throw persistenceError();
        }

        // Unpublished material never had a provider runtime binding to invalidate.
        if (inspection.kind !== 'unpublished') await this.onReferenceRevoked(referenceId);
      }

      const state = this.handles.get(pairKey(pair));
      if (state) state.observation = undefined;
      this.writeAccount(this.loggedOutRecord(inspection.record));
    };

    if (audit) {
      await this.withLifecycleAudit('provider_subscription.credential.revoke', pair, operation);
    } else {
      await operation();
    }
  }

  /**
   * Reads, inventories, and classifies one exact provider-slot pair.
   *
   * @param pair Provider-slot identity.
   * @param allowRemovalState Whether the caller can inspect residue without using its material.
   * @returns Valid pair classification.
   */
  private async inspectPair(
    pair: ProviderSubscriptionAccountPair,
    allowRemovalState = false
  ): Promise<PairInspection> {
    const inspection = await this.classifyPair(pair, this.readAccount(pair), this.listInventory());
    if (
      !allowRemovalState &&
      inspection.kind !== 'absent' &&
      inspection.kind !== 'unbound' &&
      inspection.kind !== 'live'
    ) {
      throw persistenceError();
    }
    return inspection;
  }

  /**
   * Classifies one pair from strict account metadata and whole backend inventory.
   *
   * @param pair Provider-slot identity.
   * @param record Strict account record, or null when cleanly absent.
   * @param inventory Whole backend non-secret inventory.
   * @returns Valid pair classification.
   */
  private async classifyPair(
    pair: ProviderSubscriptionAccountPair,
    record: ProviderSubscriptionAccountRecord | null,
    inventory: readonly VaultReferenceInventoryEntry[]
  ): Promise<PairInspection> {
    const entries = inventory.filter((entry) => samePair(entry.providerSubscriptionAccount, pair));
    const live = entries.filter((entry) => !entry.revoked);
    const revoked = entries.filter((entry) => entry.revoked);

    if (!record) {
      if (live.length > 0) {
        throw persistenceError();
      }
      await this.assertCompletedHistory(revoked);
      return { kind: 'absent' };
    }

    if (!record.vaultReferenceId) {
      return this.classifyUnboundPair(record, entries, inventory);
    }

    const currentLive = live.filter((entry) => entry.referenceId === record.vaultReferenceId);
    const currentRevoked = revoked.filter((entry) => entry.referenceId === record.vaultReferenceId);
    const history = revoked.filter((entry) => entry.referenceId !== record.vaultReferenceId);
    await this.assertCompletedHistory(history);

    if (currentLive.length === 1 && live.length === 1 && currentRevoked.length === 0) {
      const entry = currentLive[0];
      if (!entry) {
        throw persistenceError();
      }
      const coreReference = await this.requireExactCoreReference(entry.referenceId);
      if (
        coreReference.status !== 'active' ||
        coreReference.currentVersion < 1 ||
        coreReference.currentVersion > entry.currentVersion
      ) {
        throw persistenceError();
      }
      return { coreReference, entry, kind: 'live', record };
    }

    if (currentRevoked.length === 1 && live.length === 0 && revoked.length === history.length + 1) {
      const entry = currentRevoked[0];
      if (!entry) {
        throw persistenceError();
      }
      const coreReference = await this.requireExactCoreReference(entry.referenceId);
      if (
        !['active', 'revoked'].includes(coreReference.status) ||
        coreReference.currentVersion !== entry.currentVersion
      ) {
        throw persistenceError();
      }
      return {
        coreReference,
        entry,
        kind: 'current-tombstone',
        record,
      };
    }

    // Whole inventory can omit R only when the backend proves its physical absence.
    const referenceId = record.vaultReferenceId;
    if (live.length === 0 && !inventory.some((entry) => entry.referenceId === referenceId)) {
      this.assertNoCompetingBinding(pair, referenceId);
      const coreReference = await getVaultReferenceOffMain(
        this.coreDb.dataRoot,
        { ownerScope: 'server' },
        referenceId
      );
      if (
        coreReference &&
        (!isExactCoreReference(coreReference, referenceId) ||
          coreReference.currentVersion !== 1 ||
          (coreReference.status !== 'active' && coreReference.status !== 'revoked'))
      ) {
        throw persistenceError();
      }
      return { coreReference, kind: 'missing-material', record };
    }

    throw persistenceError();
  }

  /** Joins an unbound account to completed history and at most one unpublished first version. */
  private async classifyUnboundPair(
    record: ProviderSubscriptionAccountRecord,
    entries: readonly VaultReferenceInventoryEntry[],
    inventory: readonly VaultReferenceInventoryEntry[]
  ): Promise<Extract<PairInspection, { kind: 'unbound' | 'unpublished' }>> {
    let unpublished: Extract<PairInspection, { kind: 'unpublished' }> | undefined;
    const ids = new Set<string>();
    for (const entry of entries) {
      const { referenceId } = entry;
      const coreReference = await this.requireExactCoreReference(referenceId);
      if (ids.has(referenceId) || coreReference.currentVersion !== entry.currentVersion) {
        throw persistenceError();
      }
      ids.add(referenceId);
      if (entry.revoked && coreReference.status === 'revoked') continue;
      if (
        unpublished ||
        coreReference.status !== 'active' ||
        !isExactInitialEntry(entry, referenceId, record) ||
        inventory.some((candidate) => candidate !== entry && candidate.referenceId === referenceId)
      ) {
        throw persistenceError();
      }
      this.assertNoCompetingBinding(record, referenceId);
      unpublished = { coreReference, entry, kind: 'unpublished', record };
    }
    return unpublished ?? { kind: 'unbound', record };
  }

  /** Refuses recovery when any other account can claim the same reference. */
  private assertNoCompetingBinding(
    pair: ProviderSubscriptionAccountPair,
    referenceId: string
  ): void {
    for (const providerId of SubscriptionProviderIdSchema.options) {
      if (
        this.readProviderRecords(providerId).some(
          (record) => record.vaultReferenceId === referenceId && !samePair(record, pair)
        )
      ) {
        throw persistenceError();
      }
    }
  }

  /**
   * Validates immutable completed-history rows against exact revoked Core state.
   *
   * @param entries Completed backend tombstone candidates.
   */
  private async assertCompletedHistory(
    entries: readonly VaultReferenceInventoryEntry[]
  ): Promise<void> {
    const ids = new Set<string>();
    for (const entry of entries) {
      if (ids.has(entry.referenceId)) {
        throw persistenceError();
      }
      ids.add(entry.referenceId);
      const coreReference = await this.requireExactCoreReference(entry.referenceId);
      if (
        coreReference.status !== 'revoked' ||
        coreReference.currentVersion !== entry.currentVersion
      ) {
        throw persistenceError();
      }
    }
  }

  /**
   * Reads the exact Core reference and validates all provider-subscription fields.
   *
   * @param referenceId Internal Vault reference id.
   * @returns Exact Core reference row.
   */
  private async requireExactCoreReference(referenceId: string): Promise<VaultReferenceRecord> {
    const reference = await getVaultReferenceOffMain(
      this.coreDb.dataRoot,
      { ownerScope: 'server' },
      referenceId
    );
    if (!reference || !isExactCoreReference(reference, referenceId)) {
      throw persistenceError();
    }
    return reference;
  }

  /**
   * Advances one exact active Core reference monotonically one version at a time.
   *
   * @param reference Initial exact Core reference row.
   * @param targetVersion Backend current material version.
   * @returns Exact active Core reference at the target version.
   */
  private async advanceCoreVersion(
    reference: VaultReferenceRecord,
    targetVersion: number
  ): Promise<VaultReferenceRecord> {
    let current = reference;
    while (current.currentVersion < targetVersion) {
      current = await advanceActiveVaultReferenceVersion(this.coreDb, {
        currentVersion: current.currentVersion + 1,
        expectedWriterGeneration: vaultCredentialWriterOf(current).generation,
        now: this.now,
        referenceId: current.referenceId,
      });
      if (!isExactCoreReference(current, reference.referenceId)) {
        throw persistenceError();
      }
    }
    if (current.currentVersion !== targetVersion || current.status !== 'active') {
      throw persistenceError();
    }
    return current;
  }

  /**
   * Resolves one credential through the existing audited provider Vault path.
   *
   * @param referenceId Bound internal Vault reference id.
   * @returns Complete validated OAuth credential.
   */
  private async resolveCredential(referenceId: string): Promise<OAuthCredential> {
    const backend = createVaultUseAuditedBackend({
      backend: this.currentBackend(),
      db: this.coreDb,
      now: this.now,
      ownerScope: 'server',
      resolvingPath: 'provider',
    });
    const material = await backend.resolve({ referenceId });
    if (typeof material === 'string') {
      try {
        return requireOAuthCredential(JSON.parse(material));
      } catch {
        throw persistenceError();
      }
    }
    try {
      return requireOAuthCredential(
        JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(material))
      );
    } catch {
      throw persistenceError();
    } finally {
      material.fill(0);
    }
  }

  /**
   * Lists backend inventory through the current dynamic backend.
   *
   * @returns Whole non-secret backend inventory.
   */
  private listInventory(): VaultReferenceInventoryEntry[] {
    return this.currentBackend().listReferences();
  }

  private async listInventoryAsync(): Promise<VaultReferenceInventoryEntry[]> {
    const backend = this.currentBackend();
    return backend.observeReferencesAsync
      ? await backend.observeReferencesAsync()
      : backend.listReferences();
  }

  /**
   * Returns the current backend after verifying its supported concrete kind.
   *
   * @returns Current dynamic encrypted-file backend.
   */
  private currentBackend(): VaultBackend {
    const backend = this.vaultBackend();
    if (backend.kind !== 'encrypted-file') {
      throw persistenceError();
    }
    return backend;
  }

  /** Lists existing slot names only; each caller must still use the ordinary strict pair reader. */
  private listAccountSlots(providerId: SubscriptionProviderId): string[] {
    const accountsDirectory = this.accountsDirectory(providerId);
    this.assertSafeAncestors(accountsDirectory);
    const stat = lstatOrNull(accountsDirectory);
    if (!stat) {
      return [];
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw persistenceError();
    }

    return readdirSync(accountsDirectory).sort();
  }

  /** Reads all strict records; public inventory retains its all-or-nothing validity boundary. */
  private readProviderRecords(
    providerId: SubscriptionProviderId
  ): ProviderSubscriptionAccountRecord[] {
    return this.listAccountSlots(providerId).map((accountSlotId) => {
      if (!ProviderSubscriptionAccountSlotIdSchema.safeParse(accountSlotId).success) {
        throw persistenceError();
      }
      const record = this.readAccount({
        accountSlotId,
        subscriptionProviderId: providerId,
      });
      if (!record) {
        throw persistenceError();
      }
      return record;
    });
  }

  /**
   * Reads one strict account record or returns null for clean absence.
   *
   * @param pair Provider-slot identity.
   * @returns Strict record or null when the exact account directory is absent.
   */
  private readAccount(
    pair: ProviderSubscriptionAccountPair
  ): ProviderSubscriptionAccountRecord | null {
    const directory = this.accountDirectory(pair);
    this.assertSafeAncestors(directory);
    const stat = lstatOrNull(directory);
    if (!stat) {
      return null;
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw persistenceError();
    }
    return this.requireAccountRecord(pair);
  }

  /**
   * Reads and strictly parses one present account directory.
   *
   * @param pair Provider-slot identity encoded by the path.
   * @returns Strict version-1 account record.
   */
  private requireAccountRecord(
    pair: ProviderSubscriptionAccountPair
  ): ProviderSubscriptionAccountRecord {
    const directory = this.accountDirectory(pair);
    const names = readdirSync(directory).sort();
    if (names.length !== 1 || names[0] !== 'account.json') {
      throw persistenceError();
    }

    const path = join(directory, 'account.json');
    const stat = lstatOrNull(path);
    if (!stat?.isFile() || stat.isSymbolicLink() || stat.size > MAX_ACCOUNT_RECORD_BYTES) {
      throw persistenceError();
    }
    const bytes = readFileSync(path);
    if (bytes.byteLength > MAX_ACCOUNT_RECORD_BYTES) {
      throw persistenceError();
    }

    let value: unknown;
    try {
      value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch {
      throw persistenceError();
    }
    return parseAccountRecord(value, pair);
  }

  private async readAccountAsync(
    pair: ProviderSubscriptionAccountPair
  ): Promise<ProviderSubscriptionAccountRecord | null> {
    const directory = this.accountDirectory(pair);
    await this.assertSafeAncestorsAsync(directory);
    const stat = await lstatOrNullAsync(directory);
    if (!stat) {
      return null;
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw persistenceError();
    }
    return await this.requireAccountRecordAsync(pair);
  }

  private async requireAccountRecordAsync(
    pair: ProviderSubscriptionAccountPair
  ): Promise<ProviderSubscriptionAccountRecord> {
    const directory = this.accountDirectory(pair);
    const names = (await readdir(directory)).sort();
    if (names.length !== 1 || names[0] !== 'account.json') {
      throw persistenceError();
    }

    const path = join(directory, 'account.json');
    const stat = await lstatOrNullAsync(path);
    if (!stat?.isFile() || stat.isSymbolicLink() || stat.size > MAX_ACCOUNT_RECORD_BYTES) {
      throw persistenceError();
    }
    const bytes = await readFile(path);
    if (bytes.byteLength > MAX_ACCOUNT_RECORD_BYTES) {
      throw persistenceError();
    }

    let value: unknown;
    try {
      value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch (cause) {
      throw new ProviderSubscriptionAccountError(
        'provider_subscription_persistence_failed',
        'Provider subscription persistence failed.',
        { cause }
      );
    }
    return parseAccountRecord(value, pair);
  }

  /**
   * Atomically replaces one strict account record through a same-directory temp file.
   *
   * @param record Strict durable account authority.
   * @param create Whether this attempt must exclusively create its account directory.
   */
  private writeAccount(record: ProviderSubscriptionAccountRecord, create = false): void {
    const pair = this.requirePair(record);
    const validated = parseAccountRecord(record, pair);
    const directory = this.accountDirectory(pair);
    const path = join(directory, 'account.json');
    let createdDirectory: number | undefined;
    try {
      createdDirectory = this.ensureAccountDirectory(pair, create);
      writeFileAtomic(path, `${JSON.stringify(validated, null, 2)}\n`);
    } catch {
      if (createdDirectory !== undefined) {
        try {
          this.removeAccount(validated, createdDirectory);
        } catch {
          // Unproved, nonempty or credential-bearing residue keeps the recovery boundary.
        }
      }
      throw persistenceError();
    } finally {
      if (createdDirectory !== undefined) closeSync(createdDirectory);
    }
  }

  /**
   * Removes validated account authority or this attempt's proved unpublished empty directory.
   *
   * @param record Strict account identity and authority.
   * @param unpublishedDirectory Held descriptor proving this attempt's directory identity.
   */
  private removeAccount(
    record: ProviderSubscriptionAccountRecord,
    unpublishedDirectory?: number
  ): void {
    const directory = this.accountDirectory(record);
    if (unpublishedDirectory === undefined) {
      const names = readdirSync(directory).sort();
      if (names.length !== 1 || names[0] !== 'account.json') throw persistenceError();
    } else {
      this.assertSafeAncestors(directory);
      const owned = fstatSync(unpublishedDirectory);
      const current = lstatOrNull(directory);
      if (!current?.isDirectory() || current.dev !== owned.dev || current.ino !== owned.ino)
        throw persistenceError();
      this.classifyPair(record, null, this.listInventory());
    }
    try {
      if (unpublishedDirectory === undefined) unlinkSync(join(directory, 'account.json'));
      // The held descriptor prevents inode reuse; rmdir refuses any published or unknown file.
      rmdirSync(directory);
    } catch {
      throw persistenceError();
    }
  }

  /**
   * Ensures one account directory and every managed ancestor are real directories.
   *
   * @param pair Provider-slot identity.
   * @param create Whether to prove exclusive creation of the exact account directory.
   * @returns Held descriptor only for this attempt's newly created directory.
   */
  private ensureAccountDirectory(
    pair: ProviderSubscriptionAccountPair,
    create = false
  ): number | undefined {
    const root = join(this.coreDb.dataRoot, 'server', 'files', 'provider-subscriptions');
    const providerDirectory = join(root, pair.subscriptionProviderId);
    const managed = [root, providerDirectory, join(providerDirectory, 'accounts')];

    for (const directory of managed) {
      ensureCanonicalDirectory(directory, 0o777);
    }
    const directory = this.accountDirectory(pair);
    if (!create) {
      ensureCanonicalDirectory(directory, 0o777);
      return;
    }
    createDirectoryExclusive(directory, 0o777);
    return openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  }

  /**
   * Rejects a symbolic-link or non-directory component in any present managed ancestor.
   *
   * @param target Exact managed account or accounts directory.
   */
  private assertSafeAncestors(target: string): void {
    const relative = target.slice(this.coreDb.dataRoot.length + 1).split('/');
    let current = this.coreDb.dataRoot;
    for (const component of relative.slice(0, -1)) {
      current = join(current, component);
      const stat = lstatOrNull(current);
      if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) {
        throw persistenceError();
      }
    }
  }

  private async assertSafeAncestorsAsync(target: string): Promise<void> {
    const relative = target.slice(this.coreDb.dataRoot.length + 1).split('/');
    let current = this.coreDb.dataRoot;
    for (const component of relative.slice(0, -1)) {
      current = join(current, component);
      const stat = await lstatOrNullAsync(current);
      if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) {
        throw persistenceError();
      }
    }
  }

  /**
   * Returns the exact managed accounts directory for one provider.
   *
   * @param providerId Supported subscription provider.
   * @returns Absolute accounts directory.
   */
  private accountsDirectory(providerId: SubscriptionProviderId): string {
    return join(
      this.coreDb.dataRoot,
      'server',
      'files',
      'provider-subscriptions',
      providerId,
      'accounts'
    );
  }

  /**
   * Returns the exact managed account directory for one pair.
   *
   * @param pair Provider-slot identity.
   * @returns Absolute account directory.
   */
  private accountDirectory(pair: ProviderSubscriptionAccountPair): string {
    return join(this.accountsDirectory(pair.subscriptionProviderId), pair.accountSlotId);
  }

  /**
   * Serializes one mutation behind the exact provider-slot fence.
   *
   * @param pair Provider-slot identity.
   * @param operation Work admitted to the pair fence.
   * @returns Operation result.
   */
  private withPairFence<T>(
    pair: ProviderSubscriptionAccountPair,
    operation: () => Promise<T>
  ): Promise<T> {
    const key = pairKey(pair);
    const prior = this.fences.get(key) ?? Promise.resolve();
    const result = prior.catch(() => undefined).then(operation);
    const tail = result.then(
      () => undefined,
      () => undefined
    );
    this.fences.set(key, tail);
    void tail.finally(() => {
      if (this.fences.get(key) === tail) {
        this.fences.delete(key);
      }
    });
    return result;
  }

  /**
   * Records one failed refresh without retaining upstream content or credential material.
   *
   * @param pair Provider-slot resource identity.
   * @param inspection Pair classification captured before the updater ran.
   * @param state Owning pair handle state.
   * @param errorClass Content-free upstream failure class.
   */
  private async recordRefreshFailure(
    pair: ProviderSubscriptionAccountPair,
    inspection: Extract<PairInspection, { kind: 'unbound' | 'live' }>,
    state: PairHandleState,
    errorClass: ProviderSubscriptionRefreshErrorClass
  ): Promise<void> {
    try {
      console.warn(
        JSON.stringify({
          code: 'provider_subscription_refresh_failed',
          message: 'Provider subscription credential refresh failed.',
          subscriptionProviderId: pair.subscriptionProviderId,
          accountSlotId: pair.accountSlotId,
          errorClass,
        })
      );
    } catch {
      // Optional operational diagnostics never replace the original refresh failure.
    }

    try {
      await this.recordLifecycleAudit(
        'provider_subscription.credential.rotate',
        pair,
        'failed',
        errorClass
      );
    } catch {
      // Evidence publication is best-effort here; the exact updater rejection remains the inference failure authority.
    }

    if (
      inspection.kind === 'live' &&
      (errorClass === 'invalid_grant' || errorClass === 'reused' || errorClass === 'expired')
    ) {
      const version = `${inspection.entry.referenceId}:${inspection.entry.currentVersion}`;
      const prior = state.observation?.version === version ? state.observation : undefined;
      state.observation = {
        ...(prior ?? {}),
        version,
        reloginRequired: prior?.reloginRequired ?? { observedAt: this.canonicalNow() },
      };
    }
  }

  /**
   * Emits one exact lifecycle success or fixed redacted failure event.
   *
   * @param action Exact lifecycle action.
   * @param pair Provider-slot resource identity.
   * @param operation Lifecycle work.
   * @param audit Current admitted command attribution, when available.
   * @returns Lifecycle result after its native Audit acknowledgement.
   */
  private async withLifecycleAudit<T>(
    action: LifecycleAuditAction,
    pair: ProviderSubscriptionAccountPair,
    operation: () => Promise<T>,
    audit?: ProviderSubscriptionAuditContext
  ): Promise<T> {
    let result: T;
    try {
      result = await this.credentialAudit.run(
        audit ?? this.credentialAudit.getStore() ?? {},
        operation
      );
    } catch (error) {
      const normalized = normalizeAccountError(error);
      try {
        await this.recordLifecycleAudit(action, pair, 'failed', normalized.code, audit);
      } catch {
        throw persistenceError();
      }
      throw normalized;
    }
    try {
      await this.recordLifecycleAudit(action, pair, 'succeeded', null, audit);
    } catch {
      throw persistenceError();
    }
    return result;
  }

  /**
   * Stores one server-owned provider-subscription lifecycle audit event.
   *
   * @param action Exact lifecycle action.
   * @param pair Provider-slot resource identity.
   * @param outcome Stable event outcome.
   * @param errorCode Stable error code for failures.
   * @param audit Current admitted command attribution, when available.
   * @returns Resolves after the existing native Core Audit publication.
   */
  private async recordLifecycleAudit(
    action: LifecycleAuditAction,
    pair: ProviderSubscriptionAccountPair,
    outcome: 'succeeded' | 'failed',
    errorCode: ProviderSubscriptionAccountErrorCode | ProviderSubscriptionRefreshErrorClass | null,
    audit?: ProviderSubscriptionAuditContext
  ): Promise<void> {
    const timestamp = new Date(this.canonicalNow());
    const auditContext = audit ?? this.credentialAudit.getStore();
    await recordVaultAuditEvent({
      ...(auditContext?.actor !== undefined ? { actor: auditContext.actor } : {}),
      ...(auditContext?.authentication !== undefined
        ? { authentication: auditContext.authentication }
        : {}),
      ...(auditContext?.requestId !== undefined ? { requestId: auditContext.requestId } : {}),
      action,
      category: 'system',
      coreDb: this.coreDb,
      errorCode,
      now: timestamp,
      occurredAt: timestamp,
      outcome,
      resource: `provider-subscription:${pair.subscriptionProviderId}:${pair.accountSlotId}`,
      severity: outcome === 'succeeded' ? 'info' : 'error',
      summary: LIFECYCLE_SUMMARIES[action][outcome],
    });
  }

  /**
   * Requires an existing ordinary unbound or live account classification.
   *
   * @param inspection Pair classification.
   * @returns Existing ordinary classification.
   */
  private requireExistingOrdinaryInspection(
    inspection: PairInspection
  ): Extract<PairInspection, { kind: 'unbound' | 'live' }> {
    if (inspection.kind === 'absent') {
      throw accountNotFoundError();
    }
    if (inspection.kind !== 'unbound' && inspection.kind !== 'live') {
      throw persistenceError();
    }
    return inspection;
  }

  /**
   * Requires a handle to remain owned by this manager generation.
   *
   * @param state Cached handle state.
   */
  private requireActiveHandle(state: PairHandleState): void {
    if (!state.active) {
      throw persistenceError();
    }
  }

  /**
   * Rejects cross-provider handle access before any authority or backend I/O.
   *
   * @param state Cached handle state.
   * @param pair Handle-owned pair.
   * @param providerId Requested pi-ai provider id.
   */
  private requireHandleProvider(
    state: PairHandleState,
    pair: ProviderSubscriptionAccountPair,
    providerId: string
  ): void {
    this.requireActiveHandle(state);
    if (providerId !== pair.subscriptionProviderId) {
      throw providerNotFoundError();
    }
  }

  /**
   * Invalidates and removes one cached pair handle after account deletion.
   *
   * @param pair Deleted provider-slot pair.
   */
  private invalidateHandle(pair: ProviderSubscriptionAccountPair): void {
    const key = pairKey(pair);
    const state = this.handles.get(key);
    if (state) {
      state.observation = undefined;
      state.active = false;
      this.handles.delete(key);
    }
  }

  /**
   * Validates and canonicalizes one externally supplied pair before storage access.
   *
   * @param pair Candidate provider-slot identity.
   * @returns Valid exact pair.
   */
  private requirePair(pair: ProviderSubscriptionAccountPair): ProviderSubscriptionAccountPair {
    return {
      accountSlotId: requireAccountSlotId(pair.accountSlotId),
      subscriptionProviderId: requireProvider(pair.subscriptionProviderId),
    };
  }

  /**
   * Returns a canonical deterministic timestamp from the manager clock.
   *
   * @returns Canonical UTC ISO timestamp.
   */
  private canonicalNow(): string {
    const value = this.now();
    if (!isCanonicalTimestamp(value)) {
      throw persistenceError();
    }
    return value;
  }

  /**
   * Preserves monotonic account timestamps when the injected clock regresses.
   *
   * @param previous Previous durable account timestamp.
   * @returns Previous or current canonical timestamp, whichever is later.
   */
  private monotonicTimestamp(previous: string): string {
    const current = this.canonicalNow();
    return current < previous ? previous : current;
  }

  /**
   * Builds a logged-in projection while preserving non-secret account fields.
   *
   * @param record Existing durable account record.
   * @returns Strict logged-in record.
   */
  private loggedInRecord(
    record: ProviderSubscriptionAccountRecord
  ): ProviderSubscriptionAccountRecord {
    const { message: _message, status: _status, updatedAt: _updatedAt, ...fields } = record;
    return {
      ...fields,
      status: 'logged_in',
      updatedAt: this.monotonicTimestamp(record.updatedAt),
    };
  }

  /**
   * Builds a logged-out projection with no binding or provider-derived labels.
   *
   * @param record Existing durable account record.
   * @returns Strict unbound logged-out record.
   */
  private loggedOutRecord(
    record: ProviderSubscriptionAccountRecord
  ): ProviderSubscriptionAccountRecord {
    const {
      accountLabel: _accountLabel,
      message: _message,
      planLabel: _planLabel,
      status: _status,
      updatedAt: _updatedAt,
      vaultReferenceId: _vaultReferenceId,
      ...fields
    } = record;
    return {
      ...fields,
      status: 'logged_out',
      updatedAt: this.monotonicTimestamp(record.updatedAt),
    };
  }

  /**
   * Persists logged-in status after one backend material commit.
   *
   * @param record Bound durable account record.
   */
  private writeLoggedInProjection(record: ProviderSubscriptionAccountRecord): void {
    this.writeAccount(this.loggedInRecord(record));
  }
}

/**
 * Parses one strict durable account record and binds it to its directory pair.
 *
 * @param value Unknown decoded JSON value.
 * @param pair Provider-slot identity encoded by the directory path.
 * @returns Strict version-1 durable record.
 */
function parseAccountRecord(
  value: unknown,
  pair: ProviderSubscriptionAccountPair
): ProviderSubscriptionAccountRecord {
  if (!isRecord(value)) {
    throw persistenceError();
  }

  const status = value.status;
  if (
    !['logged_out', 'pending', 'logged_in', 'unavailable', 'error'].includes(
      typeof status === 'string' ? status : ''
    )
  ) {
    throw persistenceError();
  }
  const requiresMessage = status === 'unavailable' || status === 'error';
  const allowed = [
    'accountLabel',
    'accountSlotId',
    'codexAutoUseWeeklyReset',
    'codexAutoUseExpiringReset',
    'codexUseCredits',
    'createdAt',
    'displayName',
    'planLabel',
    'schemaVersion',
    'status',
    'subscriptionProviderId',
    'updatedAt',
    'vaultReferenceId',
    ...(requiresMessage ? ['message'] : []),
  ];
  const required = [
    'accountSlotId',
    'createdAt',
    'schemaVersion',
    'status',
    'subscriptionProviderId',
    'updatedAt',
    ...(requiresMessage ? ['message'] : []),
  ];
  if (!hasOnlyKeys(value, allowed) || !required.every((key) => key in value)) {
    throw persistenceError();
  }
  if (
    value.schemaVersion !== 1 ||
    value.subscriptionProviderId !== pair.subscriptionProviderId ||
    value.accountSlotId !== pair.accountSlotId ||
    typeof value.createdAt !== 'string' ||
    typeof value.updatedAt !== 'string' ||
    !isCanonicalTimestamp(value.createdAt) ||
    !isCanonicalTimestamp(value.updatedAt) ||
    value.updatedAt < value.createdAt
  ) {
    throw persistenceError();
  }

  for (const key of [
    'codexAutoUseWeeklyReset',
    'codexAutoUseExpiringReset',
    'codexUseCredits',
  ] as const) {
    if (
      value[key] !== undefined &&
      (pair.subscriptionProviderId !== 'openai-codex' || typeof value[key] !== 'boolean')
    )
      throw persistenceError();
  }
  validateOptionalLabel(value.displayName);
  validateOptionalLabel(value.accountLabel);
  validateOptionalLabel(value.planLabel);
  if (
    value.vaultReferenceId !== undefined &&
    (typeof value.vaultReferenceId !== 'string' ||
      !VAULT_REFERENCE_ID_PATTERN.test(value.vaultReferenceId))
  ) {
    throw persistenceError();
  }
  if (
    requiresMessage &&
    (typeof value.message !== 'string' ||
      validateLabel(value.message, MAX_MESSAGE_BYTES) !== value.message)
  ) {
    throw persistenceError();
  }

  return value as unknown as ProviderSubscriptionAccountRecord;
}

/** The closed settings keys are shared by native admission and sanitized projection. */
const CODEX_SETTING_KEYS = [
  'codexAutoUseWeeklyReset',
  'codexAutoUseExpiringReset',
  'codexUseCredits',
] as const;
const UUID_V4_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Only existing Audit columns carry reset identity; no parallel reset store exists. */
interface CodexResetAuditRow {
  readonly sequence: number;
  readonly requestId: string;
  readonly resource: string;
  readonly action: string;
  readonly outcome: string;
  readonly errorCode: string | null;
}

/** Rejects provider-specific controls before any credential or external effect. */
function requireCodexPair(
  pair: ProviderSubscriptionAccountPair
): ProviderSubscriptionAccountPair & { readonly subscriptionProviderId: 'openai-codex' } {
  if (pair.subscriptionProviderId !== 'openai-codex') throw codexRequestError();
  return { ...pair, subscriptionProviderId: 'openai-codex' };
}

/** A bounded local slot, not the upstream account identity, names this Audit resource. */
function codexResetResourcePrefix(pair: ProviderSubscriptionAccountPair): string {
  return `provider-subscription:openai-codex:${pair.accountSlotId}:reset-credit:`;
}

/** Returns a recorded terminal outcome without issuing another external effect. */
function resetAuditResult(
  pair: ProviderSubscriptionAccountPair & { readonly subscriptionProviderId: 'openai-codex' },
  row: CodexResetAuditRow
): CodexAccountResetResult {
  const match =
    /^codex_reset_(reset|nothing_to_reset|no_credit|already_redeemed)(?:_windows_(reset|not_reset))?$/.exec(
      row.errorCode ?? ''
    );
  if (!match) throw persistenceError();
  const creditId = decodeURIComponent(
    row.resource.slice(codexResetResourcePrefix(pair).length).split(':')[0]!
  );
  return {
    ...pair,
    redeemRequestId: row.requestId,
    ...(creditId ? { creditId } : {}),
    outcome: match[1] as CodexAccountResetResult['outcome'],
    ...(match[2] ? { windowsReset: match[2] === 'reset' } : {}),
  };
}

/** Invalid native arguments remain a fixed redacted refusal. */
function codexRequestError(): ProviderSubscriptionAccountError {
  return new ProviderSubscriptionAccountError(
    'provider_subscription_codex_request_invalid',
    'Invalid Codex subscription request.'
  );
}

/** A different id cannot bypass an existing uncertain banked-reset effect. */
function resetConflictError(): ProviderSubscriptionAccountError {
  return new ProviderSubscriptionAccountError(
    'provider_subscription_reset_conflict',
    'A Codex reset result is unknown; retry its original request.'
  );
}

/**
 * Builds a sanitized snapshot without the internal Vault binding.
 *
 * @param record Strict durable account record.
 * @param status Reconciled ordinary account state.
 * @returns Sanitized account snapshot.
 */
function snapshot(
  record: ProviderSubscriptionAccountRecord,
  status: 'logged_out' | 'logged_in'
): ProviderSubscriptionAccountSnapshot {
  return {
    accountSlotId: record.accountSlotId,
    ...(record.accountLabel === undefined ? {} : { accountLabel: record.accountLabel }),
    createdAt: record.createdAt,
    ...(record.displayName === undefined ? {} : { displayName: record.displayName }),
    ...(record.planLabel === undefined ? {} : { planLabel: record.planLabel }),
    ...(record.subscriptionProviderId === 'openai-codex'
      ? {
          codexAutoUseWeeklyReset: record.codexAutoUseWeeklyReset ?? true,
          codexAutoUseExpiringReset: record.codexAutoUseExpiringReset ?? true,
          codexUseCredits: record.codexUseCredits ?? false,
        }
      : {}),
    status,
    subscriptionProviderId: record.subscriptionProviderId,
    updatedAt: record.updatedAt,
  };
}

/**
 * Validates one provider id without authority or filesystem access.
 *
 * @param providerId Candidate provider id.
 * @returns Supported provider id.
 */
function requireProvider(providerId: unknown): SubscriptionProviderId {
  const parsed = SubscriptionProviderIdSchema.safeParse(providerId);
  if (!parsed.success) {
    throw providerNotFoundError();
  }
  return parsed.data;
}

/**
 * Validates one account slot id without authority or filesystem access.
 *
 * @param accountSlotId Candidate slot id.
 * @returns Valid slot id.
 */
function requireAccountSlotId(accountSlotId: unknown): string {
  const parsed = ProviderSubscriptionAccountSlotIdSchema.safeParse(accountSlotId);
  if (!parsed.success) {
    throw accountSlotInvalidError();
  }
  return parsed.data;
}

/**
 * Validates one optional non-empty bounded Unicode label.
 *
 * @param value Candidate optional label.
 * @returns Valid label or undefined.
 */
function validateOptionalLabel(value: unknown): string | undefined {
  return value === undefined ? undefined : validateLabel(value, MAX_LABEL_BYTES);
}

/**
 * Validates one non-empty bounded well-formed Unicode string.
 *
 * @param value Candidate string.
 * @param maximumBytes Maximum accepted UTF-8 byte length.
 * @returns Valid string.
 */
function validateLabel(value: unknown, maximumBytes: number): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    toUSVString(value) !== value ||
    Buffer.byteLength(value, 'utf8') > maximumBytes
  ) {
    throw persistenceError();
  }
  return value;
}

/**
 * Checks one canonical UTC Date.toISOString timestamp.
 *
 * @param value Candidate timestamp.
 * @returns True only for the canonical ISO representation.
 */
function isCanonicalTimestamp(value: string): boolean {
  try {
    return new Date(value).toISOString() === value && value.endsWith('Z');
  } catch {
    return false;
  }
}

/**
 * Validates and preserves one complete OAuth credential.
 *
 * @param value Candidate credential.
 * @returns Complete OAuth credential.
 */
function requireOAuthCredential(value: unknown): OAuthCredential {
  if (
    !isRecord(value) ||
    value.type !== 'oauth' ||
    typeof value.access !== 'string' ||
    value.access.length === 0 ||
    typeof value.refresh !== 'string' ||
    value.refresh.length === 0 ||
    typeof value.expires !== 'number' ||
    !Number.isFinite(value.expires)
  ) {
    throw persistenceError();
  }
  return value as OAuthCredential;
}

/**
 * Serializes one validated OAuth credential for encrypted Vault storage.
 *
 * @param credential Complete OAuth credential.
 * @returns JSON credential material.
 */
function serializeOAuthCredential(credential: OAuthCredential): string {
  try {
    const material = JSON.stringify(credential);
    requireOAuthCredential(JSON.parse(material));
    return material;
  } catch {
    throw persistenceError();
  }
}

/**
 * Checks an exact provider-subscription Core reference projection.
 *
 * @param reference Core reference row.
 * @param referenceId Expected reference id.
 * @returns True when every provider-subscription field is exact.
 */
function isExactCoreReference(reference: VaultReferenceRecord, referenceId: string): boolean {
  return (
    reference.referenceId === referenceId &&
    reference.ownerScope === 'server' &&
    reference.workspaceId === null &&
    reference.userId === null &&
    reference.displayName === VAULT_REFERENCE_DISPLAY_NAME &&
    reference.secretKind === VAULT_REFERENCE_SECRET_KIND &&
    reference.backendKind === 'encrypted-file' &&
    reference.backendLocator === `encrypted-file://server/vault/${referenceId}`
  );
}

/** Checks authenticated inventory for a first-version server credential or its tombstone. */
function isExactInitialEntry(
  entry: VaultReferenceInventoryEntry,
  referenceId: string,
  pair: ProviderSubscriptionAccountPair
): boolean {
  return (
    entry.referenceId === referenceId &&
    entry.backendKind === 'encrypted-file' &&
    entry.ownerScope === 'server' &&
    entry.userId === undefined &&
    entry.workspaceId === undefined &&
    entry.currentVersion === 1 &&
    entry.versionCount === 1 &&
    samePair(entry.providerSubscriptionAccount, pair)
  );
}

/**
 * Checks whether optional inventory pair metadata equals one exact pair.
 *
 * @param candidate Optional inventory pair metadata.
 * @param pair Expected provider-slot pair.
 * @returns True for an exact pair match.
 */
function samePair(
  candidate: VaultReferenceInventoryEntry['providerSubscriptionAccount'],
  pair: ProviderSubscriptionAccountPair
): boolean {
  return (
    candidate?.subscriptionProviderId === pair.subscriptionProviderId &&
    candidate.accountSlotId === pair.accountSlotId
  );
}

/**
 * Returns the in-process fence and cache key for one pair.
 *
 * @param pair Provider-slot identity.
 * @returns Collision-free pair key.
 */
function pairKey(pair: ProviderSubscriptionAccountPair): string {
  return `${pair.subscriptionProviderId}\0${pair.accountSlotId}`;
}

/**
 * Returns a filesystem stat or null for exact absence.
 *
 * @param path Exact path to inspect without following symbolic links.
 * @returns Path stat or null.
 */
function lstatOrNull(path: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(path);
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
      return null;
    }
    throw persistenceError();
  }
}

async function lstatOrNullAsync(path: string): Promise<Awaited<ReturnType<typeof lstat>> | null> {
  try {
    return await lstat(path);
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
      return null;
    }
    throw new ProviderSubscriptionAccountError(
      'provider_subscription_persistence_failed',
      'Provider subscription persistence failed.',
      { cause: error }
    );
  }
}

/**
 * Checks exact object keys against one allowlist.
 *
 * @param value Object to inspect.
 * @param allowed Allowed property names.
 * @returns True when no unknown key exists.
 */
function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  const allowedKeys = new Set(allowed);
  return Object.keys(value).every((key) => allowedKeys.has(key));
}

/**
 * Returns original diagnostic text from one error chain without exposing it.
 *
 * @param error Caught updater failure.
 * @returns Internal classifier input with bounded cause depth.
 */
function refreshFailureText(error: unknown): string {
  const parts: string[] = [];
  let current = error;
  for (let depth = 0; depth < 6 && current !== null && current !== undefined; depth += 1) {
    if (typeof current !== 'object' && typeof current !== 'function') {
      parts.push(String(current));
      break;
    }
    const candidate = current as {
      readonly cause?: unknown;
      readonly code?: unknown;
      readonly message?: unknown;
      readonly name?: unknown;
    };
    if (typeof candidate.name === 'string') parts.push(candidate.name);
    if (typeof candidate.message === 'string') parts.push(candidate.message);
    if (typeof candidate.code === 'string') parts.push(candidate.code);
    current = candidate.cause;
  }
  return parts.join('\n');
}

/**
 * Separates the primary OAuth code from its description before diagnostic normalization.
 *
 * @param text Original refresh failure text.
 * @returns Case-exact top-level JSON fields, or the fields retained by the xAI adapter.
 */
function refreshFailureDetails(text: string): {
  readonly primaryError?: string | undefined;
  readonly description?: string | undefined;
} {
  const failure =
    /(xAI OAuth|OpenAI Codex) token refresh failed \((?:HTTP )?\d{3}\): ([\s\S]*)/.exec(text);
  const body = failure?.[2]?.trim();
  if (!body) return {};
  try {
    const response: unknown = JSON.parse(body);
    if (!isRecord(response)) return {};
    return {
      primaryError: typeof response.error === 'string' ? response.error : undefined,
      description:
        typeof response.error_description === 'string' ? response.error_description : undefined,
    };
  } catch {
    if (failure?.[1] !== 'xAI OAuth') return {};
    // Known limit: stock xAI joins code and description, so description-only codes are ambiguous.
    const detail = /^([a-z][a-z0-9_-]*)(?:: ([\s\S]*))?$/.exec(body);
    return { primaryError: detail?.[1], description: detail?.[2] };
  }
}

/**
 * Classifies one refresh rejection into a closed content-free cause family.
 *
 * @param error Caught updater failure.
 * @returns Safe refresh failure class.
 */
function classifyRefreshFailure(error: unknown): ProviderSubscriptionRefreshErrorClass {
  const originalText = refreshFailureText(error);
  const { primaryError, description } = refreshFailureDetails(originalText);
  const text = originalText.toLowerCase();
  const status = /(?:\bhttp\s*(\d{3})\b|\((\d{3})\))/.exec(text)?.slice(1).find(Boolean);
  if (status === '503' || primaryError === 'temporarily_unavailable') return 'network';
  if (primaryError === 'expired_token') return 'expired';
  // Only the separate description can refine a confirmed primary grant rejection.
  if (primaryError === 'invalid_grant') {
    const detail = description?.toLowerCase() ?? '';
    if (/(?:refresh token\s+(?:reused|reuse|already used)|token\s+reused)/.test(detail)) {
      return 'reused';
    }
    if (
      /(?:expired_token|(?:refresh\s+|access\s+|oauth\s+)?token\s+(?:is\s+|has\s+)?expired)/.test(
        detail
      )
    ) {
      return 'expired';
    }
    return 'invalid_grant';
  }
  if (
    /(?:fetch failed|network|timed out|timeout|timeouterror|deadline|temporarily_unavailable|http 503|socket|econnreset|econnrefused|enotfound|etimedout|eai_again|und_err)/.test(
      text
    )
  ) {
    return 'network';
  }
  return 'unknown';
}

/**
 * Converts a caught dependency failure into a fixed redacted manager error.
 *
 * @param error Caught failure.
 * @returns Existing or mapped provider-subscription error.
 */
function normalizeAccountError(error: unknown): ProviderSubscriptionAccountError {
  if (error instanceof ProviderSubscriptionAccountError) {
    return error;
  }
  if (error instanceof Error && error.cause instanceof ProviderSubscriptionAccountError) {
    return error.cause;
  }
  if (error instanceof VaultBackendError) {
    if (error.code === 'vault-locked') {
      return vaultLockedError();
    }
    if (error.code === 'backend-unavailable') {
      return vaultUnavailableError();
    }
  }
  return persistenceError();
}

/**
 * Normalizes manager and Vault failures while preserving an updater's exact rejection.
 *
 * @param error Credential-store failure.
 * @returns Fixed manager failure, or the original updater rejection.
 */
function normalizeCredentialOperationError(error: unknown): unknown {
  return error instanceof CredentialUpdaterFailure ? error.error : normalizeAccountError(error);
}

/**
 * Creates the fixed unknown-provider failure.
 *
 * @returns Typed provider-not-found error.
 */
function providerNotFoundError(): ProviderSubscriptionAccountError {
  return new ProviderSubscriptionAccountError(
    'provider_subscription_provider_not_found',
    'Subscription provider not found.'
  );
}

/**
 * Creates the fixed invalid-slot failure.
 *
 * @returns Typed invalid-slot error.
 */
function accountSlotInvalidError(): ProviderSubscriptionAccountError {
  return new ProviderSubscriptionAccountError(
    'provider_subscription_account_slot_invalid',
    'Account slot id is invalid.'
  );
}

/**
 * Creates the fixed absent-account failure.
 *
 * @returns Typed account-not-found error.
 */
function accountNotFoundError(): ProviderSubscriptionAccountError {
  return new ProviderSubscriptionAccountError(
    'provider_subscription_account_not_found',
    'Provider subscription account not found.'
  );
}

/**
 * Creates the fixed duplicate-account failure.
 *
 * @returns Typed account-exists error.
 */
function accountExistsError(): ProviderSubscriptionAccountError {
  return new ProviderSubscriptionAccountError(
    'provider_subscription_account_exists',
    'Provider subscription account already exists.'
  );
}

/**
 * Creates the fixed active-login conflict.
 *
 * @returns Typed active-login error.
 */
function loginActiveError(): ProviderSubscriptionAccountError {
  return new ProviderSubscriptionAccountError(
    'provider_subscription_login_active',
    'A login interaction is already active for this account.'
  );
}

/**
 * Creates the fixed absent-login conflict.
 *
 * @returns Typed inactive-login error.
 */
function loginNotActiveError(): ProviderSubscriptionAccountError {
  return new ProviderSubscriptionAccountError(
    'provider_subscription_login_not_active',
    'No login interaction is active for this account.'
  );
}

/**
 * Creates the fixed interaction-mismatch conflict.
 *
 * @returns Typed interaction-mismatch error.
 */
function loginInteractionMismatchError(): ProviderSubscriptionAccountError {
  return new ProviderSubscriptionAccountError(
    'provider_subscription_login_interaction_mismatch',
    'Login interaction does not match the active interaction.'
  );
}

/**
 * Creates the fixed unavailable-provider failure.
 *
 * @returns Typed provider-unavailable error.
 */
function providerUnavailableError(): ProviderSubscriptionAccountError {
  return new ProviderSubscriptionAccountError(
    'provider_subscription_provider_unavailable',
    'Subscription provider is unavailable.'
  );
}

/**
 * Creates the fixed locked-Vault failure.
 *
 * @returns Typed locked-Vault error.
 */
function vaultLockedError(): ProviderSubscriptionAccountError {
  return new ProviderSubscriptionAccountError(
    'provider_subscription_vault_locked',
    'Provider subscription Vault is locked.'
  );
}

/**
 * Creates the fixed unavailable-Vault failure.
 *
 * @returns Typed unavailable-Vault error.
 */
function vaultUnavailableError(): ProviderSubscriptionAccountError {
  return new ProviderSubscriptionAccountError(
    'provider_subscription_vault_unavailable',
    'Provider subscription Vault is unavailable.'
  );
}

/**
 * Creates the fixed failed-closed persistence failure.
 *
 * @returns Typed persistence error.
 */
function persistenceError(cause?: unknown): ProviderSubscriptionAccountError {
  return new ProviderSubscriptionAccountError(
    'provider_subscription_persistence_failed',
    'Provider subscription persistence failed.',
    cause === undefined ? undefined : { cause }
  );
}
