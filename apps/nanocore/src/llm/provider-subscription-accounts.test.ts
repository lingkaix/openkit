// openkit-test-platform: posix

import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Worker } from 'node:worker_threads';
import {
  type AuthInteraction,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  ModelsError,
  type MutableModels,
  type OAuthCredential,
  type StreamOptions,
} from '@earendil-works/pi-ai';
import { allocateEntityId, workspaceIdForOwner } from '@openkit/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { listServerAuditEvents } from '../audit-events.js';
import {
  listServerCapabilityCalls,
  listWorkspaceCapabilityCalls,
} from '../capability/usage-ledger.js';
import { createRuntimeConfigManager, loadRuntimeConfig } from '../config/runtime-config.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import type { ResolvedLLMProviderConfig } from '../providers/llm-config.js';
import { ProviderRegistry } from '../providers/registry.js';
import { WorkerControlGateway } from '../runtime/worker-control-gateway.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import type { CoreDb } from '../storage/db.js';
import { openCoreDb, openWorkspaceDb } from '../storage/db.js';
import { applyMigrations } from '../storage/migrate.js';
import { vaultFixtureFile } from '../storage/test-support/vault-owner-files.js';
import { nativeProductScope } from '../storage/workspace-file-records.js';
import { createTestAgentSetup } from '../test-support/agent-environment.js';
import { createApp } from '../test-support/app.js';
import { createDemoStore } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { operationRequest } from '../test-support/operation-request.js';
import { resolveAgentEnvironmentPackage } from '../test-support/prepared-agent-environment.js';
import { schedulerFixtureInput } from '../test-support/scheduler-admissions.js';
import {
  createTestServerWorkStore,
  testServerWorkOptions,
} from '../test-support/server-work-store.js';
import { shutdownTestStoreWorker } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { type VaultBackend, VaultBackendError } from '../vault/vault-backend.js';
import { createVaultGrant } from '../vault/vault-grants.js';
import { closeRevokedCredentialBindings } from '../vault/vault-operation-implementations.js';
import {
  createVaultReference,
  getVaultReference,
  revokeVaultReference,
} from '../vault/vault-references.js';
import type { VaultUnlockState } from '../vault/vault-unlock-state.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import { listVaultUseRecords } from '../vault/vault-use-records.js';
import { createVaultInjectionPlan } from '../vault-injection-plans.js';
import { createVaultInjectionReceipt } from '../vault-injection-receipts.js';
import { dispatchLogicalModel } from './gateway-routes.js';
import { resolveLogicalModel, resolveLogicalModelCatalog } from './logical-models.js';
import { PiAiGatewayClient } from './pi-ai-client.js';
import { LLMGatewayProviderDispatcher } from './provider-dispatcher.js';
import {
  ProviderSubscriptionAccountError,
  ProviderSubscriptionAccountManager,
  type ProviderSubscriptionAccountPair,
  type ProviderSubscriptionAccountSnapshot,
  type ProviderSubscriptionPairHandle,
} from './provider-subscription-accounts.js';
import { createProviderSubscriptionOperationImplementations } from './provider-subscription-operation-implementations.js';

const durability = vi.hoisted(() => ({
  paths: new Map<number, string>(),
  events: [] as Array<{
    op: 'sync' | 'rename';
    path: string;
    from?: string;
    directory?: boolean;
    mode?: number;
  }>,
  fail: undefined as ((path: string, directory: boolean) => boolean) | undefined,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    openSync: ((...args: Parameters<typeof actual.openSync>) => {
      const descriptor = actual.openSync(...args);
      durability.paths.set(descriptor, String(args[0]));
      return descriptor;
    }) as typeof actual.openSync,
    closeSync: ((descriptor: number) => {
      durability.paths.delete(descriptor);
      return actual.closeSync(descriptor);
    }) as typeof actual.closeSync,
    fsyncSync: ((descriptor: number) => {
      const path = durability.paths.get(descriptor) ?? '<untracked>';
      const directory = actual.fstatSync(descriptor).isDirectory();
      durability.events.push({
        op: 'sync',
        path,
        directory,
        mode: actual.fstatSync(descriptor).mode & 0o777,
      });
      if (durability.fail?.(path, directory)) throw new Error('Injected publication sync failure');
      return actual.fsyncSync(descriptor);
    }) as typeof actual.fsyncSync,
    renameSync: ((
      from: Parameters<typeof actual.renameSync>[0],
      to: Parameters<typeof actual.renameSync>[1]
    ) => {
      durability.events.push({ op: 'rename', from: String(from), path: String(to) });
      return actual.renameSync(from, to);
    }) as typeof actual.renameSync,
  };
});

const DEFAULT_TIME = '2026-07-23T00:00:00.000Z';
const PERSISTENCE_ERROR = {
  code: 'provider_subscription_persistence_failed',
  message: 'Provider subscription persistence failed.',
} as const;
const PROJECTION_ERROR = {
  code: 'provider_subscription_projection_failed',
  message: 'Provider subscription projection failed.',
} as const;
const SLOT_ERROR = {
  code: 'provider_subscription_account_slot_invalid',
  message: 'Account slot id is invalid.',
} as const;
const PROVIDER_ERROR = {
  code: 'provider_subscription_provider_not_found',
  message: 'Subscription provider not found.',
} as const;
const LOCKED_ERROR = {
  code: 'provider_subscription_vault_locked',
  message: 'Provider subscription Vault is locked.',
} as const;
const ACCOUNT_EXISTS_ERROR = {
  code: 'provider_subscription_account_exists',
  message: 'Provider subscription account already exists.',
} as const;
const ACCOUNT_NOT_FOUND_ERROR = {
  code: 'provider_subscription_account_not_found',
  message: 'Provider subscription account not found.',
} as const;
const LOGIN_ACTIVE_ERROR = {
  code: 'provider_subscription_login_active',
  message: 'A login interaction is already active for this account.',
} as const;
const PROVIDER_UNAVAILABLE_ERROR = {
  code: 'provider_subscription_provider_unavailable',
  message: 'Subscription provider is unavailable.',
} as const;
const VAULT_UNAVAILABLE_ERROR = {
  code: 'provider_subscription_vault_unavailable',
  message: 'Provider subscription Vault is unavailable.',
} as const;
const LOGIN_ERROR_MESSAGE = 'Provider subscription login failed.';

/** One strict durable account record used by direct authority fixtures. */
interface AccountRecord {
  /** Durable schema discriminator. */
  readonly schemaVersion: 1;
  /** Subscription provider that owns the account. */
  readonly subscriptionProviderId: ProviderSubscriptionAccountPair['subscriptionProviderId'];
  /** Provider-scoped account slot id. */
  readonly accountSlotId: string;
  /** Immutable creation timestamp. */
  readonly createdAt: string;
  /** Monotonic last-update timestamp. */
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
  readonly status: 'logged_out' | 'pending' | 'logged_in' | 'unavailable' | 'error';
  /** Required only for unavailable and error projections. */
  readonly message?: string;
}

/** Mutable deterministic clock queue owned by one test fixture. */
interface TestClock {
  /** Returns the next queued timestamp or the most recently selected timestamp. */
  readonly now: () => string;
  /** Replaces the queue and fallback timestamp for the next operation. */
  readonly use: (...timestamps: string[]) => void;
}

/** Real Core, Vault, filesystem, and manager fixture used by every manager test. */
interface ProviderSubscriptionFixture {
  /** Temporary NanoCore data root. */
  readonly dataRoot: string;
  /** Migrated Core database under the data root. */
  readonly coreDb: CoreDb;
  /** Real encrypted-file Vault unlock state. */
  readonly vaultState: VaultUnlockState;
  /** Manager under test. */
  readonly manager: ProviderSubscriptionAccountManager;
  /** Creates a fresh process-local manager generation over the same durable authorities. */
  readonly createManager: () => ProviderSubscriptionAccountManager;
  /** Deterministic operation clock. */
  readonly clock: TestClock;
  /** Queues deterministic fresh Vault reference ids. */
  readonly queueReferenceIds: (...referenceIds: string[]) => void;
  /** Returns the dynamically selected backend. */
  readonly backend: () => VaultBackend;
  /** Returns how many times the manager requested the dynamic backend. */
  readonly backendGetterCalls: () => number;
  /** Clears the manager backend-getter call counter. */
  readonly resetBackendGetterCalls: () => void;
  /** Replaces or clears the test-only dynamic backend projection. */
  readonly replaceBackend: (backend?: VaultBackend) => void;
  /** Closes the database and removes the temporary data root. */
  readonly close: () => void;
}

/** Exact raw authority snapshot used to prove failed reads do not repair state. */
interface AuthoritySnapshot {
  /** Raw provider-subscription filesystem tree. */
  readonly accountTree: readonly [string, string][];
  /** Generic Core Vault reference rows. */
  readonly coreReferences: readonly Record<string, unknown>[];
  /** Non-secret encrypted-file Vault inventory. */
  readonly vaultInventory: ReturnType<VaultBackend['listReferences']>;
}

/** One externally released promise gate for deterministic concurrency tests. */
interface DeferredGate {
  /** Promise awaited by gated work. */
  readonly promise: Promise<void>;
  /** Releases the waiting promise. */
  readonly resolve: () => void;
}

/** Public device-code state owned by one manager login interaction. */
interface ManagerLoginInteraction {
  /** OpenKit-owned process-local identifier. */
  readonly interactionId: string;
  /** Only accepted login mode. */
  readonly mode: 'device_code';
  /** Provider-owned device user code. */
  readonly userCode: string;
  /** Sanitized absolute provider verification URL. */
  readonly verificationUrl: string;
  /** Optional provider-derived expiry timestamp. */
  readonly expiresAt?: string;
}

/** Sanitized manager status with one optional process-local interaction. */
type ManagerLifecycleSnapshot = ProviderSubscriptionAccountSnapshot & {
  /** Present only while the exact login interaction is active. */
  readonly interaction?: ManagerLoginInteraction;
};

/** Focused lifecycle surface moving interaction state into the existing manager pair owner. */
interface ManagerLifecycleOperations {
  /** Starts one pair-scoped stock-provider device-code login. */
  readonly startLogin: (pair: ProviderSubscriptionAccountPair) => Promise<ManagerLifecycleSnapshot>;
  /** Cancels and settles the exact active interaction. */
  readonly cancelLogin: (
    pair: ProviderSubscriptionAccountPair,
    interactionId: string
  ) => Promise<ManagerLifecycleSnapshot>;
  /** Returns durable status plus manager-owned process-local state. */
  readonly getStatus: (pair: ProviderSubscriptionAccountPair) => Promise<ManagerLifecycleSnapshot>;
  /** Settles active login and removes the latest credential. */
  readonly logout: (pair: ProviderSubscriptionAccountPair) => Promise<ManagerLifecycleSnapshot>;
}

const fixtures = new Set<ProviderSubscriptionFixture>();
const extraTemporaryRoots = new Set<string>();

afterEach(async () => {
  await shutdownTestStoreWorker();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();

  for (const fixture of fixtures) {
    fixture.close();
  }
  fixtures.clear();

  for (const root of extraTemporaryRoots) {
    rmSync(root, { force: true, recursive: true });
  }
  extraTemporaryRoots.clear();
});

/**
 * Creates one provider-slot pair.
 *
 * @param accountSlotId Provider-scoped slot id.
 * @param subscriptionProviderId Subscription provider id.
 * @returns Exact pair input for manager operations.
 */
function accountPair(
  accountSlotId: string,
  subscriptionProviderId: ProviderSubscriptionAccountPair['subscriptionProviderId'] = 'openai-codex'
): ProviderSubscriptionAccountPair {
  return { accountSlotId, subscriptionProviderId };
}

/**
 * Creates one deterministic timestamp queue.
 *
 * @returns Mutable queue-backed test clock.
 */
function createTestClock(): TestClock {
  let fallback = DEFAULT_TIME;
  let queue: string[] = [];

  return {
    now: () => queue.shift() ?? fallback,
    use: (...timestamps) => {
      if (timestamps.length === 0) {
        throw new Error('A deterministic fixture timestamp is required.');
      }
      queue = [...timestamps];
      fallback = timestamps.at(-1) ?? fallback;
    },
  };
}

/**
 * Creates one migrated Core database and unlocked encrypted-file Vault fixture.
 *
 * @param onReferenceRevoked External runtime effect when that effect is the test's subject.
 * @returns Real provider-subscription manager fixture.
 */
function createFixture(
  onReferenceRevoked?: (referenceId: string) => Promise<void>
): ProviderSubscriptionFixture {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-provider-subscription-'));
  const coreDb = openCoreDb(dataRoot);
  applyMigrations(coreDb);
  const clock = createTestClock();
  const vaultState = createVaultUnlockState({
    backendKind: 'encrypted-file',
    now: clock.now,
    storeDir: join(dataRoot, 'server', 'vault'),
  });
  vaultState.unlock({ masterKey: Buffer.alloc(32, 23) });
  const referenceIds: string[] = [];
  let replacementBackend: VaultBackend | undefined;
  let backendGetterCallCount = 0;
  const backend = (): VaultBackend => replacementBackend ?? vaultState.backend();
  const managerBackend = (): VaultBackend => {
    backendGetterCallCount += 1;
    return backend();
  };
  /** Creates one uncached manager generation over the fixture authorities. */
  const createManager = (): ProviderSubscriptionAccountManager =>
    new ProviderSubscriptionAccountManager({
      coreDb,
      createReferenceId: () => {
        const referenceId = referenceIds.shift();
        if (!referenceId) {
          throw new Error('A deterministic fixture reference id is required.');
        }
        return referenceId;
      },
      now: clock.now,
      vaultBackend: managerBackend,
      onReferenceRevoked:
        onReferenceRevoked ??
        ((referenceId) => closeRevokedCredentialBindings({ coreDb }, { referenceId })),
    });
  const manager = createManager();
  const fixture: ProviderSubscriptionFixture = {
    backend,
    backendGetterCalls: () => backendGetterCallCount,
    clock,
    close: () => {
      if (coreDb.sqlite.open) {
        coreDb.sqlite.close();
      }
      rmSync(dataRoot, { force: true, recursive: true });
    },
    coreDb,
    createManager,
    dataRoot,
    manager,
    queueReferenceIds: (...ids) => referenceIds.push(...ids),
    replaceBackend: (next) => {
      replacementBackend = next;
    },
    resetBackendGetterCalls: () => {
      backendGetterCallCount = 0;
    },
    vaultState,
  };

  assertFrozenManagerSurface(manager);
  fixtures.add(fixture);
  return fixture;
}

/**
 * Freezes the manager methods and typed pair-handle surface required by WP2.
 *
 * @param manager Manager instance whose public methods must remain present.
 */
function assertFrozenManagerSurface(manager: ProviderSubscriptionAccountManager): void {
  const methods = [
    manager.createAccount,
    manager.updateAccount,
    manager.deleteAccount,
    manager.listAccounts,
    manager.getPairHandle,
    manager.reconcileAccount,
    manager.reconcileAll,
  ];
  const handleType: ProviderSubscriptionPairHandle | undefined = undefined;

  expect(methods).toHaveLength(7);
  void handleType;
}

/**
 * Returns the exact durable account directory.
 *
 * @param dataRoot NanoCore data root.
 * @param pair Provider-slot pair.
 * @returns Exact provider account directory path.
 */
function accountDirectory(dataRoot: string, pair: ProviderSubscriptionAccountPair): string {
  return join(
    dataRoot,
    'server',
    'files',
    'provider-subscriptions',
    pair.subscriptionProviderId,
    'accounts',
    pair.accountSlotId
  );
}

/**
 * Returns the exact durable account record path.
 *
 * @param dataRoot NanoCore data root.
 * @param pair Provider-slot pair.
 * @returns Exact account.json path.
 */
function accountPath(dataRoot: string, pair: ProviderSubscriptionAccountPair): string {
  return join(accountDirectory(dataRoot, pair), 'account.json');
}

/**
 * Creates a strict unbound account record for direct authority fixtures.
 *
 * @param pair Provider-slot pair.
 * @param overrides Explicit record overrides.
 * @returns Strict version-1 account record.
 */
function validAccountRecord(
  pair: ProviderSubscriptionAccountPair,
  overrides: Partial<AccountRecord> = {}
): AccountRecord {
  return {
    accountSlotId: pair.accountSlotId,
    createdAt: DEFAULT_TIME,
    schemaVersion: 1,
    status: 'logged_out',
    subscriptionProviderId: pair.subscriptionProviderId,
    updatedAt: DEFAULT_TIME,
    ...overrides,
  };
}

/**
 * Writes raw bytes to one direct account authority path.
 *
 * @param dataRoot NanoCore data root.
 * @param pair Provider-slot pair.
 * @param bytes Exact bytes to write.
 */
function writeRawAccount(
  dataRoot: string,
  pair: ProviderSubscriptionAccountPair,
  bytes: string | Uint8Array
): void {
  mkdirSync(accountDirectory(dataRoot, pair), { recursive: true });
  writeFileSync(accountPath(dataRoot, pair), bytes);
}

/**
 * Writes one JSON account authority record.
 *
 * @param dataRoot NanoCore data root.
 * @param pair Provider-slot pair.
 * @param record JSON value to serialize.
 */
function writeAccountJson(
  dataRoot: string,
  pair: ProviderSubscriptionAccountPair,
  record: unknown
): void {
  writeRawAccount(dataRoot, pair, `${JSON.stringify(record, null, 2)}\n`);
}

/**
 * Reads one account authority as parsed JSON.
 *
 * @param dataRoot NanoCore data root.
 * @param pair Provider-slot pair.
 * @returns Parsed account record.
 */
function readAccountJson(
  dataRoot: string,
  pair: ProviderSubscriptionAccountPair
): Record<string, unknown> {
  return JSON.parse(readFileSync(accountPath(dataRoot, pair), 'utf8')) as Record<string, unknown>;
}

/**
 * Reads the account subtree as stable relative-path and base64-byte pairs.
 *
 * @param dataRoot NanoCore data root.
 * @returns Stable raw account subtree snapshot.
 */
function readAccountTree(dataRoot: string): readonly [string, string][] {
  const root = join(dataRoot, 'server', 'files', 'provider-subscriptions');
  const rows: Array<[string, string]> = [];

  /**
   * Walks one non-symlink directory without following external targets.
   *
   * @param directory Directory to inspect.
   * @param relativeDirectory Relative directory used in snapshot keys.
   */
  function walk(directory: string, relativeDirectory: string): void {
    for (const name of readdirSync(directory).sort()) {
      const path = join(directory, name);
      const relativePath = join(relativeDirectory, name);
      const stat = lstatSync(path);

      if (stat.isSymbolicLink()) {
        rows.push([relativePath, `symlink:${readFileSync(path, 'utf8')}`]);
      } else if (stat.isDirectory()) {
        rows.push([`${relativePath}/`, 'directory']);
        walk(path, relativePath);
      } else {
        rows.push([relativePath, readFileSync(path).toString('base64')]);
      }
    }
  }

  if (existsSync(root)) {
    walk(root, '.');
  }
  return rows;
}

/**
 * Reads all three durable authorities except append-only audit evidence.
 *
 * @param fixture Real manager fixture.
 * @returns Stable account, Core-reference, and Vault inventory snapshot.
 */
function authoritySnapshot(fixture: ProviderSubscriptionFixture): AuthoritySnapshot {
  const coreReferences = fixture.coreDb.sqlite
    .prepare('SELECT * FROM vault_references ORDER BY reference_id ASC')
    .all() as Record<string, unknown>[];

  return {
    accountTree: readAccountTree(fixture.dataRoot),
    coreReferences,
    vaultInventory: fixture.backend().listReferences(),
  };
}

/**
 * Captures and verifies one typed fixed-message manager error.
 *
 * @param operation Operation expected to reject.
 * @param expected Stable error code and fixed message.
 * @returns Captured typed error.
 */
async function expectAccountError(
  operation: () => Promise<unknown>,
  expected: { readonly code: string; readonly message: string }
): Promise<ProviderSubscriptionAccountError> {
  let failure: unknown;

  try {
    await operation();
  } catch (error) {
    failure = error;
  }

  expect(failure).toBeInstanceOf(ProviderSubscriptionAccountError);
  expect(failure).toMatchObject(expected);
  expect((failure as Error).message).toBe(expected.message);
  return failure as ProviderSubscriptionAccountError;
}

/**
 * Creates a complete OAuth credential with provider-private extra fields.
 *
 * @param suffix Stable value suffix.
 * @returns Complete OAuth credential fixture.
 */
function oauthCredential(suffix: string): OAuthCredential {
  return {
    access: `access-${suffix}`,
    accountId: `account-${suffix}`,
    expires: Date.parse('2027-08-23T00:00:00.000Z'),
    refresh: `refresh-${suffix}`,
    scope: ['openid', 'profile'],
    type: 'oauth',
  };
}

/**
 * Creates the exact generic Core row required by one provider-subscription reference.
 *
 * @param fixture Real manager fixture.
 * @param referenceId Vault reference id.
 */
async function createExactCoreReference(
  fixture: ProviderSubscriptionFixture,
  referenceId: string
): Promise<void> {
  await createVaultReference(fixture.coreDb, {
    backendKind: 'encrypted-file',
    backendLocator: `encrypted-file://server/vault/${referenceId}`,
    displayName: 'Provider subscription credential',
    now: fixture.clock.now,
    ownerScope: 'server',
    referenceId,
    secretKind: 'provider-subscription-oauth',
  });
}

/**
 * Creates one exact live account, Core row, and encrypted-file credential.
 *
 * @param fixture Real manager fixture.
 * @param pair Provider-slot pair.
 * @param referenceId Vault reference id.
 * @param credential OAuth credential material.
 */
async function createLivePair(
  fixture: ProviderSubscriptionFixture,
  pair: ProviderSubscriptionAccountPair,
  referenceId: string,
  credential: OAuthCredential = oauthCredential(referenceId)
): Promise<void> {
  writeAccountJson(
    fixture.dataRoot,
    pair,
    validAccountRecord(pair, {
      status: 'logged_in',
      vaultReferenceId: referenceId,
    })
  );
  await createExactCoreReference(fixture, referenceId);
  fixture.backend().store({
    material: JSON.stringify(credential),
    metadata: {
      ownerScope: 'server',
      providerSubscriptionAccount: pair,
    },
    referenceId,
  });
}

/**
 * Creates one exact live authority triple with caller-selected stored material.
 *
 * @param fixture Real manager fixture.
 * @param pair Provider-slot pair.
 * @param referenceId Vault reference id.
 * @param material Exact material string stored only by the encrypted-file backend.
 */
async function createLiveMaterialPair(
  fixture: ProviderSubscriptionFixture,
  pair: ProviderSubscriptionAccountPair,
  referenceId: string,
  material: string
): Promise<void> {
  writeAccountJson(
    fixture.dataRoot,
    pair,
    validAccountRecord(pair, { status: 'logged_in', vaultReferenceId: referenceId })
  );
  await createExactCoreReference(fixture, referenceId);
  fixture.backend().store({
    material,
    metadata: { ownerScope: 'server', providerSubscriptionAccount: pair },
    referenceId,
  });
}

/**
 * Converts one live pair into immutable completed tombstone history.
 *
 * @param fixture Real manager fixture.
 * @param pair Provider-slot pair.
 * @param referenceId Vault reference id.
 */
async function createCompletedHistory(
  fixture: ProviderSubscriptionFixture,
  pair: ProviderSubscriptionAccountPair,
  referenceId: string
): Promise<void> {
  await createLivePair(fixture, pair, referenceId);
  fixture.backend().revoke({ referenceId });
  await revokeVaultReference(fixture.coreDb, { now: fixture.clock.now, referenceId });
  rmSync(accountDirectory(fixture.dataRoot, pair), { force: true, recursive: true });
}

const CASCADE_WORKSPACE_ID = 'ws_00000000-0000-7000-8000-000000000001';
const WRONG_OWNER_WORKSPACE_ID = 'ws_00000000-0000-769e-b6a6-c9fdf1f7d7d9';
const WRONG_OWNER_USER_ID = 'usr_00000000-0000-7a95-af2d-863b23e018b3';

/**
 * Replaces selected generic Core reference fields for a failed-closed fixture.
 *
 * @param fixture Real manager fixture.
 * @param referenceId Vault reference id.
 * @param assignments SQL assignment fragment containing test-owned literals only.
 */
function mutateCoreReference(
  fixture: ProviderSubscriptionFixture,
  referenceId: string,
  assignments: string
): void {
  fixture.coreDb.sqlite
    .prepare(`UPDATE vault_references SET ${assignments} WHERE reference_id = ?`)
    .run(referenceId);
}

/**
 * Places one Core-published reference row into a non-Server Vault owner store for refusal testing.
 *
 * @param fixture Real manager fixture.
 * @param referenceId Vault reference id.
 * @param ownerId Workspace or User identity whose physical SQLite store receives the row.
 * @param keepCore Whether to keep the original Core row so both stores claim the reference.
 */
function placeCoreReferenceInOwnerStore(
  fixture: ProviderSubscriptionFixture,
  referenceId: string,
  ownerId: string,
  keepCore: boolean
): void {
  const row = fixture.coreDb.sqlite
    .prepare('SELECT * FROM vault_references WHERE reference_id = ?')
    .get(referenceId) as Record<string, unknown>;
  const target = vaultFixtureFile(fixture.coreDb, ownerId);
  const columns = (
    target.prepare('PRAGMA table_info(vault_references)').all() as Array<{ readonly name: string }>
  )
    .map((column) => column.name)
    .filter((name) => name in row);
  target
    .prepare(
      `INSERT INTO vault_references (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`
    )
    .run(...columns.map((name) => row[name]));
  if (!keepCore) {
    deleteCoreReference(fixture, referenceId);
  }
}

/**
 * Deletes one generic Core reference row for a missing-authority fixture.
 *
 * @param fixture Real manager fixture.
 * @param referenceId Vault reference id.
 */
function deleteCoreReference(fixture: ProviderSubscriptionFixture, referenceId: string): void {
  fixture.coreDb.sqlite
    .prepare('DELETE FROM vault_references WHERE reference_id = ?')
    .run(referenceId);
}

/**
 * Creates an account and stores its first OAuth credential through the real manager handle.
 *
 * @param fixture Real manager fixture.
 * @param pair Provider-slot pair.
 * @param referenceId Deterministic fresh Vault reference id.
 * @param credential OAuth credential to persist.
 * @returns Cached pair handle used for the store.
 */
async function createStoredPair(
  fixture: ProviderSubscriptionFixture,
  pair: ProviderSubscriptionAccountPair,
  referenceId: string,
  credential: OAuthCredential = oauthCredential(referenceId)
): Promise<ProviderSubscriptionPairHandle> {
  fixture.queueReferenceIds(referenceId);
  await fixture.manager.createAccount(pair);
  const handle = await fixture.manager.getPairHandle(pair);
  await handle.credentials.modify(pair.subscriptionProviderId, async () => credential);
  return handle;
}

/**
 * Creates generic Vault grant, injection-plan, and receipt dependents for one reference.
 *
 * @param fixture Real manager fixture.
 * @param referenceId Vault reference id.
 * @param suffix Stable dependent-record suffix.
 */
async function createReferenceCascade(
  fixture: ProviderSubscriptionFixture,
  referenceId: string,
  suffix: string
): Promise<void> {
  const grantId = testEntityId('grant', `grant_${suffix}`);
  const planId = `plan_${suffix}`;
  if (!existsSync(join(fixture.dataRoot, 'workspaces', CASCADE_WORKSPACE_ID))) {
    await createDemoStore({ dataRoot: fixture.dataRoot });
  }

  await createVaultGrant(fixture.coreDb, {
    allowedInjectionPaths: ['runtime-file'],
    grantId,
    lifetime: 'turn',
    ownerScope: 'workspace',
    vaultReferenceId: referenceId,
    workspaceId: CASCADE_WORKSPACE_ID,
  });
  await createVaultInjectionPlan(fixture.coreDb, {
    backendCapabilityRequirement: 'encrypted-file:resolve',
    expirationBehavior: 'delete-on-turn-end',
    grantId,
    injectionVisibility: 'runtime-file',
    planId,
    redactionRule: 'path-only',
    revocationBehavior: 'mark-session-stale',
    targetPath: `/openkit/secrets/${suffix}`,
  });
  await createVaultInjectionReceipt(fixture.coreDb, {
    launchId: testEntityId('launch', `session_${suffix}`),
    backendSummary: `encrypted-file:${referenceId}:v1`,
    grantId,
    injectedAt: DEFAULT_TIME,
    planId,
    receiptId: `receipt_${suffix}`,
    revocationStatus: 'active',
  });
}

/**
 * Reads the exact cascade statuses for one test-owned dependent set.
 *
 * @param fixture Real manager fixture.
 * @param suffix Stable dependent-record suffix.
 * @returns Grant, plan, and receipt status projection.
 */
function readCascadeStatuses(
  fixture: ProviderSubscriptionFixture,
  suffix: string
): { readonly grant: string; readonly plan: string; readonly receipt: string } {
  const grantId = testEntityId('grant', `grant_${suffix}`);
  const planId = `plan_${suffix}`;
  const receiptId = `receipt_${suffix}`;
  const grant = vaultFixtureFile(fixture.coreDb, CASCADE_WORKSPACE_ID)
    .prepare('SELECT status FROM vault_grants WHERE grant_id = ?')
    .get(grantId) as { readonly status: string };
  const plan = fixture.coreDb.sqlite
    .prepare('SELECT status FROM vault_injection_plans WHERE plan_id = ?')
    .get(planId) as { readonly status: string };
  const receipt = fixture.coreDb.sqlite
    .prepare('SELECT revocation_status FROM vault_injection_receipts WHERE receipt_id = ?')
    .get(receiptId) as { readonly revocation_status: string };

  return {
    grant: grant.status,
    plan: plan.status,
    receipt: receipt.revocation_status,
  };
}

/**
 * Creates one manually released promise gate.
 *
 * @returns Deferred gate for deterministic mutation ordering.
 */
function deferredGate(): DeferredGate {
  let release: (() => void) | undefined;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });

  return {
    promise,
    resolve: () => release?.(),
  };
}

/**
 * Views the manager through the focused lifecycle methods required by the accepted repair.
 *
 * @param manager Provider-subscription manager under test.
 * @returns Expected manager-owned login, status, cancellation, and logout surface.
 */
function lifecycleOperations(
  manager: ProviderSubscriptionAccountManager
): ManagerLifecycleOperations {
  return manager as unknown as ManagerLifecycleOperations;
}

/**
 * Returns the pair's stock provider-owned OAuth implementation.
 *
 * @param handle Existing pair-scoped Models handle.
 * @param pair Provider-slot identity selecting the stock provider.
 * @returns Provider OAuth implementation used directly by manager login.
 */
function requireProviderOAuth(
  handle: ProviderSubscriptionPairHandle,
  pair: ProviderSubscriptionAccountPair
) {
  const oauth = handle.models.getProvider(pair.subscriptionProviderId)?.auth.oauth;
  if (!oauth) {
    throw new Error(`Fixture provider has no OAuth login: ${pair.subscriptionProviderId}`);
  }
  return oauth;
}

/**
 * Captures console arguments without serializing or emitting them.
 *
 * @param captured Destination rows for intercepted console arguments.
 * @returns Console-compatible capture callback.
 */
function captureConsole(captured: unknown[][]): (...args: unknown[]) => void {
  return (...args) => captured.push(args);
}

/**
 * Projects every own Error property, including non-enumerable fields and nested causes.
 *
 * @param error Arbitrary thrown value to serialize as redaction evidence.
 * @returns Complete recursively serializable error projection.
 */
function completeErrorProjection(error: unknown): unknown {
  if (!(error instanceof Error)) {
    return error;
  }

  const projection: Record<string, unknown> = {};
  const record = error as unknown as Record<string, unknown>;
  for (const name of Object.getOwnPropertyNames(error)) {
    projection[name] = record[name];
  }
  for (const [name, value] of Object.entries(error)) {
    projection[name] = value;
  }
  if ('cause' in error) {
    projection.cause = completeErrorProjection(error.cause);
  }
  return projection;
}

/**
 * Finds literal UTF-8 canary byte sequences in regular files without decoding ciphertext.
 *
 * @param dataRoot Data root to scan recursively.
 * @param canaries Literal canary strings that must not be present.
 * @returns Relative file and canary pairs for every literal byte match.
 */
function findLiteralCanaryBytes(dataRoot: string, canaries: readonly string[]): string[] {
  const matches: string[] = [];

  /**
   * Scans one directory without following symbolic links.
   *
   * @param directory Absolute directory to inspect.
   * @param relativeDirectory Relative directory used in findings.
   */
  function scan(directory: string, relativeDirectory: string): void {
    for (const name of readdirSync(directory).sort()) {
      const path = join(directory, name);
      const relativePath = join(relativeDirectory, name);
      const stat = lstatSync(path);

      if (stat.isDirectory()) {
        scan(path, relativePath);
        continue;
      }
      if (!stat.isFile()) {
        continue;
      }

      const bytes = readFileSync(path);
      for (const canary of canaries) {
        if (bytes.includes(Buffer.from(canary, 'utf8'))) {
          matches.push(`${relativePath}:${canary}`);
        }
      }
    }
  }

  scan(dataRoot, '.');
  return matches;
}

/** Writes real bound and independent Provider tiers for availability observations. */
function writeAvailabilitySupply(fixture: ProviderSubscriptionFixture): void {
  const configRoot = join(fixture.dataRoot, 'config');
  mkdirSync(join(configRoot, 'providers'), { recursive: true });
  writeFileSync(
    join(configRoot, 'providers', 'bound.provider.jsonc'),
    JSON.stringify({
      schemaVersion: 1,
      id: 'bound',
      displayName: 'Bound',
      kind: 'oauth',
      vendor: 'openai-codex',
      models: ['gpt-5.1'],
      extensions: { openkit: { subscriptionAccount: { accountSlotId: 'availability' } } },
    })
  );
  writeFileSync(
    join(configRoot, 'providers', 'independent.provider.jsonc'),
    JSON.stringify({
      schemaVersion: 1,
      id: 'independent',
      displayName: 'Independent',
      kind: 'local',
      vendor: 'openai',
      models: ['gpt-5.1'],
    })
  );
  writeFileSync(
    join(configRoot, 'gateway.jsonc'),
    JSON.stringify({
      schemaVersion: 1,
      logicalModels: [
        {
          id: 'bound-tier',
          displayName: 'Bound',
          contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
          routes: [{ id: 'bound-route', providerProfileId: 'bound', providerModel: 'gpt-5.1' }],
        },
        {
          id: 'independent-tier',
          displayName: 'Independent',
          contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
          routes: [
            { id: 'independent-route', providerProfileId: 'independent', providerModel: 'gpt-5.1' },
          ],
        },
      ],
    })
  );
}

describe('ProviderSubscriptionAccountManager', () => {
  it('deletes a bound slot without rewriting its profile or logical routes', async () => {
    const fixture = createFixture();
    const pair = accountPair('availability');
    await createStoredPair(fixture, pair, 'vault_00000000-0000-7932-8b35-9939dfc7ad68');
    writeAvailabilitySupply(fixture);
    const paths = ['providers/bound.provider.jsonc', 'gateway.jsonc'].map((path) =>
      join(fixture.dataRoot, 'config', path)
    );
    const before = paths.map((path) => readFileSync(path));
    await fixture.manager.deleteAccount(pair);
    expect(paths.map((path) => readFileSync(path))).toEqual(before);
    expect(
      existsSync(
        join(
          fixture.dataRoot,
          'server/files/provider-subscriptions',
          pair.subscriptionProviderId,
          'accounts',
          pair.accountSlotId,
          'account.json'
        )
      )
    ).toBe(false);
    expect(
      getVaultReference(fixture.coreDb, 'vault_00000000-0000-7932-8b35-9939dfc7ad68')?.status
    ).toBe('revoked');
  });

  it('reads live Gateway availability without resolving secrets or writing Vault-use records', async () => {
    const fixture = createFixture();
    try {
      await createStoredPair(
        fixture,
        accountPair('availability'),
        'vault_00000000-0000-703a-aeb4-741e70ca0b46'
      );
      writeAvailabilitySupply(fixture);
      const before = listVaultUseRecords(fixture.coreDb);
      const resolves = vi.spyOn(fixture.backend(), 'resolve');
      const manager = createRuntimeConfigManager({
        dataRoot: fixture.dataRoot,
        subscriptionAccounts: fixture.manager,
      });
      const app = createApp({
        dataRoot: fixture.dataRoot,
        coreDb: fixture.coreDb,
        runtimeConfigManager: manager,
        providerSubscriptionAccountManager: fixture.manager,
      });
      const discovery = await app.request('/v1/models');
      expect(discovery.status).toBe(200);
      expect(await discovery.json()).toMatchObject({
        data: expect.arrayContaining([expect.objectContaining({ id: 'bound-tier' })]),
      });
      const snapshot = manager.current();
      expect(
        resolveLogicalModel(
          snapshot.gatewayConfig,
          snapshot.providerRegistry,
          'bound-tier',
          fixture.manager
        )
      ).toMatchObject({ routes: [{ available: true }] });
      expect((await manager.reload({ mode: 'safe' })).status).toBe('applied');
      expect(listVaultUseRecords(fixture.coreDb)).toEqual(before);
      expect(resolves).not.toHaveBeenCalled();
    } finally {
      fixture.close();
    }
  });

  it('keeps independent tiers discoverable and dispatchable when one account is corrupt', async () => {
    const fixture = createFixture();
    try {
      const pair = accountPair('availability');
      await createStoredPair(fixture, pair, 'vault_00000000-0000-737c-8912-8e1270803e33');
      writeAvailabilitySupply(fixture);
      writeFileSync(accountPath(fixture.dataRoot, pair), '{ corrupt account');
      const dispatched = vi.fn(async () => ({
        id: 'independent-result',
        object: 'chat.completion',
        created: 1,
        model: 'gpt-5.1',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'independent' },
            finish_reason: 'stop',
          },
        ],
      }));
      const manager = createRuntimeConfigManager({
        dataRoot: fixture.dataRoot,
        subscriptionAccounts: fixture.manager,
      });
      const app = createApp({
        dataRoot: fixture.dataRoot,
        coreDb: fixture.coreDb,
        providerSubscriptionAccountManager: fixture.manager,
        runtimeConfigManager: manager,
        store: await createTestServerWorkStore(fixture.coreDb, manager),
        llmGatewayDispatcher: {
          createChatCompletion: dispatched,
        } as unknown as LLMGatewayProviderDispatcher,
      });
      const discovery = await app.request('/v1/models');
      expect(discovery.status).toBe(200);
      expect(await discovery.json()).toMatchObject({
        data: [expect.objectContaining({ id: 'independent-tier' })],
      });
      const response = await app.request('/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'independent-tier',
          messages: [{ role: 'user', content: 'hello' }],
        }),
      });
      expect(response.status).toBe(200);
      expect(dispatched).toHaveBeenCalledTimes(1);
      expect(fixture.manager.gatewayUnavailableReason(pair)).toBe(
        'subscription_account_integrity_unavailable'
      );
      await expect(fixture.manager.getStatus(pair)).rejects.toMatchObject({
        code: 'provider_subscription_persistence_failed',
      });
    } finally {
      fixture.close();
    }
  });

  it('omits pre-owner subscription warnings but marks logged-out production supply unavailable', async () => {
    const fixture = createFixture();
    try {
      const pair = accountPair('availability');
      await fixture.manager.createAccount(pair);
      writeAvailabilitySupply(fixture);
      const boot = loadRuntimeConfig(fixture.dataRoot);
      expect(
        boot.diagnostics.filter((diagnostic) => diagnostic.code === 'gateway.unavailable_member')
      ).toEqual([]);
      expect(
        resolveLogicalModel(
          boot.gatewayConfig,
          boot.providerRegistry,
          'bound-tier',
          fixture.manager
        )
      ).toMatchObject({
        routes: [{ available: false, unavailableReason: 'subscription_account_logged_out' }],
      });
    } finally {
      fixture.close();
    }
  });

  it('projects absent and logged-out Gateway accounts without creating a pair handle', async () => {
    const fixture = createFixture();
    try {
      const pair = accountPair('gateway');
      const configRoot = join(fixture.dataRoot, 'config');
      mkdirSync(join(configRoot, 'providers'), { recursive: true });
      writeFileSync(
        join(configRoot, 'providers', 'bound.provider.jsonc'),
        JSON.stringify({
          schemaVersion: 1,
          id: 'bound',
          displayName: 'Bound',
          kind: 'oauth',
          vendor: 'openai-codex',
          models: ['gpt-5.1'],
          extensions: { openkit: { subscriptionAccount: { accountSlotId: pair.accountSlotId } } },
        })
      );
      writeFileSync(
        join(configRoot, 'gateway.jsonc'),
        JSON.stringify({
          schemaVersion: 1,
          logicalModels: [
            {
              id: 'retained',
              displayName: 'Retained',
              contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
              routes: [
                { id: 'account-route', providerProfileId: 'bound', providerModel: 'gpt-5.1' },
              ],
            },
          ],
        })
      );
      const checkSnapshot = (reason: string) => {
        const snapshot = loadRuntimeConfig(fixture.dataRoot, {
          subscriptionAccounts: fixture.manager,
        });
        expect(snapshot.diagnostics).toContainEqual(
          expect.objectContaining({
            code: 'gateway.unavailable_member',
            severity: 'warning',
            message: `Logical model route account-route is unavailable: ${reason}.`,
          })
        );
        const [model] = resolveLogicalModelCatalog(
          snapshot.gatewayConfig,
          snapshot.providerRegistry,
          fixture.manager
        );
        expect(model).toMatchObject({
          id: 'retained',
          routes: [{ available: false, unavailableReason: reason }],
        });
      };
      expect(fixture.manager.gatewayUnavailableReason(pair)).toBe('subscription_account_absent');
      checkSnapshot('subscription_account_absent');
      await fixture.manager.createAccount(pair);
      expect(fixture.manager.gatewayUnavailableReason(pair)).toBe(
        'subscription_account_logged_out'
      );
      checkSnapshot('subscription_account_logged_out');
      fixture.queueReferenceIds('vault_00000000-0000-7856-bb50-e3f9342f4e6a');
      const handle = await fixture.manager.getPairHandle(pair);
      await handle.credentials.modify(pair.subscriptionProviderId, async () =>
        oauthCredential('gateway-live')
      );
      const before = readFileSync(accountPath(fixture.dataRoot, pair), 'utf8');
      expect(fixture.manager.gatewayUnavailableReason(pair)).toBeNull();
      expect(readFileSync(accountPath(fixture.dataRoot, pair), 'utf8')).toBe(before);
      fixture.vaultState.lock();
      expect(fixture.manager.gatewayUnavailableReason(pair)).toBe('subscription_vault_unavailable');
    } finally {
      fixture.close();
    }
  });

  it('strictly creates and updates safe account metadata through monotonic atomic replacement', async () => {
    const fixture = createFixture();
    const pair = accountPair('team_a');
    fixture.clock.use('2026-07-23T01:00:00.000Z');

    const created: ProviderSubscriptionAccountSnapshot = await fixture.manager.createAccount({
      ...pair,
      displayName: 'Team A',
    });
    const exactPath = join(
      fixture.dataRoot,
      'server',
      'files',
      'provider-subscriptions',
      'openai-codex',
      'accounts',
      'team_a',
      'account.json'
    );
    const createdBytes = readFileSync(exactPath, 'utf8');
    const createdRecord = readAccountJson(fixture.dataRoot, pair);

    expect(accountPath(fixture.dataRoot, pair)).toBe(exactPath);
    expect(created).toEqual({
      accountSlotId: 'team_a',
      codexAutoUseWeeklyReset: true,
      codexAutoUseExpiringReset: true,
      codexUseCredits: false,
      createdAt: '2026-07-23T01:00:00.000Z',
      displayName: 'Team A',
      status: 'logged_out',
      subscriptionProviderId: 'openai-codex',
      updatedAt: '2026-07-23T01:00:00.000Z',
    });
    expect(createdRecord).toEqual({
      accountSlotId: 'team_a',
      createdAt: '2026-07-23T01:00:00.000Z',
      displayName: 'Team A',
      schemaVersion: 1,
      status: 'logged_out',
      subscriptionProviderId: 'openai-codex',
      updatedAt: '2026-07-23T01:00:00.000Z',
    });
    expect(JSON.stringify(created)).not.toMatch(
      /vaultReferenceId|vault_reference|encrypted-file:\/\//
    );

    const oldDescriptor = openSync(exactPath, 'r');
    fixture.clock.use('2026-07-22T23:00:00.000Z');
    const regressedClockUpdate = await fixture.manager.updateAccount(pair, {
      displayName: 'Team A renamed',
    });

    try {
      expect(readFileSync(oldDescriptor, 'utf8')).toBe(createdBytes);
    } finally {
      closeSync(oldDescriptor);
    }
    expect(readFileSync(exactPath, 'utf8')).not.toBe(createdBytes);
    expect(regressedClockUpdate).toMatchObject({
      createdAt: '2026-07-23T01:00:00.000Z',
      displayName: 'Team A renamed',
      updatedAt: '2026-07-23T01:00:00.000Z',
    });

    fixture.clock.use('2026-07-23T02:00:00.000Z');
    const advanced = await fixture.manager.updateAccount(pair, { displayName: 'Team A final' });
    const listed = await fixture.manager.listAccounts('openai-codex');

    expect(advanced).toMatchObject({
      createdAt: '2026-07-23T01:00:00.000Z',
      displayName: 'Team A final',
      updatedAt: '2026-07-23T02:00:00.000Z',
    });
    expect(listed).toEqual([advanced]);
    expect(JSON.stringify([created, regressedClockUpdate, advanced, listed])).not.toMatch(
      /vaultReferenceId|vault_reference|encrypted-file:\/\//
    );
  });

  describe('invalid records, raw bytes, paths, symlinks, and residue', () => {
    const invalidRecords: Array<{
      readonly name: string;
      readonly pair: ProviderSubscriptionAccountPair;
      readonly record: unknown;
    }> = [
      {
        name: 'unknown field',
        pair: accountPair('unknown_field'),
        record: { ...validAccountRecord(accountPair('unknown_field')), unknown: true },
      },
      {
        name: 'schema scalar',
        pair: accountPair('bad_schema'),
        record: { ...validAccountRecord(accountPair('bad_schema')), schemaVersion: 2 },
      },
      {
        name: 'timestamp scalar',
        pair: accountPair('bad_time'),
        record: { ...validAccountRecord(accountPair('bad_time')), createdAt: '2026-07-23' },
      },
      {
        name: 'invalid status',
        pair: accountPair('bad_status'),
        record: { ...validAccountRecord(accountPair('bad_status')), status: 'signed_in' },
      },
      {
        name: 'null optional scalar',
        pair: accountPair('null_label'),
        record: { ...validAccountRecord(accountPair('null_label')), displayName: null },
      },
      {
        name: 'wrong optional scalar',
        pair: accountPair('wrong_label'),
        record: { ...validAccountRecord(accountPair('wrong_label')), displayName: 42 },
      },
      {
        name: 'empty display name',
        pair: accountPair('empty_label'),
        record: { ...validAccountRecord(accountPair('empty_label')), displayName: '' },
      },
      {
        name: 'oversized Unicode display name',
        pair: accountPair('wide_label'),
        record: { ...validAccountRecord(accountPair('wide_label')), displayName: 'é'.repeat(129) },
      },
      {
        name: 'invalid Unicode scalar',
        pair: accountPair('invalid_unicode'),
        record: {
          ...validAccountRecord(accountPair('invalid_unicode')),
          displayName: '\ud800',
        },
      },
      {
        name: 'invalid account label',
        pair: accountPair('bad_account_label'),
        record: {
          ...validAccountRecord(accountPair('bad_account_label')),
          accountLabel: '',
        },
      },
      {
        name: 'wrong account label scalar',
        pair: accountPair('wrong_account_label'),
        record: {
          ...validAccountRecord(accountPair('wrong_account_label')),
          accountLabel: 7,
        },
      },
      {
        name: 'invalid plan label',
        pair: accountPair('bad_plan_label'),
        record: {
          ...validAccountRecord(accountPair('bad_plan_label')),
          planLabel: '\udfff',
        },
      },
      {
        name: 'oversized plan label',
        pair: accountPair('wide_plan_label'),
        record: {
          ...validAccountRecord(accountPair('wide_plan_label')),
          planLabel: 'p'.repeat(257),
        },
      },
      {
        name: 'unsafe reference scalar',
        pair: accountPair('bad_reference'),
        record: {
          ...validAccountRecord(accountPair('bad_reference')),
          vaultReferenceId: '../vault-secret',
        },
      },
      {
        name: 'null reference scalar',
        pair: accountPair('null_reference'),
        record: {
          ...validAccountRecord(accountPair('null_reference')),
          vaultReferenceId: null,
        },
      },
      {
        name: 'forbidden status message',
        pair: accountPair('forbidden_message'),
        record: {
          ...validAccountRecord(accountPair('forbidden_message')),
          message: 'not allowed',
        },
      },
      {
        name: 'missing status message',
        pair: accountPair('missing_message'),
        record: { ...validAccountRecord(accountPair('missing_message')), status: 'error' },
      },
      {
        name: 'oversized status message',
        pair: accountPair('wide_message'),
        record: {
          ...validAccountRecord(accountPair('wide_message')),
          message: 'x'.repeat(1_025),
          status: 'unavailable',
        },
      },
      {
        name: 'wrong message scalar',
        pair: accountPair('wrong_message'),
        record: {
          ...validAccountRecord(accountPair('wrong_message')),
          message: 12,
          status: 'error',
        },
      },
      {
        name: 'provider path mismatch',
        pair: accountPair('provider_mismatch'),
        record: {
          ...validAccountRecord(accountPair('provider_mismatch')),
          subscriptionProviderId: 'xai',
        },
      },
      {
        name: 'slot path mismatch',
        pair: accountPair('slot_mismatch'),
        record: {
          ...validAccountRecord(accountPair('slot_mismatch')),
          accountSlotId: 'another_slot',
        },
      },
    ];

    it.each(invalidRecords)('rejects invalid record: $name without repair', async (invalid) => {
      const fixture = createFixture();
      writeAccountJson(fixture.dataRoot, invalid.pair, invalid.record);
      const before = authoritySnapshot(fixture);

      await expectAccountError(
        () => fixture.manager.listAccounts('openai-codex'),
        PERSISTENCE_ERROR
      );
      expect(authoritySnapshot(fixture), invalid.name).toEqual(before);
    });

    const malformedUtf8Pair = accountPair('bad_utf8');
    const malformedUtf8Prefix = Buffer.from(
      `{"schemaVersion":1,"subscriptionProviderId":"openai-codex","accountSlotId":"bad_utf8","createdAt":"${DEFAULT_TIME}","updatedAt":"${DEFAULT_TIME}","displayName":"`
    );
    const malformedUtf8Suffix = Buffer.from('","status":"logged_out"}');
    const oversizedPair = accountPair('oversized_file');
    const otherwiseValidJson = JSON.stringify(validAccountRecord(oversizedPair));
    const rawCases: Array<{
      readonly bytes: Uint8Array;
      readonly name: string;
      readonly pair: ProviderSubscriptionAccountPair;
    }> = [
      {
        bytes: Buffer.concat([malformedUtf8Prefix, Buffer.from([0xc3, 0x28]), malformedUtf8Suffix]),
        name: 'malformed UTF-8 inside valid JSON structure',
        pair: malformedUtf8Pair,
      },
      {
        bytes: Buffer.from(`${otherwiseValidJson}${' '.repeat(16_385)}`),
        name: 'otherwise-valid oversized JSON',
        pair: oversizedPair,
      },
    ];

    it.each(rawCases)('rejects raw bytes: $name without repair', async (rawCase) => {
      const fixture = createFixture();
      writeRawAccount(fixture.dataRoot, rawCase.pair, rawCase.bytes);
      const before = authoritySnapshot(fixture);

      await expectAccountError(
        () => fixture.manager.listAccounts('openai-codex'),
        PERSISTENCE_ERROR
      );
      expect(authoritySnapshot(fixture), rawCase.name).toEqual(before);
    });

    it('rejects symlinked account records without repair', async () => {
      const symlinkFixture = createFixture();
      const symlinkPair = accountPair('symlink_record');
      const externalRoot = mkdtempSync(join(tmpdir(), 'openkit-provider-subscription-external-'));
      extraTemporaryRoots.add(externalRoot);
      const externalPath = join(externalRoot, 'account.json');
      const externalBytes = `${JSON.stringify(validAccountRecord(symlinkPair))}\n`;
      mkdirSync(accountDirectory(symlinkFixture.dataRoot, symlinkPair), { recursive: true });
      writeFileSync(externalPath, externalBytes);
      symlinkSync(externalPath, accountPath(symlinkFixture.dataRoot, symlinkPair));
      const symlinkBefore = authoritySnapshot(symlinkFixture);

      await expectAccountError(
        () => symlinkFixture.manager.listAccounts('openai-codex'),
        PERSISTENCE_ERROR
      );
      expect(lstatSync(accountPath(symlinkFixture.dataRoot, symlinkPair)).isSymbolicLink()).toBe(
        true
      );
      expect(readFileSync(externalPath, 'utf8')).toBe(externalBytes);
      expect(authoritySnapshot(symlinkFixture)).toEqual(symlinkBefore);
    });

    it('rejects symlinked account directories without repair', async () => {
      const slotSymlinkFixture = createFixture();
      const slotSymlinkPair = accountPair('symlink_slot');
      const slotSymlinkExternalRoot = mkdtempSync(
        join(tmpdir(), 'openkit-provider-subscription-slot-external-')
      );
      extraTemporaryRoots.add(slotSymlinkExternalRoot);
      const slotSymlinkExternalPath = join(slotSymlinkExternalRoot, 'account.json');
      const slotSymlinkExternalBytes = `${JSON.stringify(validAccountRecord(slotSymlinkPair))}\n`;
      mkdirSync(join(accountDirectory(slotSymlinkFixture.dataRoot, slotSymlinkPair), '..'), {
        recursive: true,
      });
      writeFileSync(slotSymlinkExternalPath, slotSymlinkExternalBytes);
      symlinkSync(
        slotSymlinkExternalRoot,
        accountDirectory(slotSymlinkFixture.dataRoot, slotSymlinkPair)
      );
      const slotSymlinkCoreBefore = slotSymlinkFixture.coreDb.sqlite
        .prepare('SELECT * FROM vault_references ORDER BY reference_id ASC')
        .all();
      const slotSymlinkVaultBefore = slotSymlinkFixture.backend().listReferences();

      await expectAccountError(
        () => slotSymlinkFixture.manager.listAccounts('openai-codex'),
        PERSISTENCE_ERROR
      );
      expect(
        lstatSync(accountDirectory(slotSymlinkFixture.dataRoot, slotSymlinkPair)).isSymbolicLink()
      ).toBe(true);
      expect(readFileSync(slotSymlinkExternalPath, 'utf8')).toBe(slotSymlinkExternalBytes);
      expect(
        slotSymlinkFixture.coreDb.sqlite
          .prepare('SELECT * FROM vault_references ORDER BY reference_id ASC')
          .all()
      ).toEqual(slotSymlinkCoreBefore);
      expect(slotSymlinkFixture.backend().listReferences()).toEqual(slotSymlinkVaultBefore);
    });

    it('rejects directory residue without repair', async () => {
      const residueFixture = createFixture();
      const residuePair = accountPair('directory_residue');
      mkdirSync(accountDirectory(residueFixture.dataRoot, residuePair), { recursive: true });
      writeFileSync(
        join(accountDirectory(residueFixture.dataRoot, residuePair), 'residue.txt'),
        'keep'
      );
      const residueBefore = authoritySnapshot(residueFixture);

      await expectAccountError(
        () => residueFixture.manager.listAccounts('openai-codex'),
        PERSISTENCE_ERROR
      );
      expect(authoritySnapshot(residueFixture)).toEqual(residueBefore);
    });

    it('rejects escaping account paths without repair', async () => {
      const pathFixture = createFixture();
      const pathBefore = authoritySnapshot(pathFixture);

      await expectAccountError(
        () =>
          pathFixture.manager.createAccount({
            accountSlotId: '../escape',
            subscriptionProviderId: 'openai-codex',
          }),
        SLOT_ERROR
      );
      await expectAccountError(
        () =>
          pathFixture.manager.createAccount({
            accountSlotId: '/tmp/escape',
            subscriptionProviderId: 'openai-codex',
          }),
        SLOT_ERROR
      );
      expect(authoritySnapshot(pathFixture)).toEqual(pathBefore);
    });
  });

  describe('pair authority classification', () => {
    const validCases: Array<{
      readonly name: string;
      readonly pair: ProviderSubscriptionAccountPair;
      readonly prepare: (
        fixture: ProviderSubscriptionFixture,
        pair: ProviderSubscriptionAccountPair
      ) => void | Promise<void>;
      readonly expected: readonly Partial<ProviderSubscriptionAccountSnapshot>[];
    }> = [
      {
        expected: [],
        name: 'clean absence',
        pair: accountPair('clean_absence'),
        prepare: () => {},
      },
      {
        expected: [],
        name: 'completed histories',
        pair: accountPair('completed_histories'),
        prepare: async (fixture, pair) => {
          await createCompletedHistory(fixture, pair, 'vault_00000000-0000-758f-8b5e-f60cf57cb185');
          await createCompletedHistory(fixture, pair, 'vault_00000000-0000-7307-8f04-cb493e5503eb');
        },
      },
      {
        expected: [{ accountSlotId: 'unbound', status: 'logged_out' }],
        name: 'unbound account',
        pair: accountPair('unbound'),
        prepare: (fixture, pair) => {
          writeAccountJson(fixture.dataRoot, pair, validAccountRecord(pair));
        },
      },
      {
        expected: [{ accountSlotId: 'live', status: 'logged_in' }],
        name: 'live account',
        pair: accountPair('live'),
        prepare: async (fixture, pair) => {
          await createLivePair(fixture, pair, 'vault_00000000-0000-7d72-9297-fbfffc9a831d');
        },
      },
    ];

    it.each(validCases)('classifies valid authority: $name', async (validCase) => {
      const fixture = createFixture();
      await validCase.prepare(fixture, validCase.pair);
      const before = authoritySnapshot(fixture);
      const accounts = await fixture.manager.listAccounts('openai-codex');

      expect(accounts, validCase.name).toEqual(
        validCase.expected.map((expected) =>
          expect.objectContaining({
            subscriptionProviderId: 'openai-codex',
            ...expected,
          })
        )
      );
      expect(authoritySnapshot(fixture), validCase.name).toEqual(before);
    });

    const invalidCases: Array<{
      readonly name: string;
      readonly pair: ProviderSubscriptionAccountPair;
      readonly prepare: (
        fixture: ProviderSubscriptionFixture,
        pair: ProviderSubscriptionAccountPair
      ) => void | Promise<void>;
    }> = [
      {
        name: 'ambiguous bound plus zero',
        pair: accountPair('ambiguous'),
        prepare: async (fixture, pair) => {
          writeAccountJson(
            fixture.dataRoot,
            pair,
            validAccountRecord(pair, {
              vaultReferenceId: 'vault_00000000-0000-78c0-9ebb-5ccf1170e4c4',
            })
          );
          await createExactCoreReference(fixture, 'vault_00000000-0000-78c0-9ebb-5ccf1170e4c4');
        },
      },
      {
        name: 'current tombstone',
        pair: accountPair('current_tombstone'),
        prepare: async (fixture, pair) => {
          await createLivePair(fixture, pair, 'vault_00000000-0000-7884-8d99-170b285a4d4a');
          fixture.backend().revoke({ referenceId: 'vault_00000000-0000-7884-8d99-170b285a4d4a' });
        },
      },
      {
        name: 'invalid completed history',
        pair: accountPair('invalid_history'),
        prepare: async (fixture, pair) => {
          await createCompletedHistory(fixture, pair, 'vault_00000000-0000-7732-8819-318a6ca800a3');
          mutateCoreReference(
            fixture,
            'vault_00000000-0000-7732-8819-318a6ca800a3',
            "status = 'active'"
          );
        },
      },
      {
        name: 'extra live reference',
        pair: accountPair('extra_live'),
        prepare: async (fixture, pair) => {
          await createLivePair(fixture, pair, 'vault_00000000-0000-7148-94cf-173991b1ac7e');
          await createExactCoreReference(fixture, 'vault_00000000-0000-7671-80a7-055a099db178');
          fixture.backend().store({
            material: JSON.stringify(oauthCredential('extra-live-r2')),
            metadata: { ownerScope: 'server', providerSubscriptionAccount: pair },
            referenceId: 'vault_00000000-0000-7671-80a7-055a099db178',
          });
        },
      },
      {
        name: 'live orphan',
        pair: accountPair('orphan'),
        prepare: async (fixture, pair) => {
          await createLivePair(fixture, pair, 'vault_00000000-0000-7437-9883-74fba0368dbd');
          rmSync(accountDirectory(fixture.dataRoot, pair), { force: true, recursive: true });
        },
      },
      {
        name: 'corrupt record',
        pair: accountPair('corrupt'),
        prepare: (fixture, pair) => {
          writeAccountJson(fixture.dataRoot, pair, {
            ...validAccountRecord(pair),
            residue: true,
          });
        },
      },
    ];

    it.each(invalidCases)('rejects invalid authority: $name', async (invalidCase) => {
      const fixture = createFixture();
      await invalidCase.prepare(fixture, invalidCase.pair);
      const before = authoritySnapshot(fixture);

      await expectAccountError(
        () => fixture.manager.listAccounts('openai-codex'),
        PERSISTENCE_ERROR
      );
      expect(authoritySnapshot(fixture), invalidCase.name).toEqual(before);
    });

    const coreViolations: Array<{
      readonly name: string;
      readonly mutate: (fixture: ProviderSubscriptionFixture, referenceId: string) => void;
    }> = [
      { name: 'missing row', mutate: deleteCoreReference },
      {
        name: 'wrong version',
        mutate: (fixture, referenceId) =>
          mutateCoreReference(fixture, referenceId, 'current_version = 2'),
      },
      {
        name: 'wrong status',
        mutate: (fixture, referenceId) =>
          mutateCoreReference(fixture, referenceId, "status = 'revoked'"),
      },
      {
        name: 'wrong reference identity',
        mutate: (fixture, referenceId) =>
          mutateCoreReference(fixture, referenceId, `reference_id = '${referenceId}_other'`),
      },
      {
        name: 'wrong owner scope',
        mutate: (fixture, referenceId) =>
          placeCoreReferenceInOwnerStore(fixture, referenceId, WRONG_OWNER_WORKSPACE_ID, true),
      },
      {
        name: 'wrong workspace scope identity',
        mutate: (fixture, referenceId) =>
          placeCoreReferenceInOwnerStore(fixture, referenceId, WRONG_OWNER_WORKSPACE_ID, false),
      },
      {
        name: 'wrong user scope identity',
        mutate: (fixture, referenceId) =>
          placeCoreReferenceInOwnerStore(fixture, referenceId, WRONG_OWNER_USER_ID, false),
      },
      {
        name: 'wrong display label',
        mutate: (fixture, referenceId) =>
          mutateCoreReference(fixture, referenceId, "display_name = 'Wrong label'"),
      },
      {
        name: 'wrong secret kind',
        mutate: (fixture, referenceId) =>
          mutateCoreReference(fixture, referenceId, "secret_kind = 'provider-api-key'"),
      },
      {
        name: 'wrong backend kind',
        mutate: (fixture, referenceId) =>
          mutateCoreReference(fixture, referenceId, "backend_kind = 'wrong-backend'"),
      },
      {
        name: 'wrong backend locator',
        mutate: (fixture, referenceId) =>
          mutateCoreReference(fixture, referenceId, "backend_locator = 'encrypted-file:wrong'"),
      },
    ];

    // Live bindings and completed histories have independent authority checks and test budgets.
    it.each(
      coreViolations.flatMap((violation, index) => [
        { ...violation, authority: 'live' as const, index },
        { ...violation, authority: 'history' as const, index },
      ])
    )('rejects $authority Core authority: $name', async (violation) => {
      const fixture = createFixture();
      const pair = accountPair(`${violation.authority}_core_${violation.index}`);
      const referenceId = testEntityId('vault', `${violation.authority}_core_r${violation.index}`);
      if (violation.authority === 'live') {
        await createLivePair(fixture, pair, referenceId);
      } else {
        await createCompletedHistory(fixture, pair, referenceId);
      }
      if (violation.authority === 'history' && violation.name === 'wrong status') {
        mutateCoreReference(fixture, referenceId, "status = 'active'");
      } else {
        violation.mutate(fixture, referenceId);
      }
      const before = authoritySnapshot(fixture);

      await expectAccountError(
        () => fixture.manager.listAccounts('openai-codex'),
        PERSISTENCE_ERROR
      );
      expect(authoritySnapshot(fixture), `${violation.authority} ${violation.name}`).toEqual(
        before
      );
    });

    // Keep both ordered pairs in one fixture: list failure must not return the preceding valid pair.
    it('rejects a mixed provider list without partial results', async () => {
      const allOrNothing = createFixture();
      const goodPair = accountPair('a_good');
      const badPair = accountPair('z_bad');
      writeAccountJson(allOrNothing.dataRoot, goodPair, validAccountRecord(goodPair));
      writeAccountJson(
        allOrNothing.dataRoot,
        badPair,
        validAccountRecord(badPair, {
          vaultReferenceId: 'vault_00000000-0000-7186-9211-c4d61fd1701b',
        })
      );
      await createExactCoreReference(allOrNothing, 'vault_00000000-0000-7186-9211-c4d61fd1701b');
      const allOrNothingBefore = authoritySnapshot(allOrNothing);

      await expectAccountError(
        () => allOrNothing.manager.listAccounts('openai-codex'),
        PERSISTENCE_ERROR
      );
      expect(authoritySnapshot(allOrNothing)).toEqual(allOrNothingBefore);
    });
  });

  it('publishes an initial OAuth credential after Core and Vault commits and rejects reused Core rows', async () => {
    const fixture = createFixture();
    const pair = accountPair('initial_store');
    fixture.queueReferenceIds('vault_00000000-0000-74ca-9472-d99dcaf4497c');
    await fixture.manager.createAccount({ ...pair, displayName: 'Initial Store' });
    const backend = fixture.backend();
    const realStore = backend.store.bind(backend);
    const observedOrder: string[] = [];

    expect(
      getVaultReference(fixture.coreDb, 'vault_00000000-0000-74ca-9472-d99dcaf4497c')
    ).toBeNull();
    // Observe the exact real request before submission, not a cross-process SQLite callback.
    // The backend.store observation below independently requires the committed complete Core row.
    const postMessage = Worker.prototype.postMessage;
    vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (
      this: Worker,
      value,
      transferList
    ) {
      const command = value as {
        operation?: string;
        input?: { kind?: string; record?: { referenceId?: string } };
      };
      if (
        command.operation === 'vault' &&
        command.input?.kind === 'reference-create' &&
        command.input.record?.referenceId === 'vault_00000000-0000-74ca-9472-d99dcaf4497c'
      ) {
        expect(readAccountJson(fixture.dataRoot, pair)).toEqual(
          validAccountRecord(pair, { displayName: 'Initial Store' })
        );
        observedOrder.push('core-before-publication');
      }
      postMessage.call(this, value, transferList);
    });

    vi.spyOn(backend, 'store').mockImplementation((input) => {
      const coreAtStore = getVaultReference(fixture.coreDb, input.referenceId);

      expect(coreAtStore).toMatchObject({
        backendKind: 'encrypted-file',
        backendLocator: 'encrypted-file://server/vault/vault_00000000-0000-74ca-9472-d99dcaf4497c',
        currentVersion: 1,
        displayName: 'Provider subscription credential',
        ownerScope: 'server',
        referenceId: 'vault_00000000-0000-74ca-9472-d99dcaf4497c',
        secretKind: 'provider-subscription-oauth',
        status: 'active',
        userId: null,
        workspaceId: null,
      });
      expect(readAccountJson(fixture.dataRoot, pair)).toEqual(
        validAccountRecord(pair, { displayName: 'Initial Store' })
      );
      const entry = realStore(input);
      expect(readAccountJson(fixture.dataRoot, pair)).toEqual(
        validAccountRecord(pair, { displayName: 'Initial Store' })
      );
      observedOrder.push('vault-after-core');
      return entry;
    });

    const handle: ProviderSubscriptionPairHandle = await fixture.manager.getPairHandle(pair);
    const credential = oauthCredential('initial');
    durability.events.length = 0;
    const stored = await handle.credentials.modify('openai-codex', async (current) => {
      expect(current).toBeUndefined();
      return credential;
    });

    expect(stored).toEqual(credential);
    expect(observedOrder).toEqual(['core-before-publication', 'vault-after-core']);
    expect(
      durability.events.filter(
        (event) => event.op === 'rename' && event.path === accountPath(fixture.dataRoot, pair)
      )
    ).toHaveLength(1);
    expect(readAccountJson(fixture.dataRoot, pair)).toMatchObject({
      status: 'logged_in',
      vaultReferenceId: 'vault_00000000-0000-74ca-9472-d99dcaf4497c',
    });
    expect(
      getVaultReference(fixture.coreDb, 'vault_00000000-0000-74ca-9472-d99dcaf4497c')
    ).toMatchObject({
      backendKind: 'encrypted-file',
      backendLocator: 'encrypted-file://server/vault/vault_00000000-0000-74ca-9472-d99dcaf4497c',
      currentVersion: 1,
      displayName: 'Provider subscription credential',
      ownerScope: 'server',
      referenceId: 'vault_00000000-0000-74ca-9472-d99dcaf4497c',
      secretKind: 'provider-subscription-oauth',
      status: 'active',
      userId: null,
      workspaceId: null,
    });
    expect(backend.listReferences()).toEqual([
      expect.objectContaining({
        backendKind: 'encrypted-file',
        currentVersion: 1,
        ownerScope: 'server',
        providerSubscriptionAccount: pair,
        referenceId: 'vault_00000000-0000-74ca-9472-d99dcaf4497c',
        revoked: false,
        versionCount: 1,
      }),
    ]);
    expect(JSON.stringify(await fixture.manager.listAccounts('openai-codex'))).not.toContain(
      'vault_00000000-0000-74ca-9472-d99dcaf4497c'
    );
    const reopenedHandle = await fixture.createManager().getPairHandle(pair);
    await expect(reopenedHandle.credentials.read('openai-codex')).resolves.toEqual(credential);

    const reusedFixture = createFixture();
    const reusedPair = accountPair('reused_core');
    reusedFixture.queueReferenceIds('vault_00000000-0000-7bc1-9737-fc66c69d2cfc');
    await reusedFixture.manager.createAccount(reusedPair);
    await createExactCoreReference(reusedFixture, 'vault_00000000-0000-7bc1-9737-fc66c69d2cfc');
    const reusedCoreBefore = getVaultReference(
      reusedFixture.coreDb,
      'vault_00000000-0000-7bc1-9737-fc66c69d2cfc'
    );
    const reusedBackend = reusedFixture.backend();
    const reusedStore = vi.spyOn(reusedBackend, 'store');
    const reusedHandle = await reusedFixture.manager.getPairHandle(reusedPair);

    await expectAccountError(
      () =>
        reusedHandle.credentials.modify('openai-codex', async (current) => {
          expect(current).toBeUndefined();
          return oauthCredential('must-not-store');
        }),
      PERSISTENCE_ERROR
    );
    expect(readAccountJson(reusedFixture.dataRoot, reusedPair)).toEqual(
      validAccountRecord(reusedPair)
    );
    expect(
      getVaultReference(reusedFixture.coreDb, 'vault_00000000-0000-7bc1-9737-fc66c69d2cfc')
    ).toEqual(reusedCoreBefore);
    expect(reusedStore).not.toHaveBeenCalled();
    expect(reusedBackend.listReferences()).toEqual([]);

    const failedStoreFixture = createFixture();
    const failedStorePair = accountPair('failed_initial_store');
    failedStoreFixture.queueReferenceIds('vault_00000000-0000-796c-aace-24efd1eba4ae');
    await failedStoreFixture.manager.createAccount(failedStorePair);
    const failedStoreHandle = await failedStoreFixture.manager.getPairHandle(failedStorePair);
    const failedStoreBackend = failedStoreFixture.backend();
    const persistenceFailureCanary = 'raw-backend-persistence-canary';
    const rawPersistenceFailure = Object.assign(
      new Error(`${persistenceFailureCanary}-message`, {
        cause: new Error(`${persistenceFailureCanary}-cause`),
      }),
      { providerBody: `${persistenceFailureCanary}-enumerable` }
    );
    const failedStoreSpy = vi.spyOn(failedStoreBackend, 'store').mockImplementationOnce(() => {
      throw rawPersistenceFailure;
    });

    const failedStoreError = await expectAccountError(
      () =>
        failedStoreHandle.credentials.modify('openai-codex', async () =>
          oauthCredential('failed-initial')
        ),
      PERSISTENCE_ERROR
    );
    expect(JSON.stringify(completeErrorProjection(failedStoreError))).not.toContain(
      persistenceFailureCanary
    );
    expect(readAccountJson(failedStoreFixture.dataRoot, failedStorePair)).toEqual(
      validAccountRecord(failedStorePair)
    );
    expect(
      getVaultReference(failedStoreFixture.coreDb, 'vault_00000000-0000-796c-aace-24efd1eba4ae')
    ).toMatchObject({
      currentVersion: 1,
      status: 'active',
    });
    expect(failedStoreBackend.listReferences()).toEqual([]);

    const failedStoreManager = failedStoreFixture.createManager();
    const failedStoreFreshHandle = await failedStoreManager.getPairHandle(failedStorePair);
    const coreOnlyBefore = authoritySnapshot(failedStoreFixture);

    await expect(failedStoreFreshHandle.models.getAuth('openai-codex')).resolves.toBeUndefined();
    await expect(failedStoreManager.reconcileAccount(failedStorePair)).resolves.toMatchObject({
      status: 'logged_out',
    });
    expect(authoritySnapshot(failedStoreFixture)).toEqual(coreOnlyBefore);
    expect(listVaultUseRecords(failedStoreFixture.coreDb)).toEqual([]);
    expect(failedStoreSpy).toHaveBeenCalledTimes(1);

    const committedStoreFixture = createFixture();
    const committedStorePair = accountPair('committed_initial_store');
    committedStoreFixture.queueReferenceIds('vault_00000000-0000-7d5b-9359-5d1ad65e5b8a');
    await committedStoreFixture.manager.createAccount(committedStorePair);
    const committedStoreHandle =
      await committedStoreFixture.manager.getPairHandle(committedStorePair);
    const committedStoreBackend = committedStoreFixture.backend();
    const realCommittedStore = committedStoreBackend.store.bind(committedStoreBackend);
    const committedStoreSpy = vi
      .spyOn(committedStoreBackend, 'store')
      .mockImplementationOnce((input) => {
        realCommittedStore(input);
        throw new Error('injected post-commit store failure');
      });
    const committedCredential = oauthCredential('committed-initial');

    await expectAccountError(
      () =>
        committedStoreHandle.credentials.modify('openai-codex', async () => committedCredential),
      PERSISTENCE_ERROR
    );
    expect(readAccountJson(committedStoreFixture.dataRoot, committedStorePair)).toEqual(
      validAccountRecord(committedStorePair)
    );
    expect(committedStoreBackend.listReferences()).toEqual([
      expect.objectContaining({
        currentVersion: 1,
        referenceId: 'vault_00000000-0000-7d5b-9359-5d1ad65e5b8a',
        revoked: false,
      }),
    ]);

    const committedStoreManager = committedStoreFixture.createManager();
    const committedFreshHandle = await committedStoreManager.getPairHandle(committedStorePair);
    const unpublishedBefore = authoritySnapshot(committedStoreFixture);

    await expect(committedStoreManager.listAccounts('openai-codex')).resolves.toMatchObject([
      { ...committedStorePair, status: 'logged_out' },
    ]);
    await expect(committedStoreManager.reconcileAll()).resolves.toMatchObject([
      { ...committedStorePair, status: 'logged_out' },
    ]);
    await expectAccountError(
      () => committedStoreManager.reconcileAccount(committedStorePair),
      PERSISTENCE_ERROR
    );
    let authFailure: unknown;
    try {
      await committedFreshHandle.models.getAuth('openai-codex');
    } catch (error) {
      authFailure = error;
    }
    expect(authFailure).toBeInstanceOf(ModelsError);
    expect(authFailure).toMatchObject({
      cause: PERSISTENCE_ERROR,
      code: 'auth',
    });
    const authFailureProjection = JSON.stringify(completeErrorProjection(authFailure));
    expect(authFailureProjection).toContain(PERSISTENCE_ERROR.message);
    expect(authFailureProjection).not.toContain('committed-initial');
    expect(authFailureProjection).not.toContain('vault_00000000-0000-7d5b-9359-5d1ad65e5b8a');
    expect(authoritySnapshot(committedStoreFixture)).toEqual(unpublishedBefore);
    expect(listVaultUseRecords(committedStoreFixture.coreDb)).toEqual([]);
    expect(committedStoreSpy).toHaveBeenCalledTimes(1);

    const projectionFixture = createFixture();
    const projectionPair = accountPair('post_store_projection');
    projectionFixture.queueReferenceIds('vault_00000000-0000-70e6-9cea-826b52206198');
    await projectionFixture.manager.createAccount(projectionPair);
    const projectionHandle = await projectionFixture.manager.getPairHandle(projectionPair);
    const projectionBackend = projectionFixture.backend();
    const realProjectionStore = projectionBackend.store.bind(projectionBackend);
    const projectionAccountDirectory = accountDirectory(projectionFixture.dataRoot, projectionPair);
    const parkedProjectionAccountDirectory = `${projectionAccountDirectory}.parked`;

    vi.spyOn(projectionBackend, 'store').mockImplementationOnce((input) => {
      const entry = realProjectionStore(input);
      renameSync(projectionAccountDirectory, parkedProjectionAccountDirectory);
      writeFileSync(projectionAccountDirectory, 'projection blocker', { mode: 0o600 });
      return entry;
    });

    await expectAccountError(
      () =>
        projectionHandle.credentials.modify('openai-codex', async () =>
          oauthCredential('post-store-projection')
        ),
      PROJECTION_ERROR
    );
    unlinkSync(projectionAccountDirectory);
    renameSync(parkedProjectionAccountDirectory, projectionAccountDirectory);
    expect(readAccountJson(projectionFixture.dataRoot, projectionPair)).toEqual(
      validAccountRecord(projectionPair)
    );
    await expectAccountError(
      () => projectionFixture.createManager().reconcileAccount(projectionPair),
      PERSISTENCE_ERROR
    );
    expect(listVaultUseRecords(projectionFixture.coreDb)).toEqual([]);
  });

  it.each(['logout', 'deleteAccount'] as const)(
    '%s clears an exact legacy binding with no Vault material, with or without its Core row',
    async (operation) => {
      const onRevoked = vi.fn(async (_referenceId: string) => {});
      const fixture = createFixture(onRevoked);
      const revoke = vi.spyOn(fixture.backend(), 'revoke');
      for (const hasCore of [true, false]) {
        const pair = accountPair(hasCore ? 'legacy_with_core' : 'legacy_without_core');
        const referenceId = testEntityId('vault', pair.accountSlotId);
        if (hasCore) await createExactCoreReference(fixture, referenceId);
        writeAccountJson(
          fixture.dataRoot,
          pair,
          validAccountRecord(pair, { vaultReferenceId: referenceId })
        );

        const manager = fixture.createManager();
        const handle = await manager.getPairHandle(pair);
        const modelsLogout = vi.spyOn(handle.models, 'logout');
        if (hasCore) {
          onRevoked.mockRejectedValueOnce(new Error('Injected failure after Core revocation.'));
          await expectAccountError(() => manager[operation](pair), PERSISTENCE_ERROR);
          expect(getVaultReference(fixture.coreDb, referenceId)?.status).toBe('revoked');
          expect(readAccountJson(fixture.dataRoot, pair)).toHaveProperty(
            'vaultReferenceId',
            referenceId
          );
        }
        expect(modelsLogout).not.toHaveBeenCalled();
        const restarted = fixture.createManager();
        const restartedHandle = await restarted.getPairHandle(pair);
        const restartedModelsLogout = vi.spyOn(restartedHandle.models, 'logout');
        await restarted[operation](pair);
        expect(restartedModelsLogout).not.toHaveBeenCalled();
        expect(getVaultReference(fixture.coreDb, referenceId)?.status ?? null).toBe(
          hasCore ? 'revoked' : null
        );
        if (operation === 'logout') {
          expect(readAccountJson(fixture.dataRoot, pair)).toEqual(validAccountRecord(pair));
        } else {
          expect(existsSync(accountPath(fixture.dataRoot, pair))).toBe(false);
        }
      }
      const legacyReference = testEntityId('vault', 'legacy_with_core');
      expect(onRevoked.mock.calls).toEqual([[legacyReference], [legacyReference]]);
      expect(revoke).not.toHaveBeenCalled();
      expect(listVaultUseRecords(fixture.coreDb)).toEqual([]);
    }
  );

  it.each(['logout', 'deleteAccount'] as const)(
    '%s clears unpublished v1 after a restart at the Vault tombstone boundary',
    async (operation) => {
      const onRevoked = vi.fn(async (_referenceId: string) => {});
      const fixture = createFixture(onRevoked);
      const pair = accountPair('unpublished');
      const sibling = accountPair('healthy_sibling');
      const referenceId = testEntityId('vault', 'unpublished_exit');
      const siblingCredential = oauthCredential('healthy-sibling');
      const siblingHandle = await createStoredPair(
        fixture,
        sibling,
        testEntityId('vault', 'unpublished_sibling'),
        siblingCredential
      );

      await fixture.manager.createAccount(pair);
      await createExactCoreReference(fixture, referenceId);
      const backend = fixture.backend();
      backend.store({
        material: JSON.stringify(oauthCredential('unpublished-exit')),
        metadata: { ownerScope: 'server', providerSubscriptionAccount: pair },
        referenceId,
      });
      const before = readAccountJson(fixture.dataRoot, pair);
      const manager = fixture.createManager();
      await expect(siblingHandle.credentials.list()).resolves.toEqual([
        { providerId: sibling.subscriptionProviderId, type: 'oauth' },
      ]);
      await expect(siblingHandle.resolveInferenceAuth()).resolves.toMatchObject({
        auth: { apiKey: siblingCredential.access },
      });
      await expect(manager.reconcileAll()).resolves.toMatchObject([
        { ...sibling, status: 'logged_in' },
        { ...pair, status: 'logged_out' },
      ]);
      expect(readAccountJson(fixture.dataRoot, pair)).toEqual(before);
      await expect(fixture.manager.logout(sibling)).resolves.toMatchObject({
        status: 'logged_out',
      });

      const handle = await manager.getPairHandle(pair);
      const modelsLogout = vi.spyOn(handle.models, 'logout');
      const revoke = backend.revoke.bind(backend);
      const revokeOnce = vi.spyOn(backend, 'revoke').mockImplementationOnce((input) => {
        revoke(input);
        throw new Error('Injected failure after Vault revocation.');
      });
      await expectAccountError(() => manager[operation](pair), PERSISTENCE_ERROR);
      expect(readAccountJson(fixture.dataRoot, pair)).toEqual(before);
      expect(getVaultReference(fixture.coreDb, referenceId)).toMatchObject({ status: 'active' });
      expect(backend.listReferences({ referenceId })).toMatchObject([{ revoked: true }]);
      expect(modelsLogout).not.toHaveBeenCalled();

      const restarted = fixture.createManager();
      const restartedHandle = await restarted.getPairHandle(pair);
      const restartedModelsLogout = vi.spyOn(restartedHandle.models, 'logout');
      await restarted[operation](pair);
      expect(restartedModelsLogout).not.toHaveBeenCalled();
      expect(revokeOnce).toHaveBeenCalledOnce();
      expect(getVaultReference(fixture.coreDb, referenceId)).toMatchObject({ status: 'revoked' });
      expect(onRevoked.mock.calls).toEqual([[testEntityId('vault', 'unpublished_sibling')]]);
      expect(
        listVaultUseRecords(fixture.coreDb).filter((use) => use.referenceId === referenceId)
      ).toEqual([]);

      if (operation === 'deleteAccount') {
        expect(existsSync(accountPath(fixture.dataRoot, pair))).toBe(false);
        await restarted.createAccount(pair);
      }
      expect(readAccountJson(fixture.dataRoot, pair)).toEqual(validAccountRecord(pair));
      const freshReferenceId = testEntityId('vault', 'fresh_after_unpublished_exit');
      const freshCredential = oauthCredential('fresh-after-unpublished-exit');
      fixture.queueReferenceIds(freshReferenceId);
      const freshHandle = await restarted.getPairHandle(pair);
      await expect(
        freshHandle.credentials.modify(pair.subscriptionProviderId, async () => freshCredential)
      ).resolves.toEqual(freshCredential);
      expect(readAccountJson(fixture.dataRoot, pair)).toMatchObject({
        status: 'logged_in',
        vaultReferenceId: freshReferenceId,
      });
    }
  );

  it('rejects removal when an exact legacy reference has another binding or a partial Vault directory', async () => {
    const fixture = createFixture();
    const pair = accountPair('legacy_conflicted');
    const sibling = { ...accountPair('other_binding'), subscriptionProviderId: 'xai' } as const;
    const referenceId = testEntityId('vault', 'legacy_conflicted_reference');
    await createExactCoreReference(fixture, referenceId);
    writeAccountJson(
      fixture.dataRoot,
      pair,
      validAccountRecord(pair, { vaultReferenceId: referenceId })
    );
    writeAccountJson(
      fixture.dataRoot,
      sibling,
      validAccountRecord(sibling, { vaultReferenceId: referenceId })
    );
    const manager = fixture.createManager();
    for (const remove of [() => manager.logout(pair), () => manager.deleteAccount(pair)]) {
      const before = authoritySnapshot(fixture);
      await expectAccountError(remove, PERSISTENCE_ERROR);
      expect(authoritySnapshot(fixture)).toEqual(before);
    }

    rmSync(accountDirectory(fixture.dataRoot, sibling), { recursive: true });
    mkdirSync(join(fixture.dataRoot, 'server', 'vault', 'entries', referenceId), {
      recursive: true,
      mode: 0o700,
    });
    for (const remove of [() => manager.logout(pair), () => manager.deleteAccount(pair)]) {
      await expectAccountError(remove, VAULT_UNAVAILABLE_ERROR);
      expect(getVaultReference(fixture.coreDb, referenceId)).toMatchObject({ status: 'active' });
      expect(readAccountJson(fixture.dataRoot, pair)).toHaveProperty(
        'vaultReferenceId',
        referenceId
      );
    }
    expect(listVaultUseRecords(fixture.coreDb)).toEqual([]);
  });

  it('keeps an unbound account with rotated material outside the unpublished exit', async () => {
    const fixture = createFixture();
    const pair = accountPair('unbound_rotated');
    const referenceId = testEntityId('vault', 'unbound_rotated_reference');
    const handle = await createStoredPair(fixture, pair, referenceId);
    await handle.credentials.modify(pair.subscriptionProviderId, async () =>
      oauthCredential('unbound-rotated-v2')
    );
    writeAccountJson(fixture.dataRoot, pair, validAccountRecord(pair));

    const manager = fixture.createManager();
    const before = authoritySnapshot(fixture);
    const vaultUsesBefore = listVaultUseRecords(fixture.coreDb);
    await expectAccountError(
      () => manager.listAccounts(pair.subscriptionProviderId),
      PERSISTENCE_ERROR
    );
    await expectAccountError(() => manager.logout(pair), PERSISTENCE_ERROR);
    await expectAccountError(() => manager.deleteAccount(pair), PERSISTENCE_ERROR);
    expect(authoritySnapshot(fixture)).toEqual(before);
    expect(listVaultUseRecords(fixture.coreDb)).toEqual(vaultUsesBefore);
  });

  it('repairs lower positive Core versions stepwise and fails closed on ahead or mismatched reconciliation', async () => {
    const repairFixture = createFixture();
    const repairPair = accountPair('repair_one');
    await createStoredPair(repairFixture, repairPair, 'vault_00000000-0000-7e18-868c-b624f7ce0203');
    repairFixture.backend().rotate({
      material: JSON.stringify(oauthCredential('repair-v2')),
      referenceId: 'vault_00000000-0000-7e18-868c-b624f7ce0203',
    });
    writeAccountJson(
      repairFixture.dataRoot,
      repairPair,
      validAccountRecord(repairPair, {
        message: 'Safe stale projection.',
        status: 'unavailable',
        vaultReferenceId: 'vault_00000000-0000-7e18-868c-b624f7ce0203',
      })
    );

    const repaired = await repairFixture.manager.reconcileAccount(repairPair);

    expect(repaired).toEqual({
      accountSlotId: 'repair_one',
      codexAutoUseWeeklyReset: true,
      codexAutoUseExpiringReset: true,
      codexUseCredits: false,
      createdAt: DEFAULT_TIME,
      status: 'logged_in',
      subscriptionProviderId: 'openai-codex',
      updatedAt: DEFAULT_TIME,
    });
    expect(
      getVaultReference(repairFixture.coreDb, 'vault_00000000-0000-7e18-868c-b624f7ce0203')
    ).toMatchObject({
      currentVersion: 2,
      status: 'active',
    });
    expect(readAccountJson(repairFixture.dataRoot, repairPair)).toEqual({
      accountSlotId: 'repair_one',
      createdAt: DEFAULT_TIME,
      schemaVersion: 1,
      status: 'logged_in',
      subscriptionProviderId: 'openai-codex',
      updatedAt: DEFAULT_TIME,
      vaultReferenceId: 'vault_00000000-0000-7e18-868c-b624f7ce0203',
    });
    expect(JSON.stringify(repaired)).not.toContain('vault_00000000-0000-7e18-868c-b624f7ce0203');

    const equalBefore = authoritySnapshot(repairFixture);
    const equal = await repairFixture.manager.reconcileAll();

    expect(equal).toEqual([repaired]);
    expect(authoritySnapshot(repairFixture)).toEqual(equalBefore);

    const catchupFixture = createFixture();
    const catchupPair = accountPair('repair_two_steps');
    await createStoredPair(
      catchupFixture,
      catchupPair,
      'vault_00000000-0000-7625-902f-23c3e8ad21a0'
    );
    catchupFixture.backend().rotate({
      material: JSON.stringify(oauthCredential('repair-two-steps-v2')),
      referenceId: 'vault_00000000-0000-7625-902f-23c3e8ad21a0',
    });
    catchupFixture.backend().rotate({
      material: JSON.stringify(oauthCredential('repair-two-steps-v3')),
      referenceId: 'vault_00000000-0000-7625-902f-23c3e8ad21a0',
    });
    writeAccountJson(
      catchupFixture.dataRoot,
      catchupPair,
      validAccountRecord(catchupPair, {
        message: 'Safe stale projection.',
        status: 'unavailable',
        vaultReferenceId: 'vault_00000000-0000-7625-902f-23c3e8ad21a0',
      })
    );
    catchupFixture.coreDb.sqlite.exec(
      "CREATE TRIGGER reject_direct_version_jump\n      BEFORE UPDATE OF current_version ON vault_references\n      FOR EACH ROW\n      WHEN OLD.reference_id = 'vault_00000000-0000-7625-902f-23c3e8ad21a0'\n        AND OLD.current_version = 1\n        AND NEW.current_version = 3\n      BEGIN\n        SELECT RAISE(FAIL, 'direct version jump rejected');\n      END"
    );

    const caughtUp = await catchupFixture.manager.reconcileAccount(catchupPair);

    expect(caughtUp).toMatchObject({ status: 'logged_in' });
    expect(
      getVaultReference(catchupFixture.coreDb, 'vault_00000000-0000-7625-902f-23c3e8ad21a0')
    ).toMatchObject({
      currentVersion: 3,
      status: 'active',
    });
    expect(catchupFixture.backend().listReferences()).toEqual([
      expect.objectContaining({
        currentVersion: 3,
        referenceId: 'vault_00000000-0000-7625-902f-23c3e8ad21a0',
        versionCount: 3,
      }),
    ]);

    const projectionFixture = createFixture();
    const projectionPair = accountPair('post_rotate_projection');
    const projectionHandle = await createStoredPair(
      projectionFixture,
      projectionPair,
      'vault_00000000-0000-7b9d-a719-036501daa980'
    );
    const rotatedProjectionCredential = oauthCredential('post-rotate-projection-v2');
    projectionFixture.coreDb.sqlite.exec(
      "CREATE TRIGGER fail_post_rotate_core_projection\n      BEFORE UPDATE OF current_version ON vault_references\n      FOR EACH ROW\n      WHEN OLD.reference_id = 'vault_00000000-0000-7b9d-a719-036501daa980'\n        AND OLD.current_version = 1\n        AND NEW.current_version = 2\n      BEGIN\n        SELECT RAISE(FAIL, 'injected post-rotate Core projection failure');\n      END"
    );

    await expectAccountError(
      () =>
        projectionHandle.credentials.modify(
          'openai-codex',
          async () => rotatedProjectionCredential
        ),
      PROJECTION_ERROR
    );
    expect(
      getVaultReference(projectionFixture.coreDb, 'vault_00000000-0000-7b9d-a719-036501daa980')
    ).toMatchObject({
      currentVersion: 1,
      status: 'active',
    });
    expect(projectionFixture.backend().listReferences()).toEqual([
      expect.objectContaining({
        currentVersion: 2,
        referenceId: 'vault_00000000-0000-7b9d-a719-036501daa980',
        revoked: false,
      }),
    ]);
    projectionFixture.coreDb.sqlite.exec('DROP TRIGGER fail_post_rotate_core_projection');
    expect(await projectionFixture.manager.reconcileAccount(projectionPair)).toMatchObject({
      status: 'logged_in',
    });
    expect(
      getVaultReference(projectionFixture.coreDb, 'vault_00000000-0000-7b9d-a719-036501daa980')
    ).toMatchObject({
      currentVersion: 2,
      status: 'active',
    });
    await expect(projectionHandle.credentials.read('openai-codex')).resolves.toEqual(
      rotatedProjectionCredential
    );

    const invalidCases: Array<{
      readonly name: string;
      readonly prepare: (
        fixture: ProviderSubscriptionFixture,
        pair: ProviderSubscriptionAccountPair,
        referenceId: string
      ) => void;
    }> = [
      {
        name: 'Core is N+1',
        prepare: (fixture, _pair, referenceId) => {
          mutateCoreReference(fixture, referenceId, 'current_version = 2');
        },
      },
      {
        name: 'Core identity mismatch',
        prepare: (fixture, _pair, referenceId) => {
          mutateCoreReference(fixture, referenceId, "display_name = 'Wrong credential label'");
        },
      },
    ];

    for (const [index, invalidCase] of invalidCases.entries()) {
      const fixture = createFixture();
      const pair = accountPair(`reconcile_invalid_${index}`);
      const referenceId = testEntityId('vault', `reconcile_invalid_r${index}`);
      await createStoredPair(fixture, pair, referenceId);
      invalidCase.prepare(fixture, pair, referenceId);
      const before = authoritySnapshot(fixture);

      await expectAccountError(() => fixture.manager.reconcileAccount(pair), PERSISTENCE_ERROR);
      expect(authoritySnapshot(fixture), invalidCase.name).toEqual(before);
    }
  });

  it('waits for runtime revocation and preserves account binding when that cleanup refuses', async () => {
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    let observedReferenceId: string | undefined;
    let refuse = true;
    const fixture = createFixture(async (referenceId) => {
      observedReferenceId = referenceId;
      entered.resolve();
      await finish.promise;
      if (refuse) throw new Error('Controlled affected runtime cleanup refusal.');
    });
    const pair = accountPair('runtime_closure_required');
    const referenceId = testEntityId('vault', 'subscription_runtime_closure_required');
    await createStoredPair(fixture, pair, referenceId);
    const originalAccount = readAccountJson(fixture.dataRoot, pair);
    let returned = false;
    const deletion = fixture.manager.deleteAccount(pair).then(() => {
      returned = true;
    });
    void deletion.catch(() => undefined);
    try {
      await Promise.race([entered.promise, deletion]);
      // Vault lifecycle 7: a revoked reference cannot certify removal of still-exposed runtime material.
      expect(observedReferenceId).toBe(referenceId);
      expect(returned).toBe(false);
      expect(getVaultReference(fixture.coreDb, referenceId)?.status).toBe('revoked');
      expect(fixture.backend().listReferences()[0]?.revoked).toBe(true);
      expect(readAccountJson(fixture.dataRoot, pair)).toEqual(originalAccount);
      finish.resolve();
      await expect(deletion).rejects.toBeDefined();
      expect(readAccountJson(fixture.dataRoot, pair)).toEqual(originalAccount);
      refuse = false;
      await fixture.manager.deleteAccount(pair);
      expect(existsSync(accountDirectory(fixture.dataRoot, pair))).toBe(false);
      expect(getVaultReference(fixture.coreDb, referenceId)?.status).toBe('revoked');
    } finally {
      finish.resolve();
      await deletion.catch(() => undefined);
    }
  });

  it('continues tombstoned credential and account removal and recreates only with a fresh reference', async () => {
    // These manager-owned cascade controls model only the external runtime effect's exact target.
    const credentialFixture = createFixture(async (referenceId) => {
      expect(referenceId).toBe('vault_00000000-0000-714b-90e0-ad74e40d0547');
      expect(getVaultReference(credentialFixture.coreDb, referenceId)?.status).toBe('revoked');
    });
    const pair = accountPair('delete_and_recreate');
    const originalHandle = await createStoredPair(
      credentialFixture,
      pair,
      'vault_00000000-0000-714b-90e0-ad74e40d0547',
      oauthCredential('delete-r1')
    );
    await createReferenceCascade(
      credentialFixture,
      'vault_00000000-0000-714b-90e0-ad74e40d0547',
      'credential_delete'
    );
    const backend = credentialFixture.backend();
    const realRevoke = backend.revoke.bind(backend);
    const revokeCalls: string[] = [];

    vi.spyOn(backend, 'revoke').mockImplementation((input) => {
      revokeCalls.push(input.referenceId);
      expect(readAccountJson(credentialFixture.dataRoot, pair)).toMatchObject({
        vaultReferenceId: input.referenceId,
      });
      expect(getVaultReference(credentialFixture.coreDb, input.referenceId)).toMatchObject({
        status: 'active',
      });
      return realRevoke(input);
    });
    const cascadeWorkspaceDb = vaultFixtureFile(credentialFixture.coreDb, CASCADE_WORKSPACE_ID);
    cascadeWorkspaceDb.exec(`CREATE TRIGGER fail_credential_delete_cascade
      BEFORE UPDATE OF status ON vault_grants
      FOR EACH ROW
      WHEN OLD.grant_id = '${testEntityId('grant', 'grant_credential_delete')}'
        AND OLD.status = 'active'
        AND NEW.status = 'revoked'
      BEGIN
        SELECT RAISE(FAIL, 'injected credential delete cascade failure');
      END`);

    await expectAccountError(
      () => originalHandle.credentials.delete('openai-codex'),
      PERSISTENCE_ERROR
    );
    expect(revokeCalls).toEqual(['vault_00000000-0000-714b-90e0-ad74e40d0547']);
    expect(backend.listReferences()).toEqual([
      expect.objectContaining({
        referenceId: 'vault_00000000-0000-714b-90e0-ad74e40d0547',
        revoked: true,
      }),
    ]);
    expect(
      getVaultReference(credentialFixture.coreDb, 'vault_00000000-0000-714b-90e0-ad74e40d0547')
    ).toMatchObject({
      currentVersion: 1,
      status: 'active',
    });
    expect(readCascadeStatuses(credentialFixture, 'credential_delete')).toEqual({
      grant: 'active',
      plan: 'active',
      receipt: 'active',
    });
    expect(readAccountJson(credentialFixture.dataRoot, pair)).toMatchObject({
      vaultReferenceId: 'vault_00000000-0000-714b-90e0-ad74e40d0547',
    });

    cascadeWorkspaceDb.exec('DROP TRIGGER fail_credential_delete_cascade');
    await originalHandle.credentials.delete('openai-codex');

    expect(revokeCalls).toEqual(['vault_00000000-0000-714b-90e0-ad74e40d0547']);
    expect(
      getVaultReference(credentialFixture.coreDb, 'vault_00000000-0000-714b-90e0-ad74e40d0547')
    ).toMatchObject({
      currentVersion: 1,
      status: 'revoked',
    });
    expect(readCascadeStatuses(credentialFixture, 'credential_delete')).toEqual({
      grant: 'revoked',
      plan: 'revoked',
      receipt: 'stale-session',
    });
    expect(readAccountJson(credentialFixture.dataRoot, pair)).toEqual({
      accountSlotId: 'delete_and_recreate',
      createdAt: DEFAULT_TIME,
      schemaVersion: 1,
      status: 'logged_out',
      subscriptionProviderId: 'openai-codex',
      updatedAt: DEFAULT_TIME,
    });

    await credentialFixture.manager.deleteAccount(pair);
    expect(existsSync(accountDirectory(credentialFixture.dataRoot, pair))).toBe(false);
    const historicalCore = getVaultReference(
      credentialFixture.coreDb,
      'vault_00000000-0000-714b-90e0-ad74e40d0547'
    );
    const historicalVault = backend
      .listReferences()
      .find((entry) => entry.referenceId === 'vault_00000000-0000-714b-90e0-ad74e40d0547');

    credentialFixture.queueReferenceIds('vault_00000000-0000-71d6-9dc8-b788d619dcc5');
    await credentialFixture.manager.createAccount(pair);
    const freshHandle = await credentialFixture.manager.getPairHandle(pair);
    await freshHandle.credentials.modify('openai-codex', async () => oauthCredential('delete-r2'));

    expect(readAccountJson(credentialFixture.dataRoot, pair)).toMatchObject({
      status: 'logged_in',
      vaultReferenceId: 'vault_00000000-0000-71d6-9dc8-b788d619dcc5',
    });
    expect(
      getVaultReference(credentialFixture.coreDb, 'vault_00000000-0000-714b-90e0-ad74e40d0547')
    ).toEqual(historicalCore);
    expect(
      backend
        .listReferences()
        .find((entry) => entry.referenceId === 'vault_00000000-0000-714b-90e0-ad74e40d0547')
    ).toEqual(historicalVault);
    expect(
      getVaultReference(credentialFixture.coreDb, 'vault_00000000-0000-71d6-9dc8-b788d619dcc5')
    ).toMatchObject({
      currentVersion: 1,
      status: 'active',
    });
    expect(backend.listReferences()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          referenceId: 'vault_00000000-0000-714b-90e0-ad74e40d0547',
          revoked: true,
        }),
        expect.objectContaining({
          referenceId: 'vault_00000000-0000-71d6-9dc8-b788d619dcc5',
          revoked: false,
        }),
      ])
    );

    const revokedCredentialFixture = createFixture(async (referenceId) => {
      expect(referenceId).toBe('vault_00000000-0000-77e9-8488-0253ad6dc8ef');
      expect(getVaultReference(revokedCredentialFixture.coreDb, referenceId)?.status).toBe(
        'revoked'
      );
    });
    const revokedCredentialPair = accountPair('credential_revoked_prefix');
    const revokedCredentialHandle = await createStoredPair(
      revokedCredentialFixture,
      revokedCredentialPair,
      'vault_00000000-0000-77e9-8488-0253ad6dc8ef'
    );
    await createReferenceCascade(
      revokedCredentialFixture,
      'vault_00000000-0000-77e9-8488-0253ad6dc8ef',
      'credential_revoked'
    );
    revokedCredentialFixture
      .backend()
      .revoke({ referenceId: 'vault_00000000-0000-77e9-8488-0253ad6dc8ef' });
    await revokeVaultReference(revokedCredentialFixture.coreDb, {
      referenceId: 'vault_00000000-0000-77e9-8488-0253ad6dc8ef',
    });
    const credentialRetryWrites = [
      vi.spyOn(revokedCredentialFixture.backend(), 'store'),
      vi.spyOn(revokedCredentialFixture.backend(), 'rotate'),
      vi.spyOn(revokedCredentialFixture.backend(), 'revoke'),
    ];

    await revokedCredentialHandle.credentials.delete('openai-codex');

    for (const write of credentialRetryWrites) {
      expect(write).not.toHaveBeenCalled();
    }
    expect(readAccountJson(revokedCredentialFixture.dataRoot, revokedCredentialPair)).toEqual({
      accountSlotId: 'credential_revoked_prefix',
      createdAt: DEFAULT_TIME,
      schemaVersion: 1,
      status: 'logged_out',
      subscriptionProviderId: 'openai-codex',
      updatedAt: DEFAULT_TIME,
    });
    expect(readCascadeStatuses(revokedCredentialFixture, 'credential_revoked')).toEqual({
      grant: 'revoked',
      plan: 'revoked',
      receipt: 'stale-session',
    });

    const accountDeleteFixture = createFixture(async (referenceId) => {
      expect(referenceId).toBe('vault_00000000-0000-7896-a380-266fe3139fc2');
      expect(getVaultReference(accountDeleteFixture.coreDb, referenceId)?.status).toBe('revoked');
    });
    const accountDeletePair = accountPair('account_delete_tombstone');
    await createStoredPair(
      accountDeleteFixture,
      accountDeletePair,
      'vault_00000000-0000-7896-a380-266fe3139fc2'
    );
    await createReferenceCascade(
      accountDeleteFixture,
      'vault_00000000-0000-7896-a380-266fe3139fc2',
      'account_delete'
    );
    accountDeleteFixture
      .backend()
      .revoke({ referenceId: 'vault_00000000-0000-7896-a380-266fe3139fc2' });
    await revokeVaultReference(accountDeleteFixture.coreDb, {
      referenceId: 'vault_00000000-0000-7896-a380-266fe3139fc2',
    });
    const accountRetryWrites = [
      vi.spyOn(accountDeleteFixture.backend(), 'store'),
      vi.spyOn(accountDeleteFixture.backend(), 'rotate'),
      vi.spyOn(accountDeleteFixture.backend(), 'revoke'),
    ];

    await accountDeleteFixture.manager.deleteAccount(accountDeletePair);

    for (const write of accountRetryWrites) {
      expect(write).not.toHaveBeenCalled();
    }
    expect(existsSync(accountDirectory(accountDeleteFixture.dataRoot, accountDeletePair))).toBe(
      false
    );
    expect(
      getVaultReference(accountDeleteFixture.coreDb, 'vault_00000000-0000-7896-a380-266fe3139fc2')
    ).toMatchObject({
      currentVersion: 1,
      status: 'revoked',
    });
    expect(readCascadeStatuses(accountDeleteFixture, 'account_delete')).toEqual({
      grant: 'revoked',
      plan: 'revoked',
      receipt: 'stale-session',
    });
    expect(accountDeleteFixture.backend().listReferences()).toEqual([
      expect.objectContaining({
        referenceId: 'vault_00000000-0000-7896-a380-266fe3139fc2',
        revoked: true,
      }),
    ]);

    const laggedCredentialFixture = createFixture();
    const laggedCredentialPair = accountPair('lagged_credential_delete');
    const laggedCredentialHandle = await createStoredPair(
      laggedCredentialFixture,
      laggedCredentialPair,
      'vault_00000000-0000-725b-9c05-795eea4c7e9f'
    );
    const laggedCredentialBackend = laggedCredentialFixture.backend();
    laggedCredentialBackend.rotate({
      material: JSON.stringify(oauthCredential('lagged-credential-v2')),
      referenceId: 'vault_00000000-0000-725b-9c05-795eea4c7e9f',
    });
    laggedCredentialBackend.rotate({
      material: JSON.stringify(oauthCredential('lagged-credential-v3')),
      referenceId: 'vault_00000000-0000-725b-9c05-795eea4c7e9f',
    });
    laggedCredentialFixture.coreDb.sqlite.exec(
      "CREATE TRIGGER reject_lagged_direct_jump\n      BEFORE UPDATE OF current_version ON vault_references\n      FOR EACH ROW\n      WHEN OLD.reference_id = 'vault_00000000-0000-725b-9c05-795eea4c7e9f'\n        AND OLD.current_version = 1\n        AND NEW.current_version = 3\n      BEGIN\n        SELECT RAISE(FAIL, 'direct lagged credential version jump rejected');\n      END"
    );
    const realLaggedCredentialRevoke = laggedCredentialBackend.revoke.bind(laggedCredentialBackend);
    const laggedCredentialRevoke = vi
      .spyOn(laggedCredentialBackend, 'revoke')
      .mockImplementation((input) => {
        expect(getVaultReference(laggedCredentialFixture.coreDb, input.referenceId)).toMatchObject({
          currentVersion: 3,
          status: 'active',
        });
        return realLaggedCredentialRevoke(input);
      });

    try {
      await laggedCredentialHandle.credentials.delete('openai-codex');
    } finally {
      laggedCredentialFixture.coreDb.sqlite.exec('DROP TRIGGER reject_lagged_direct_jump');
    }
    expect(laggedCredentialRevoke).toHaveBeenCalledTimes(1);
    expect(
      getVaultReference(
        laggedCredentialFixture.coreDb,
        'vault_00000000-0000-725b-9c05-795eea4c7e9f'
      )
    ).toMatchObject({
      currentVersion: 3,
      status: 'revoked',
    });
    expect(laggedCredentialBackend.listReferences()).toEqual([
      expect.objectContaining({
        currentVersion: 3,
        referenceId: 'vault_00000000-0000-725b-9c05-795eea4c7e9f',
        revoked: true,
      }),
    ]);
    expect(readAccountJson(laggedCredentialFixture.dataRoot, laggedCredentialPair)).toMatchObject({
      status: 'logged_out',
    });

    const laggedAccountFixture = createFixture();
    const laggedAccountPair = accountPair('lagged_account_delete');
    await createStoredPair(
      laggedAccountFixture,
      laggedAccountPair,
      'vault_00000000-0000-7913-a948-75d42085943e'
    );
    const laggedAccountBackend = laggedAccountFixture.backend();
    laggedAccountBackend.rotate({
      material: JSON.stringify(oauthCredential('lagged-account-v2')),
      referenceId: 'vault_00000000-0000-7913-a948-75d42085943e',
    });
    const realLaggedAccountRevoke = laggedAccountBackend.revoke.bind(laggedAccountBackend);
    const laggedAccountRevoke = vi
      .spyOn(laggedAccountBackend, 'revoke')
      .mockImplementation((input) => {
        expect(getVaultReference(laggedAccountFixture.coreDb, input.referenceId)).toMatchObject({
          currentVersion: 2,
          status: 'active',
        });
        return realLaggedAccountRevoke(input);
      });

    await laggedAccountFixture.manager.deleteAccount(laggedAccountPair);
    expect(laggedAccountRevoke).toHaveBeenCalledTimes(1);
    expect(existsSync(accountDirectory(laggedAccountFixture.dataRoot, laggedAccountPair))).toBe(
      false
    );
    expect(
      getVaultReference(laggedAccountFixture.coreDb, 'vault_00000000-0000-7913-a948-75d42085943e')
    ).toMatchObject({
      currentVersion: 2,
      status: 'revoked',
    });
    expect(laggedAccountBackend.listReferences()).toEqual([
      expect.objectContaining({
        currentVersion: 2,
        referenceId: 'vault_00000000-0000-7913-a948-75d42085943e',
        revoked: true,
      }),
    ]);

    const failedCatchupFixture = createFixture();
    const failedCatchupPair = accountPair('failed_delete_catchup');
    const failedCatchupHandle = await createStoredPair(
      failedCatchupFixture,
      failedCatchupPair,
      'vault_00000000-0000-7a1d-9d63-ff006a833ab7'
    );
    failedCatchupFixture.backend().rotate({
      material: JSON.stringify(oauthCredential('failed-delete-catchup-v2')),
      referenceId: 'vault_00000000-0000-7a1d-9d63-ff006a833ab7',
    });
    failedCatchupFixture.coreDb.sqlite.exec(
      "CREATE TRIGGER fail_delete_core_catchup\n      BEFORE UPDATE OF current_version ON vault_references\n      FOR EACH ROW\n      WHEN OLD.reference_id = 'vault_00000000-0000-7a1d-9d63-ff006a833ab7'\n      BEGIN\n        SELECT RAISE(FAIL, 'injected delete catch-up failure');\n      END"
    );
    const failedCatchupRevoke = vi.spyOn(failedCatchupFixture.backend(), 'revoke');
    const failedCatchupBefore = authoritySnapshot(failedCatchupFixture);

    await expectAccountError(
      () => failedCatchupHandle.credentials.delete('openai-codex'),
      PERSISTENCE_ERROR
    );
    expect(failedCatchupRevoke).not.toHaveBeenCalled();
    expect(authoritySnapshot(failedCatchupFixture)).toEqual(failedCatchupBefore);
  });

  it('implements the exact pair-scoped stock CredentialStore contract without hidden resolution', async () => {
    const foreignFixture = createFixture();
    const foreignPair = accountPair('foreign_guard');
    await foreignFixture.manager.createAccount(foreignPair);
    const foreignHandle = await foreignFixture.manager.getPairHandle(foreignPair);
    writeAccountJson(foreignFixture.dataRoot, foreignPair, {
      ...validAccountRecord(foreignPair),
      corrupt: true,
    });
    const corruptAccountBytes = readFileSync(accountPath(foreignFixture.dataRoot, foreignPair));
    const poisonedBackend = foreignFixture.backend();
    const backendSpies = [
      vi.spyOn(poisonedBackend, 'health').mockImplementation(() => {
        throw new Error('foreign provider reached backend health');
      }),
      vi.spyOn(poisonedBackend, 'listReferences').mockImplementation(() => {
        throw new Error('foreign provider reached backend inventory');
      }),
      vi.spyOn(poisonedBackend, 'resolve').mockImplementation(() => {
        throw new Error('foreign provider reached backend resolve');
      }),
      vi.spyOn(poisonedBackend, 'store').mockImplementation(() => {
        throw new Error('foreign provider reached backend store');
      }),
      vi.spyOn(poisonedBackend, 'rotate').mockImplementation(() => {
        throw new Error('foreign provider reached backend rotate');
      }),
      vi.spyOn(poisonedBackend, 'revoke').mockImplementation(() => {
        throw new Error('foreign provider reached backend revoke');
      }),
    ];
    foreignFixture.replaceBackend(poisonedBackend);
    foreignFixture.coreDb.sqlite.close();
    foreignFixture.resetBackendGetterCalls();
    let foreignCallbackCalled = false;

    for (const operation of [
      () => foreignHandle.credentials.read('xai'),
      () =>
        foreignHandle.credentials.modify('xai', async () => {
          foreignCallbackCalled = true;
          return oauthCredential('foreign');
        }),
      () => foreignHandle.credentials.delete('xai'),
    ]) {
      await expectAccountError(operation, PROVIDER_ERROR);
    }
    expect(foreignCallbackCalled).toBe(false);
    expect(foreignFixture.backendGetterCalls()).toBe(0);
    expect(readFileSync(accountPath(foreignFixture.dataRoot, foreignPair))).toEqual(
      corruptAccountBytes
    );
    for (const backendSpy of backendSpies) {
      expect(backendSpy).not.toHaveBeenCalled();
    }

    const missingFixture = createFixture();
    const missingPair = accountPair('missing_credential');
    await missingFixture.manager.createAccount(missingPair);
    const missingHandle = await missingFixture.manager.getPairHandle(missingPair);
    const missingBefore = authoritySnapshot(missingFixture);

    await expect(missingHandle.credentials.read('openai-codex')).resolves.toBeUndefined();
    await expect(missingHandle.credentials.delete('openai-codex')).resolves.toBeUndefined();
    expect(authoritySnapshot(missingFixture)).toEqual(missingBefore);

    const fixture = createFixture();
    const pair = accountPair('credential_contract');
    fixture.queueReferenceIds('vault_00000000-0000-7e4b-a9df-97cdf108637a');
    await fixture.manager.createAccount(pair);
    const handle = await fixture.manager.getPairHandle(pair);
    const backend = fixture.backend();
    const realResolve = backend.resolve.bind(backend);
    const resolve = vi.spyOn(backend, 'resolve');
    const resolvedMaterialBuffers: Uint8Array[] = [];
    resolve.mockImplementation((input) => {
      const material = realResolve(input);

      expect(material).toBeInstanceOf(Uint8Array);
      resolvedMaterialBuffers.push(material as Uint8Array);
      return material;
    });

    await expect(handle.credentials.list()).resolves.toEqual([]);
    expect(resolve).not.toHaveBeenCalled();

    const completeCredential = oauthCredential('complete-extra-fields');
    await expect(
      handle.credentials.modify('openai-codex', async (current) => {
        expect(current).toBeUndefined();
        return completeCredential;
      })
    ).resolves.toEqual(completeCredential);
    await expect(handle.credentials.list()).resolves.toEqual([
      { providerId: 'openai-codex', type: 'oauth' },
    ]);
    expect(resolve).not.toHaveBeenCalled();
    await expect(handle.credentials.read('openai-codex')).resolves.toEqual(completeCredential);
    expect(resolvedMaterialBuffers).toHaveLength(1);
    expect.soft(resolvedMaterialBuffers[0]?.every((byte) => byte === 0)).toBe(true);

    const undefinedBefore = authoritySnapshot(fixture);
    await expect(
      handle.credentials.modify('openai-codex', async (current) => {
        expect(current).toEqual(completeCredential);
        return undefined;
      })
    ).resolves.toEqual(completeCredential);
    expect(resolvedMaterialBuffers).toHaveLength(2);
    expect.soft(resolvedMaterialBuffers[1]?.every((byte) => byte === 0)).toBe(true);
    expect(authoritySnapshot(fixture)).toEqual(undefinedBefore);

    const replacementCredential = oauthCredential('complete-replacement');
    await expect(
      handle.credentials.modify('openai-codex', async (current) => {
        expect(current).toEqual(completeCredential);
        return replacementCredential;
      })
    ).resolves.toEqual(replacementCredential);
    expect(
      getVaultReference(fixture.coreDb, 'vault_00000000-0000-7e4b-a9df-97cdf108637a')
    ).toMatchObject({
      currentVersion: 2,
      status: 'active',
    });
    expect(backend.listReferences()).toEqual([
      expect.objectContaining({
        currentVersion: 2,
        referenceId: 'vault_00000000-0000-7e4b-a9df-97cdf108637a',
        revoked: false,
      }),
    ]);
    expect(resolvedMaterialBuffers).toHaveLength(3);
    expect(resolvedMaterialBuffers[2]?.every((byte) => byte === 0)).toBe(true);

    const updaterFailure = new Error('updater rejection must propagate unchanged');
    const updaterFailureBefore = authoritySnapshot(fixture);
    await expect(
      handle.credentials.modify('openai-codex', async () => {
        throw updaterFailure;
      })
    ).rejects.toBe(updaterFailure);
    expect(authoritySnapshot(fixture)).toEqual(updaterFailureBefore);

    const apiKeyBefore = authoritySnapshot(fixture);
    await expectAccountError(
      () =>
        handle.credentials.modify(
          'openai-codex',
          async () => ({ key: 'api-key-write-must-fail', type: 'api_key' }) as never
        ),
      PERSISTENCE_ERROR
    );
    expect(authoritySnapshot(fixture)).toEqual(apiKeyBefore);

    const siblingFixture = createFixture();
    const siblingTargetPair = accountPair('sibling_target');
    const siblingTargetHandle = await createStoredPair(
      siblingFixture,
      siblingTargetPair,
      'vault_00000000-0000-7fe9-881b-5d9cd6b1e92c'
    );
    const corruptSiblingPair = accountPair('corrupt_sibling');
    await siblingFixture.manager.createAccount(corruptSiblingPair);
    writeAccountJson(siblingFixture.dataRoot, corruptSiblingPair, {
      ...validAccountRecord(corruptSiblingPair),
      corrupt: true,
    });
    const siblingResolve = vi.spyOn(siblingFixture.backend(), 'resolve');
    const siblingBefore = authoritySnapshot(siblingFixture);

    await expect(siblingTargetHandle.credentials.list()).resolves.toEqual([
      { providerId: 'openai-codex', type: 'oauth' },
    ]);
    expect(siblingResolve).not.toHaveBeenCalled();
    expect(authoritySnapshot(siblingFixture)).toEqual(siblingBefore);

    const inventoryFixture = createFixture();
    const inventoryPair = accountPair('inventory_owner');
    const inventoryHandle = await createStoredPair(
      inventoryFixture,
      inventoryPair,
      'vault_00000000-0000-78d9-8a93-45e55f0d69c2'
    );
    const orphanPair = accountPair('inventory_orphan');
    await createExactCoreReference(inventoryFixture, 'vault_00000000-0000-7d62-bbbc-80393536f030');
    inventoryFixture.backend().store({
      material: JSON.stringify(oauthCredential('inventory-orphan')),
      metadata: { ownerScope: 'server', providerSubscriptionAccount: orphanPair },
      referenceId: 'vault_00000000-0000-7d62-bbbc-80393536f030',
    });
    const inventoryResolve = vi.spyOn(inventoryFixture.backend(), 'resolve');
    const inventoryBefore = authoritySnapshot(inventoryFixture);

    await expectAccountError(() => inventoryHandle.credentials.list(), PERSISTENCE_ERROR);
    expect(inventoryResolve).not.toHaveBeenCalled();
    expect(authoritySnapshot(inventoryFixture)).toEqual(inventoryBefore);

    const malformedCases = [
      {
        material: JSON.stringify({ key: 'api-key-must-not-be-accepted', type: 'api_key' }),
        name: 'api_key material',
      },
      {
        material: JSON.stringify({ access: 'missing-refresh', expires: 1, type: 'oauth' }),
        name: 'malformed OAuth material',
      },
    ];

    for (const [index, malformedCase] of malformedCases.entries()) {
      const malformedFixture = createFixture();
      const malformedPair = accountPair(`malformed_material_${index}`);
      await createLiveMaterialPair(
        malformedFixture,
        malformedPair,
        testEntityId('vault', `malformed_material_r${index}`),
        malformedCase.material
      );
      const malformedHandle = await malformedFixture.manager.getPairHandle(malformedPair);
      const before = authoritySnapshot(malformedFixture);

      await expectAccountError(
        () => malformedHandle.credentials.read('openai-codex'),
        PERSISTENCE_ERROR
      );
      expect(authoritySnapshot(malformedFixture), malformedCase.name).toEqual(before);
    }

    const deepEqualReplacement: OAuthCredential = {
      ...replacementCredential,
      scope: [...(replacementCredential.scope ?? [])],
    };
    expect(deepEqualReplacement).toEqual(replacementCredential);
    expect(deepEqualReplacement).not.toBe(replacementCredential);
    await expect(
      handle.credentials.modify('openai-codex', async (current) => {
        expect(current).toEqual(replacementCredential);
        return deepEqualReplacement;
      })
    ).resolves.toEqual(deepEqualReplacement);
    expect(
      getVaultReference(fixture.coreDb, 'vault_00000000-0000-7e4b-a9df-97cdf108637a')
    ).toMatchObject({
      currentVersion: 3,
      status: 'active',
    });
  });

  it('serializes same-pair refresh and delete while allowing cross-pair progress and fresh generations', async () => {
    const fixture = createFixture();
    const firstPair = accountPair('shared_slot', 'openai-codex');
    const secondPair = accountPair('shared_slot', 'xai');
    const firstHandle = await createStoredPair(
      fixture,
      firstPair,
      'vault_00000000-0000-7127-8fee-0fd1850e0940',
      oauthCredential('serialized-a-v1')
    );
    const secondHandle = await createStoredPair(
      fixture,
      secondPair,
      'vault_00000000-0000-7c73-9db2-b7d9ce679998',
      oauthCredential('concurrent-b-v1')
    );
    const refreshEntered = deferredGate();
    const releaseRefresh = deferredGate();
    const events: string[] = [];
    const firstBackend = fixture.backend();
    const realRevoke = firstBackend.revoke.bind(firstBackend);

    vi.spyOn(firstBackend, 'revoke').mockImplementation((input) => {
      events.push(`revoke:${input.referenceId}`);
      expect(firstBackend.listReferences()).toContainEqual(
        expect.objectContaining({
          currentVersion: 3,
          referenceId: 'vault_00000000-0000-7127-8fee-0fd1850e0940',
          revoked: false,
          versionCount: 3,
        })
      );
      expect(
        getVaultReference(fixture.coreDb, 'vault_00000000-0000-7127-8fee-0fd1850e0940')
      ).toMatchObject({
        currentVersion: 3,
        status: 'active',
      });
      return realRevoke(input);
    });

    const refresh = firstHandle.credentials.modify('openai-codex', async (current) => {
      events.push('refresh:start');
      expect(current).toEqual(oauthCredential('serialized-a-v1'));
      refreshEntered.resolve();
      await releaseRefresh.promise;
      events.push('refresh:end');
      return oauthCredential('serialized-a-v2');
    });
    await refreshEntered.promise;

    let secondModifyCallbackCalled = false;
    const secondSamePairModify = firstHandle.credentials.modify('openai-codex', async (current) => {
      secondModifyCallbackCalled = true;
      events.push('second-modify');
      expect(current).toEqual(oauthCredential('serialized-a-v2'));
      return oauthCredential('serialized-a-v3');
    });
    let deleteSettled = false;
    const deletion = firstHandle.credentials.delete('openai-codex').finally(() => {
      deleteSettled = true;
    });
    let resurrectionCallbackCalled = false;
    const queuedResurrection = firstHandle.credentials.modify('openai-codex', async () => {
      resurrectionCallbackCalled = true;
      return oauthCredential('must-not-resurrect');
    });
    const crossPair = secondHandle.credentials.modify('xai', async (current) => {
      events.push('cross-pair');
      expect(current).toEqual(oauthCredential('concurrent-b-v1'));
      return oauthCredential('concurrent-b-v2');
    });

    await expect(crossPair).resolves.toEqual(oauthCredential('concurrent-b-v2'));
    expect(events).toEqual(['refresh:start', 'cross-pair']);
    expect(deleteSettled).toBe(false);
    expect(secondModifyCallbackCalled).toBe(false);
    expect(resurrectionCallbackCalled).toBe(false);

    releaseRefresh.resolve();
    await expect(refresh).resolves.toEqual(oauthCredential('serialized-a-v2'));
    await expect(secondSamePairModify).resolves.toEqual(oauthCredential('serialized-a-v3'));
    await deletion;
    await expectAccountError(() => queuedResurrection, PERSISTENCE_ERROR);

    expect(resurrectionCallbackCalled).toBe(false);
    expect(events).toEqual([
      'refresh:start',
      'cross-pair',
      'refresh:end',
      'second-modify',
      'revoke:vault_00000000-0000-7127-8fee-0fd1850e0940',
    ]);
    expect(firstBackend.listReferences()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          currentVersion: 3,
          referenceId: 'vault_00000000-0000-7127-8fee-0fd1850e0940',
          revoked: true,
          versionCount: 3,
        }),
        expect.objectContaining({
          currentVersion: 2,
          referenceId: 'vault_00000000-0000-7c73-9db2-b7d9ce679998',
          revoked: false,
          versionCount: 2,
        }),
      ])
    );
    expect(
      getVaultReference(fixture.coreDb, 'vault_00000000-0000-7127-8fee-0fd1850e0940')
    ).toMatchObject({
      currentVersion: 3,
      status: 'revoked',
    });

    await fixture.manager.deleteAccount(firstPair);
    fixture.queueReferenceIds('vault_00000000-0000-7788-bd5b-b7b57dea1648');
    await fixture.manager.createAccount(firstPair);
    const freshHandle = await fixture.manager.getPairHandle(firstPair);

    expect(freshHandle).not.toBe(firstHandle);
    expect(freshHandle.credentials).not.toBe(firstHandle.credentials);
    expect(freshHandle.models).not.toBe(firstHandle.models);
    await expect(
      freshHandle.credentials.modify('openai-codex', async () => oauthCredential('fresh-r2'))
    ).resolves.toEqual(oauthCredential('fresh-r2'));
    await expect(freshHandle.credentials.read('openai-codex')).resolves.toEqual(
      oauthCredential('fresh-r2')
    );
    const staleBefore = authoritySnapshot(fixture);
    let staleCallbackCalled = false;

    for (const staleOperation of [
      () => firstHandle.credentials.read('openai-codex'),
      () =>
        firstHandle.credentials.modify('openai-codex', async () => {
          staleCallbackCalled = true;
          return oauthCredential('stale-write');
        }),
      () => firstHandle.credentials.delete('openai-codex'),
    ]) {
      await expectAccountError(staleOperation, PERSISTENCE_ERROR);
      expect(authoritySnapshot(fixture)).toEqual(staleBefore);
    }
    await expect(firstHandle.models.checkAuth('openai-codex')).rejects.toThrow();
    expect(staleCallbackCalled).toBe(false);
    expect(authoritySnapshot(fixture)).toEqual(staleBefore);
    expect(readAccountJson(fixture.dataRoot, firstPair)).toMatchObject({
      status: 'logged_in',
      vaultReferenceId: 'vault_00000000-0000-7788-bd5b-b7b57dea1648',
    });

    const boundFixture = createFixture();
    const boundPair = accountPair('queued_bound_delete');
    const boundHandle = await createStoredPair(
      boundFixture,
      boundPair,
      'vault_00000000-0000-7f08-b0f9-22238b3dbff1',
      oauthCredential('queued-bound-v1')
    );
    const boundRefreshEntered = deferredGate();
    const releaseBoundRefresh = deferredGate();
    const boundRevoke = vi.spyOn(boundFixture.backend(), 'revoke');
    const rotatedBoundCredential = oauthCredential('queued-bound-v2');
    const boundRefresh = boundHandle.credentials.modify(
      boundPair.subscriptionProviderId,
      async (current) => {
        expect(current).toEqual(oauthCredential('queued-bound-v1'));
        boundRefreshEntered.resolve();
        await releaseBoundRefresh.promise;
        return rotatedBoundCredential;
      }
    );
    await boundRefreshEntered.promise;
    const boundDeletion = boundFixture.manager.deleteAccount(boundPair);
    releaseBoundRefresh.resolve();
    await boundRefresh;
    await expect(boundDeletion).resolves.toBeUndefined();
    expect(boundRevoke).toHaveBeenCalledOnce();
    expect(
      getVaultReference(boundFixture.coreDb, 'vault_00000000-0000-7f08-b0f9-22238b3dbff1')
    ).toMatchObject({
      currentVersion: 2,
      status: 'revoked',
    });
    expect(
      existsSync(
        join(
          boundFixture.dataRoot,
          'server/files/provider-subscriptions',
          boundPair.subscriptionProviderId,
          'accounts',
          boundPair.accountSlotId,
          'account.json'
        )
      )
    ).toBe(false);
  });

  it('caches one provider-only stock Models generation per pair and follows dynamic Vault replacement', async () => {
    const fixture = createFixture();
    const legacyRoot = mkdtempSync(join(tmpdir(), 'openkit-legacy-codex-home-'));
    extraTemporaryRoots.add(legacyRoot);
    writeFileSync(
      join(legacyRoot, 'auth.json'),
      JSON.stringify({
        'openai-codex': oauthCredential('legacy-file-must-be-ignored'),
      })
    );
    vi.stubEnv('CODEX_HOME', legacyRoot);
    vi.stubEnv('OPENAI_API_KEY', 'ambient-openai-key-must-be-ignored');
    vi.stubEnv('XAI_API_KEY', 'ambient-xai-key-must-be-ignored');

    const xaiPair = accountPair('xai_primary', 'xai');
    const secondXaiPair = accountPair('xai_secondary', 'xai');
    const codexPair = accountPair('codex_primary');
    await fixture.manager.createAccount(xaiPair);
    await fixture.manager.createAccount(secondXaiPair);
    await fixture.manager.createAccount(codexPair);

    const xaiHandle = await fixture.manager.getPairHandle(xaiPair);
    const cachedXaiHandle = await fixture.manager.getPairHandle(xaiPair);
    const secondXaiHandle = await fixture.manager.getPairHandle(secondXaiPair);
    const codexHandle = await fixture.manager.getPairHandle(codexPair);

    expect(cachedXaiHandle).toBe(xaiHandle);
    expect(cachedXaiHandle.credentials).toBe(xaiHandle.credentials);
    expect(cachedXaiHandle.models).toBe(xaiHandle.models);
    expect(xaiHandle.models.getProviders().map((provider) => provider.id)).toEqual(['xai']);
    expect(codexHandle.models.getProviders().map((provider) => provider.id)).toEqual([
      'openai-codex',
    ]);
    expect(secondXaiHandle).not.toBe(xaiHandle);
    expect(secondXaiHandle.credentials).not.toBe(xaiHandle.credentials);
    expect(secondXaiHandle.models).not.toBe(xaiHandle.models);
    expect(codexHandle.models).not.toBe(xaiHandle.models);
    await expect(xaiHandle.models.checkAuth('xai')).resolves.toBeUndefined();
    await expect(codexHandle.models.checkAuth('openai-codex')).resolves.toBeUndefined();

    fixture.queueReferenceIds('vault_00000000-0000-70d2-9b5d-c428a8891741');
    const codexCredential = oauthCredential('dynamic-backend-codex');
    await codexHandle.credentials.modify('openai-codex', async (current) => {
      expect(current).toBeUndefined();
      return codexCredential;
    });
    await expect(codexHandle.models.checkAuth('openai-codex')).resolves.toEqual({
      source: 'OAuth',
      type: 'oauth',
    });
    const codexAuth = await codexHandle.models.getAuth('openai-codex');
    expect(codexAuth).toMatchObject({ source: 'OAuth' });
    expect(JSON.stringify(codexAuth)).toContain(codexCredential.access);

    const dynamicBackend = fixture.vaultState.backend();
    const listReferenceInputs: unknown[] = [];
    const listReplacementBackend: VaultBackend = {
      health: () => dynamicBackend.health(),
      kind: dynamicBackend.kind,
      listReferences: (input) => {
        listReferenceInputs.push(input);
        return dynamicBackend.listReferences(input);
      },
      assertResolutionCurrent: (input) => dynamicBackend.assertResolutionCurrent(input),
      resolve: (input) => dynamicBackend.resolve(input),
      revoke: (input) => dynamicBackend.revoke(input),
      rotate: (input) => dynamicBackend.rotate(input),
      store: (input) => dynamicBackend.store(input),
    };

    fixture.resetBackendGetterCalls();
    fixture.replaceBackend(listReplacementBackend);
    await expect(xaiHandle.credentials.list()).resolves.toEqual([]);
    expect(listReferenceInputs).not.toEqual([]);
    const afterList = fixture.backendGetterCalls();
    expect(afterList).toBeGreaterThan(0);

    fixture.queueReferenceIds('vault_00000000-0000-7f14-80e1-b9ad27e4a521');
    const credential = oauthCredential('dynamic-backend');
    const initialStoreInputs: unknown[] = [];
    const storeReplacementBackend: VaultBackend = {
      health: () => dynamicBackend.health(),
      kind: dynamicBackend.kind,
      listReferences: (input) => dynamicBackend.listReferences(input),
      assertResolutionCurrent: (input) => dynamicBackend.assertResolutionCurrent(input),
      resolve: (input) => dynamicBackend.resolve(input),
      revoke: (input) => dynamicBackend.revoke(input),
      rotate: (input) => dynamicBackend.rotate(input),
      store: (input) => {
        initialStoreInputs.push(input);
        return dynamicBackend.store(input);
      },
    };

    fixture.replaceBackend(storeReplacementBackend);
    await xaiHandle.credentials.modify('xai', async () => credential);
    expect(initialStoreInputs).toEqual([
      expect.objectContaining({ referenceId: 'vault_00000000-0000-7f14-80e1-b9ad27e4a521' }),
    ]);
    const afterInitialStore = fixture.backendGetterCalls();
    expect(afterInitialStore).toBeGreaterThan(afterList);

    await expect(xaiHandle.models.checkAuth('xai')).resolves.toEqual({
      source: 'OAuth',
      type: 'oauth',
    });
    const afterCheckAuth = fixture.backendGetterCalls();
    expect(afterCheckAuth).toBeGreaterThan(afterInitialStore);
    const auth = await xaiHandle.models.getAuth('xai');

    expect(auth).toMatchObject({ source: 'OAuth' });
    expect(JSON.stringify(auth)).toContain(credential.access);
    await expect(secondXaiHandle.models.checkAuth('xai')).resolves.toBeUndefined();
    await expect(secondXaiHandle.models.getAuth('xai')).resolves.toBeUndefined();
    const afterGetAuth = fixture.backendGetterCalls();
    expect(afterGetAuth).toBeGreaterThan(afterCheckAuth);

    const rotatedCredential = oauthCredential('dynamic-backend-v2');
    const rotationInputs: unknown[] = [];
    const rotationReplacementBackend: VaultBackend = {
      health: () => dynamicBackend.health(),
      kind: dynamicBackend.kind,
      listReferences: (input) => dynamicBackend.listReferences(input),
      assertResolutionCurrent: (input) => dynamicBackend.assertResolutionCurrent(input),
      resolve: (input) => dynamicBackend.resolve(input),
      revoke: (input) => dynamicBackend.revoke(input),
      rotate: (input) => {
        rotationInputs.push(input);
        return dynamicBackend.rotate(input);
      },
      store: (input) => dynamicBackend.store(input),
    };

    fixture.replaceBackend(rotationReplacementBackend);
    await xaiHandle.credentials.modify('xai', async (current) => {
      expect(current).toEqual(credential);
      return rotatedCredential;
    });
    expect(rotationInputs).toEqual([
      expect.objectContaining({ referenceId: 'vault_00000000-0000-7f14-80e1-b9ad27e4a521' }),
    ]);
    const afterRotation = fixture.backendGetterCalls();
    expect(afterRotation).toBeGreaterThan(afterGetAuth);
    await expect(xaiHandle.credentials.read('xai')).resolves.toEqual(rotatedCredential);
    const afterRead = fixture.backendGetterCalls();
    expect(afterRead).toBeGreaterThan(afterRotation);

    fixture.replaceBackend();
    fixture.vaultState.lock();
    await expectAccountError(() => xaiHandle.credentials.read('xai'), LOCKED_ERROR);
    const afterLockedRead = fixture.backendGetterCalls();
    expect(afterLockedRead).toBeGreaterThan(afterRead);
    fixture.vaultState.unlock({ masterKey: Buffer.alloc(32, 23) });
    const unlockedBackend = fixture.vaultState.backend();
    const replacementResolve = vi.spyOn(unlockedBackend, 'resolve');
    const replacementRevoke = vi.spyOn(unlockedBackend, 'revoke');
    const replacementBackend: VaultBackend = {
      health: unlockedBackend.health.bind(unlockedBackend),
      kind: unlockedBackend.kind,
      listReferences: unlockedBackend.listReferences.bind(unlockedBackend),
      assertResolutionCurrent: (input) => unlockedBackend.assertResolutionCurrent(input),
      resolve: (input) => unlockedBackend.resolve(input),
      revoke: (input) => unlockedBackend.revoke(input),
      rotate: unlockedBackend.rotate.bind(unlockedBackend),
      store: unlockedBackend.store.bind(unlockedBackend),
    };
    fixture.replaceBackend(replacementBackend);

    expect(await fixture.manager.getPairHandle(xaiPair)).toBe(xaiHandle);
    await expect(xaiHandle.credentials.read('xai')).resolves.toEqual(rotatedCredential);
    expect(replacementResolve).toHaveBeenCalled();
    const afterReplacementRead = fixture.backendGetterCalls();
    expect(afterReplacementRead).toBeGreaterThan(afterLockedRead);
    await xaiHandle.credentials.delete('xai');
    expect(replacementRevoke).toHaveBeenCalledTimes(1);
    expect(fixture.backendGetterCalls()).toBeGreaterThan(afterReplacementRead);
    await expect(xaiHandle.models.checkAuth('xai')).resolves.toBeUndefined();
    await expect(secondXaiHandle.models.checkAuth('xai')).resolves.toBeUndefined();
    expect(codexHandle.models.getProviders().map((provider) => provider.id)).toEqual([
      'openai-codex',
    ]);
  });

  describe('xAI login import', () => {
    const pair = accountPair('transfer', 'xai');
    const credential = {
      type: 'oauth',
      access: 'test-access-marker',
      refresh: 'test-refresh-marker',
      expires: Date.parse('2027-08-23T00:00:00.000Z'),
    };
    const url = '/api/app/operations/provider-subscription.login-import';
    const request = (value = credential): RequestInit => ({
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...pair, credential: value }),
    });

    it('stores one login in an empty slot and redacts responses, audit and logs', async () => {
      const f = createFixture();
      ensureLocalUser(f.coreDb);
      const app = createApp({
        coreDb: f.coreDb,
        dataRoot: f.dataRoot,
        providerSubscriptionAccountManager: f.manager,
      });
      await f.manager.createAccount(pair);
      f.queueReferenceIds('vault_00000000-0000-7856-bb50-e3f9342f4e6a');
      const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) =>
        vi.spyOn(console, method).mockImplementation(() => {})
      );
      const first = await app.request(url, request());
      expect(first.status).toBe(200);
      const result = await first.json();
      expect(result).toEqual({ status: 'logged_in' });
      const repeat = await app.request(url, request({ ...credential, access: 'replacement' }));
      expect(repeat.status).toBe(409);
      const handle = await f.manager.getPairHandle(pair);
      expect(await handle.credentials.read('xai')).toMatchObject(credential);
      const audit = f.coreDb.sqlite.prepare('SELECT * FROM audit_events').all();
      expect(audit).toContainEqual(
        expect.objectContaining({ action: 'provider_subscription.credential.store' })
      );
      const visible = JSON.stringify([
        result,
        await repeat.text(),
        audit,
        logs.map((log) => log.mock.calls),
      ]);
      for (const marker of [credential.access, credential.refresh, 'replacement'])
        expect(visible).not.toContain(marker);
    });

    it('rejects a remote peer even in local mode', async () => {
      const f = createFixture();
      ensureLocalUser(f.coreDb);
      const app = createApp({
        coreDb: f.coreDb,
        dataRoot: f.dataRoot,
        providerSubscriptionAccountManager: f.manager,
      });
      await f.manager.createAccount(pair);
      const response = await app.fetch(new Request(`http://localhost${url}`, request()), {
        incoming: { socket: { remoteAddress: '192.0.2.1' } },
      });
      expect(response.status).toBe(401);
      expect((await f.manager.getStatus(pair)).status).toBe('logged_out');
    });

    it('rejects a signed-in non-owner without touching the slot', async () => {
      const f = createFixture();
      ensureLocalUser(f.coreDb);
      const id = 'usr_00000000-0000-7691-add4-fc1fc8769319';
      f.coreDb.sqlite
        .prepare(
          "INSERT INTO users (id,display_name,email,email_verified,created_at,updated_at,kind) VALUES (?,?,?,false,?,?,'human')"
        )
        .run(id, 'Other', ['other', 'example.invalid'].join('@'), Date.now(), Date.now());
      const app = createApp({
        mode: 'server',
        auth: {
          api: { getSession: async () => ({ session: { id: 'test-session' }, user: { id } }) },
          handler: async () => Response.json({}),
        },
        coreDb: f.coreDb,
        dataRoot: f.dataRoot,
        providerSubscriptionAccountManager: f.manager,
      });
      await f.manager.createAccount(pair);
      const response = await app.request(url, request());
      expect(response.status).toBe(403);
      expect((await f.manager.getStatus(pair)).status).toBe('logged_out');
    });
  });

  it('keeps the admitted account caller and credential on lifecycle success and failure', async () => {
    const fixture = createFixture();
    try {
      const user = ensureLocalUser(fixture.coreDb);
      const app = createApp({
        coreDb: fixture.coreDb,
        dataRoot: fixture.dataRoot,
        providerSubscriptionAccountManager: fixture.manager,
      });
      const pair = accountPair('attributed');
      const invoke = () =>
        app.request(...operationRequest('provider-subscription.account-create', pair));
      expect((await invoke()).status).toBe(200);
      expect((await invoke()).status).toBe(409);
      const rows = fixture.coreDb.sqlite
        .prepare(
          "SELECT actor_json, authentication_json, outcome FROM audit_events WHERE action = 'provider_subscription.account.create' ORDER BY rowid"
        )
        .all() as { actor_json: string; authentication_json: string; outcome: string }[];
      expect(
        rows.map((row) => ({
          actor: JSON.parse(row.actor_json),
          authentication: JSON.parse(row.authentication_json),
          outcome: row.outcome,
        }))
      ).toEqual([
        {
          actor: { kind: 'user', id: user },
          authentication: { credentialKind: 'local', credentialId: null },
          outcome: 'succeeded',
        },
        {
          actor: { kind: 'user', id: user },
          authentication: { credentialKind: 'local', credentialId: null },
          outcome: 'failed',
        },
      ]);
    } finally {
      fixture.close();
    }
  });

  it('emits exact lifecycle success and failure evidence while plaintext canaries stay encrypted', async () => {
    const fixture = createFixture();
    const pair = accountPair('audit_lifecycle');
    const accessCanary = 'access-canary-never-plaintext';
    const refreshCanary = 'refresh-canary-never-plaintext';
    const accountCanary = 'acct_00000000-0000-7fd8-9675-4a16f2592128';
    const emailCanary = 'raw-email-canary@example.invalid';
    const upstreamCanary = 'upstream-body-canary-never-plaintext';
    const logCanary = 'log-canary-never-plaintext';
    const pathCanary = fixture.dataRoot;
    const canaries = [
      accessCanary,
      refreshCanary,
      accountCanary,
      emailCanary,
      upstreamCanary,
      pathCanary,
      logCanary,
    ];
    const capturedConsole: unknown[][] = [];
    const consoleCapture = captureConsole(capturedConsole);
    vi.spyOn(console, 'debug').mockImplementation(consoleCapture);
    vi.spyOn(console, 'error').mockImplementation(consoleCapture);
    vi.spyOn(console, 'info').mockImplementation(consoleCapture);
    vi.spyOn(console, 'log').mockImplementation(consoleCapture);
    vi.spyOn(console, 'warn').mockImplementation(consoleCapture);
    fixture.queueReferenceIds('vault_00000000-0000-76b6-bb44-69ed58d73f3b');

    const created = await fixture.manager.createAccount({ ...pair, displayName: 'Audit Slot' });
    const updated = await fixture.manager.updateAccount(pair, {
      displayName: 'Audit Slot Renamed',
    });
    const handle = await fixture.manager.getPairHandle(pair);
    const firstCredential: OAuthCredential = {
      access: accessCanary,
      accountId: accountCanary,
      email: emailCanary,
      expires: Date.parse('2026-08-23T00:00:00.000Z'),
      logHint: logCanary,
      pathHint: pathCanary,
      refresh: refreshCanary,
      type: 'oauth',
      upstreamBody: upstreamCanary,
    };
    await handle.credentials.modify('openai-codex', async () => firstCredential);
    const firstEntry = join(
      fixture.dataRoot,
      'server',
      'vault',
      'entries',
      'vault_00000000-0000-76b6-bb44-69ed58d73f3b',
      '1.enc'
    );

    expect(existsSync(firstEntry)).toBe(true);
    expect(findLiteralCanaryBytes(fixture.dataRoot, canaries)).toEqual([]);

    const rotatedCredential: OAuthCredential = {
      ...firstCredential,
      access: `${accessCanary}-rotated`,
      expires: Date.parse('2026-09-23T00:00:00.000Z'),
      refresh: `${refreshCanary}-rotated`,
    };
    await handle.credentials.modify('openai-codex', async (current) => {
      expect(current).toEqual(firstCredential);
      return rotatedCredential;
    });
    expect(fixture.backend().listReferences()).toEqual([
      expect.objectContaining({
        currentVersion: 2,
        referenceId: 'vault_00000000-0000-76b6-bb44-69ed58d73f3b',
        revoked: false,
        versionCount: 2,
      }),
    ]);
    expect(findLiteralCanaryBytes(fixture.dataRoot, canaries)).toEqual([]);

    const duplicateError = await expectAccountError(
      () => fixture.manager.createAccount(pair),
      ACCOUNT_EXISTS_ERROR
    );
    fixture.vaultState.lock();
    const lockedError = await expectAccountError(
      () => fixture.manager.reconcileAccount(pair),
      LOCKED_ERROR
    );
    fixture.vaultState.unlock({ masterKey: Buffer.alloc(32, 23) });
    await expect(handle.credentials.read('openai-codex')).resolves.toEqual(rotatedCredential);
    const reconciled = await fixture.manager.reconcileAccount(pair);
    const listed = await fixture.manager.listAccounts('openai-codex');
    const safeError = await expectAccountError(
      () => handle.credentials.read(`foreign-${upstreamCanary}`),
      PROVIDER_ERROR
    );
    await handle.credentials.delete('openai-codex');
    expect(findLiteralCanaryBytes(fixture.dataRoot, canaries)).toEqual([]);
    await fixture.manager.deleteAccount(pair);

    const expectedActions = [
      'provider_subscription.account.create',
      'provider_subscription.account.update',
      'provider_subscription.account.delete',
      'provider_subscription.credential.store',
      'provider_subscription.credential.rotate',
      'provider_subscription.credential.revoke',
      'provider_subscription.reconcile',
    ];
    const expectedSummaries: Record<string, string> = {
      'provider_subscription.account.create': 'Provider subscription account created.',
      'provider_subscription.account.delete': 'Provider subscription account deleted.',
      'provider_subscription.account.update': 'Provider subscription account updated.',
      'provider_subscription.credential.revoke': 'Provider subscription credential revoked.',
      'provider_subscription.credential.rotate': 'Provider subscription credential rotated.',
      'provider_subscription.credential.store': 'Provider subscription credential stored.',
      'provider_subscription.reconcile': 'Provider subscription account reconciled.',
    };
    const allAuditRows = fixture.coreDb.sqlite
      .prepare('SELECT rowid, * FROM audit_events ORDER BY rowid ASC')
      .all() as Array<{
      readonly action: string;
      readonly error_code: string | null;
      readonly outcome: string;
      readonly resource: string | null;
      readonly rowid: number;
      readonly summary: string;
      readonly [key: string]: unknown;
    }>;
    expect(
      allAuditRows.every(
        (row) => row.action === 'vault.resolve' || expectedActions.includes(row.action)
      )
    ).toBe(true);
    const providerAuditRows = allAuditRows.filter((row) => row.action !== 'vault.resolve');
    for (const row of providerAuditRows) {
      expect(row).toMatchObject({
        actor_json: null,
        agent_id: null,
        launch_id: null,
        capability_call_id: null,
        category: 'system',
        item_id: null,
        permission_decision_id: null,
        protocol_version: null,
        request_id: null,
        resource_revision: null,
        severity: row.outcome === 'succeeded' ? 'info' : 'error',
        subject_json: null,
        thread_id: null,
        turn_id: null,
        vault_grant_id: null,
        workspace_id: null,
      });
    }
    const lifecycleProjection = providerAuditRows.map((row) => ({
      action: row.action,
      error_code: row.error_code,
      outcome: row.outcome,
      resource: row.resource,
      summary: row.summary,
    }));

    expect([...new Set(providerAuditRows.map((row) => row.action))].sort()).toEqual(
      [...expectedActions].sort()
    );
    expect(lifecycleProjection).toEqual([
      {
        action: 'provider_subscription.account.create',
        error_code: null,
        outcome: 'succeeded',
        resource: 'provider-subscription:openai-codex:audit_lifecycle',
        summary: expectedSummaries['provider_subscription.account.create'],
      },
      {
        action: 'provider_subscription.account.update',
        error_code: null,
        outcome: 'succeeded',
        resource: 'provider-subscription:openai-codex:audit_lifecycle',
        summary: expectedSummaries['provider_subscription.account.update'],
      },
      {
        action: 'provider_subscription.credential.store',
        error_code: null,
        outcome: 'succeeded',
        resource: 'provider-subscription:openai-codex:audit_lifecycle',
        summary: expectedSummaries['provider_subscription.credential.store'],
      },
      {
        action: 'provider_subscription.credential.rotate',
        error_code: null,
        outcome: 'succeeded',
        resource: 'provider-subscription:openai-codex:audit_lifecycle',
        summary: expectedSummaries['provider_subscription.credential.rotate'],
      },
      {
        action: 'provider_subscription.account.create',
        error_code: ACCOUNT_EXISTS_ERROR.code,
        outcome: 'failed',
        resource: 'provider-subscription:openai-codex:audit_lifecycle',
        summary: 'Provider subscription account creation failed.',
      },
      {
        action: 'provider_subscription.reconcile',
        error_code: LOCKED_ERROR.code,
        outcome: 'failed',
        resource: 'provider-subscription:openai-codex:audit_lifecycle',
        summary: 'Provider subscription account reconciliation failed.',
      },
      {
        action: 'provider_subscription.reconcile',
        error_code: null,
        outcome: 'succeeded',
        resource: 'provider-subscription:openai-codex:audit_lifecycle',
        summary: expectedSummaries['provider_subscription.reconcile'],
      },
      {
        action: 'provider_subscription.credential.revoke',
        error_code: null,
        outcome: 'succeeded',
        resource: 'provider-subscription:openai-codex:audit_lifecycle',
        summary: expectedSummaries['provider_subscription.credential.revoke'],
      },
      {
        action: 'provider_subscription.account.delete',
        error_code: null,
        outcome: 'succeeded',
        resource: 'provider-subscription:openai-codex:audit_lifecycle',
        summary: expectedSummaries['provider_subscription.account.delete'],
      },
    ]);
    const forbiddenLifecycleValues = [
      ...canaries,
      'vault_00000000-0000-76b6-bb44-69ed58d73f3b',
      'encrypted-file://',
    ];
    for (const forbidden of forbiddenLifecycleValues) {
      expect(JSON.stringify(providerAuditRows)).not.toContain(forbidden);
    }
    for (const canary of canaries) {
      expect(JSON.stringify(allAuditRows)).not.toContain(canary);
    }

    const vaultResolveRows = allAuditRows.filter((row) => row.action === 'vault.resolve');
    const vaultUseRows = listVaultUseRecords(fixture.coreDb);

    expect(vaultResolveRows).toHaveLength(3);
    expect(vaultUseRows).toHaveLength(3);
    expect(vaultUseRows.map((row) => row.materialVersion).sort()).toEqual([1, 2, 2]);
    expect(new Set(vaultUseRows.map((row) => row.auditEventId))).toEqual(
      new Set(vaultResolveRows.map((row) => row.audit_event_id))
    );
    for (const use of vaultUseRows) {
      expect(use).toEqual({
        launchId: null,
        auditEventId: expect.stringMatching(/^aud_/),
        backendKind: 'encrypted-file',
        capabilityCallId: null,
        failureCode: null,
        grantId: null,
        materialVersion: expect.any(Number),
        outcome: 'succeeded',
        ownerScope: 'server',
        planId: null,
        receiptId: null,
        resolvingPath: 'provider',
        usedAt: DEFAULT_TIME,
        useId: expect.any(String),
        vaultReferenceId: 'vault_00000000-0000-76b6-bb44-69ed58d73f3b',
        workspaceId: null,
      });
      expect(vaultResolveRows.find((row) => row.audit_event_id === use.auditEventId)).toMatchObject(
        {
          action: 'vault.resolve',
          audit_event_id: use.auditEventId,
          category: 'system',
          error_code: null,
          outcome: 'succeeded',
          resource: 'vault:vault_00000000-0000-76b6-bb44-69ed58d73f3b',
          severity: 'info',
          summary: 'Vault reference resolved.',
        }
      );
    }
    expect(fixture.backend().listReferences()).toEqual([
      expect.objectContaining({
        currentVersion: 2,
        referenceId: 'vault_00000000-0000-76b6-bb44-69ed58d73f3b',
        revoked: true,
        versionCount: 2,
      }),
    ]);

    const safeProjection = JSON.stringify({
      created,
      duplicateError: completeErrorProjection(duplicateError),
      error: completeErrorProjection(safeError),
      listed,
      lockedError: completeErrorProjection(lockedError),
      reconciled,
      updated,
    });
    const evidenceProjection = JSON.stringify({
      capturedConsole,
      providerAuditRows,
      vaultResolveRows,
      vaultUseRows,
    });

    for (const canary of [...canaries, 'vault_00000000-0000-76b6-bb44-69ed58d73f3b']) {
      expect(safeProjection).not.toContain(canary);
    }
    for (const canary of canaries) {
      expect(evidenceProjection).not.toContain(canary);
    }
    expect(capturedConsole).toEqual([]);
    expect(findLiteralCanaryBytes(fixture.dataRoot, canaries)).toEqual([]);

    const revokeFailureFixture = createFixture();
    const revokeFailurePair = accountPair('revoke_resolve_failure');
    const revokeFailureHandle = await createStoredPair(
      revokeFailureFixture,
      revokeFailurePair,
      'vault_00000000-0000-7015-8bb3-3f408ad37ef5'
    );
    const revokeFailureBackend = revokeFailureFixture.backend();
    const revokeFailureCanary = 'raw-revoke-resolve-failure-canary';
    const revokeFailureResolve = vi
      .spyOn(revokeFailureBackend, 'resolve')
      .mockImplementationOnce(() => {
        throw new Error(revokeFailureCanary);
      });
    const revokeFailureRevoke = vi.spyOn(revokeFailureBackend, 'revoke');
    const revokeFailureBefore = authoritySnapshot(revokeFailureFixture);
    const revokeFailureError = await expectAccountError(
      () => revokeFailureHandle.credentials.delete('openai-codex'),
      PERSISTENCE_ERROR
    );

    expect(revokeFailureResolve).toHaveBeenCalledTimes(1);
    expect(revokeFailureRevoke).not.toHaveBeenCalled();
    expect(authoritySnapshot(revokeFailureFixture)).toEqual(revokeFailureBefore);
    const revokeFailureAudit = revokeFailureFixture.coreDb.sqlite
      .prepare(
        `SELECT rowid, *
         FROM audit_events
         WHERE action = 'provider_subscription.credential.revoke'
         ORDER BY rowid DESC
         LIMIT 1`
      )
      .get();
    expect.soft(revokeFailureAudit).toMatchObject({
      action: 'provider_subscription.credential.revoke',
      error_code: PERSISTENCE_ERROR.code,
      outcome: 'failed',
      resource: 'provider-subscription:openai-codex:revoke_resolve_failure',
      severity: 'error',
      summary: 'Provider subscription credential revocation failed.',
    });
    expect(
      JSON.stringify({
        audit: revokeFailureAudit,
        error: completeErrorProjection(revokeFailureError),
      })
    ).not.toContain(revokeFailureCanary);

    const rawAuditFixture = createFixture();
    const rawAuditPair = accountPair('raw_audit_insert');
    await rawAuditFixture.manager.createAccount(rawAuditPair);
    const rawAuditCanary = 'raw-audit-insert-failure-canary';
    const rawAuditWriter = getControlStoreWorkerClient();
    const publishRawAudit = rawAuditWriter.vault.bind(rawAuditWriter);
    let rawAuditFailureEntered = false;
    // Fail the actual publication boundary without retaining the canary in SQLite SQL text.
    const rawAuditFailure = vi.spyOn(rawAuditWriter, 'vault').mockImplementation((...args) => {
      if (
        args[0] === rawAuditFixture.coreDb &&
        args[1] === 'audit-insert' &&
        Reflect.get(args[2], 'action') === 'provider_subscription.account.update' &&
        Reflect.get(args[2], 'resource') ===
          `provider-subscription:${rawAuditPair.subscriptionProviderId}:${rawAuditPair.accountSlotId}`
      ) {
        const failingPublication: Parameters<typeof rawAuditWriter.vault> = [...args];
        failingPublication[3] = async () => {
          await args[3]?.();
          rawAuditFailureEntered = true;
          throw new Error(rawAuditCanary);
        };
        return publishRawAudit(...failingPublication);
      }
      return publishRawAudit(...args);
    });

    let rawAuditError: unknown;
    try {
      await rawAuditFixture.manager.updateAccount(rawAuditPair, { displayName: 'Still Safe' });
    } catch (error) {
      rawAuditError = error;
    }
    expect.soft(rawAuditError).toBeInstanceOf(ProviderSubscriptionAccountError);
    expect.soft(rawAuditError).toMatchObject(PERSISTENCE_ERROR);
    expect.soft((rawAuditError as Error | undefined)?.message).toBe(PERSISTENCE_ERROR.message);
    rawAuditFailure.mockRestore();
    expect.soft(rawAuditFailureEntered).toBe(true);
    const injectedFailureCanaries = [revokeFailureCanary, rawAuditCanary];
    const injectedFailureEvidence = JSON.stringify({
      capturedConsole,
      rawAuditError: completeErrorProjection(rawAuditError),
      revokeFailureAudit,
      revokeFailureError: completeErrorProjection(revokeFailureError),
    });
    for (const canary of injectedFailureCanaries) {
      expect.soft(injectedFailureEvidence).not.toContain(canary);
    }
    expect.soft(capturedConsole).toEqual([]);
    for (const root of [revokeFailureFixture.dataRoot, rawAuditFixture.dataRoot]) {
      expect.soft(findLiteralCanaryBytes(root, injectedFailureCanaries)).toEqual([]);
    }
  });

  it('fails both pre-accept provider terminal outcomes without credential or authority writes', async () => {
    for (const outcome of ['reject', 'resolve'] as const) {
      const fixture = createFixture();
      const pair = accountPair(`pre_accept_${outcome}`);
      await fixture.manager.createAccount(pair);
      const handle = await fixture.manager.getPairHandle(pair);
      const oauth = requireProviderOAuth(handle, pair);
      const modify = vi.spyOn(handle.credentials, 'modify');
      const canary = `raw-pre-accept-${outcome}-canary`;
      const before = authoritySnapshot(fixture);

      vi.spyOn(oauth, 'login').mockImplementation(async () => {
        if (outcome === 'reject') {
          throw new Error(canary);
        }
        return oauthCredential(canary);
      });

      const failure = await expectAccountError(
        () => lifecycleOperations(fixture.manager).startLogin(pair),
        PROVIDER_UNAVAILABLE_ERROR
      );

      expect(modify).not.toHaveBeenCalled();
      expect(authoritySnapshot(fixture)).toEqual(before);
      expect(JSON.stringify(completeErrorProjection(failure))).not.toContain(canary);
    }
  });

  it('admits one simultaneous start and projects accepted success or failure through manager state', async () => {
    const fixture = createFixture();
    const pair = accountPair('simultaneous_start');
    fixture.queueReferenceIds('vault_00000000-0000-7adf-a277-d0b2ab14f0a1');
    await fixture.manager.createAccount(pair);
    const handle = await fixture.manager.getPairHandle(pair);
    const oauth = requireProviderOAuth(handle, pair);
    const modelsLogin = vi.spyOn(handle.models, 'login');
    const releaseLogin = deferredGate();
    const credentialStored = deferredGate();
    const credential = oauthCredential('simultaneous-success');
    const realModify = handle.credentials.modify.bind(handle.credentials);
    const modify = vi
      .spyOn(handle.credentials, 'modify')
      .mockImplementation(async (providerId, update) => {
        const result = await realModify(providerId, update);
        credentialStored.resolve();
        return result;
      });

    vi.spyOn(oauth, 'login').mockImplementation(async (interaction: AuthInteraction) => {
      interaction.notify({
        type: 'device_code',
        userCode: 'SIMULTANEOUS',
        verificationUri: 'https://login.example.test/simultaneous',
      });
      await releaseLogin.promise;
      return credential;
    });

    const lifecycle = lifecycleOperations(fixture.manager);
    const starts = await Promise.allSettled([
      lifecycle.startLogin(pair),
      lifecycle.startLogin(pair),
    ]);
    const accepted = starts.filter(
      (result): result is PromiseFulfilledResult<ManagerLifecycleSnapshot> =>
        result.status === 'fulfilled'
    );
    const rejected = starts.filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected'
    );

    expect(accepted).toHaveLength(1);
    expect(accepted[0]?.value).toMatchObject({
      interaction: {
        mode: 'device_code',
        userCode: 'SIMULTANEOUS',
        verificationUrl: 'https://login.example.test/simultaneous',
      },
      status: 'pending',
    });
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toBeInstanceOf(ProviderSubscriptionAccountError);
    expect(rejected[0]?.reason).toMatchObject(LOGIN_ACTIVE_ERROR);

    releaseLogin.resolve();
    await credentialStored.promise;
    await expect(handle.credentials.read(pair.subscriptionProviderId)).resolves.toEqual(credential);
    await expect(lifecycle.getStatus(pair)).resolves.toMatchObject({ status: 'logged_in' });
    expect(modify).toHaveBeenCalledTimes(1);
    expect(modelsLogin).not.toHaveBeenCalled();

    const failureFixture = createFixture();
    const failurePair = accountPair('accepted_failure');
    await failureFixture.manager.createAccount(failurePair);
    const failureHandle = await failureFixture.manager.getPairHandle(failurePair);
    const failureOAuth = requireProviderOAuth(failureHandle, failurePair);
    const failureModify = vi.spyOn(failureHandle.credentials, 'modify');
    const canary = 'raw-accepted-provider-failure-canary';
    const failureBefore = authoritySnapshot(failureFixture);

    vi.spyOn(failureOAuth, 'login').mockImplementation(async (interaction: AuthInteraction) => {
      interaction.notify({
        type: 'device_code',
        userCode: 'FAIL-LATER',
        verificationUri: 'https://login.example.test/fail-later',
      });
      throw new Error(canary);
    });

    const failureLifecycle = lifecycleOperations(failureFixture.manager);
    await expect(failureLifecycle.startLogin(failurePair)).resolves.toMatchObject({
      status: 'pending',
    });
    const failureStatus = await failureLifecycle.getStatus(failurePair);

    expect(failureStatus).toMatchObject({
      message: LOGIN_ERROR_MESSAGE,
      status: 'error',
    });
    expect(JSON.stringify(failureStatus)).not.toContain(canary);
    expect(failureModify).not.toHaveBeenCalled();
    expect(authoritySnapshot(failureFixture)).toEqual(failureBefore);
  });

  it('linearizes delete against start and keeps cancellation settling until stale completion is inert', async () => {
    const deleteFirstFixture = createFixture();
    const deleteFirstPair = accountPair('delete_first');
    await deleteFirstFixture.manager.createAccount(deleteFirstPair);
    const deleteFirstLifecycle = lifecycleOperations(deleteFirstFixture.manager);
    const deletion = deleteFirstFixture.manager.deleteAccount(deleteFirstPair);
    const lateStart = deleteFirstLifecycle.startLogin(deleteFirstPair);
    void lateStart.catch(() => undefined);

    await expect(deletion).resolves.toBeUndefined();
    await expectAccountError(() => lateStart, ACCOUNT_NOT_FOUND_ERROR);

    const fixture = createFixture();
    const pair = accountPair('start_first', 'xai');
    await fixture.manager.createAccount(pair);
    const handle = await fixture.manager.getPairHandle(pair);
    const oauth = requireProviderOAuth(handle, pair);
    const modelsLogin = vi.spyOn(handle.models, 'login');
    const releaseProvider = deferredGate();
    const modifyEntered = deferredGate();
    const releaseModify = deferredGate();
    const updaterResults = vi.fn();
    const aborted = deferredGate();
    const realModify = handle.credentials.modify.bind(handle.credentials);
    const modify = vi
      .spyOn(handle.credentials, 'modify')
      .mockImplementation(async (providerId, update) => {
        modifyEntered.resolve();
        await releaseModify.promise;
        return realModify(providerId, async () => {
          const result = await update(oauthCredential('cancelled-existing'));
          updaterResults(result);
          return result;
        });
      });
    vi.spyOn(oauth, 'login').mockImplementation(async (interaction: AuthInteraction) => {
      interaction.signal?.addEventListener('abort', aborted.resolve, { once: true });
      interaction.notify({
        type: 'device_code',
        userCode: 'CANCEL-LATE',
        verificationUri: 'https://login.example.test/cancel-late',
      });
      await releaseProvider.promise;
      return oauthCredential('cancelled-late-success');
    });

    const lifecycle = lifecycleOperations(fixture.manager);
    const pending = await lifecycle.startLogin(pair);
    expect(pending).toMatchObject({ status: 'pending' });
    const pendingDeletion = fixture.manager.deleteAccount(pair);
    await aborted.promise;
    releaseProvider.resolve();
    await modifyEntered.promise;
    await expectAccountError(() => lifecycle.startLogin(pair), LOGIN_ACTIVE_ERROR);
    releaseModify.resolve();
    await expect(pendingDeletion).resolves.toBeUndefined();
    expect(modify).toHaveBeenCalledTimes(1);
    expect(modelsLogin).not.toHaveBeenCalled();
    expect(
      existsSync(
        join(
          fixture.dataRoot,
          'server/files/provider-subscriptions',
          pair.subscriptionProviderId,
          'accounts',
          pair.accountSlotId,
          'account.json'
        )
      )
    ).toBe(false);
    expect(fixture.backend().listReferences()).toEqual([]);
    expect(updaterResults.mock.calls).toEqual([[undefined]]);
  });

  it('rejects invalid account authority before cancelling login', async () => {
    const fixture = createFixture();
    const pair = accountPair('login_invalid_delete');
    await fixture.manager.createAccount(pair);
    const handle = await fixture.manager.getPairHandle(pair);
    const oauth = requireProviderOAuth(handle, pair);
    const aborted = vi.fn();
    vi.spyOn(oauth, 'login').mockImplementation(async (interaction: AuthInteraction) => {
      interaction.notify({
        type: 'device_code',
        userCode: 'INVALID-DELETE',
        verificationUri: 'https://login.example.test/invalid-delete',
      });
      return new Promise<OAuthCredential>((_resolve, reject) => {
        interaction.signal?.addEventListener('abort', () => reject(aborted()), { once: true });
      });
    });
    await expect(lifecycleOperations(fixture.manager).startLogin(pair)).resolves.toMatchObject({
      status: 'pending',
    });
    writeAccountJson(
      fixture.dataRoot,
      pair,
      validAccountRecord(pair, { vaultReferenceId: 'vault_00000000-0000-779b-80eb-ff407b303de3' })
    );
    await createExactCoreReference(fixture, 'vault_00000000-0000-779b-80eb-ff407b303de3');
    mutateCoreReference(
      fixture,
      'vault_00000000-0000-779b-80eb-ff407b303de3',
      "secret_kind = 'provider-api-key'"
    );
    await expectAccountError(() => fixture.manager.deleteAccount(pair), PERSISTENCE_ERROR);
    expect(aborted).not.toHaveBeenCalled();
  });

  it('rejects invalid account authority before cancelling an accepted login', async () => {
    const fixture = createFixture();
    const pair = accountPair('login_invalid_cancel');
    await fixture.manager.createAccount(pair);
    const handle = await fixture.manager.getPairHandle(pair);
    const oauth = requireProviderOAuth(handle, pair);
    const aborted = vi.fn();
    vi.spyOn(oauth, 'login').mockImplementation(async (interaction: AuthInteraction) => {
      interaction.notify({
        type: 'device_code',
        userCode: 'INVALID-CANCEL',
        verificationUri: 'https://login.example.test/invalid-cancel',
      });
      return new Promise<OAuthCredential>((_resolve, reject) => {
        interaction.signal?.addEventListener('abort', () => reject(aborted()), { once: true });
      });
    });
    const lifecycle = lifecycleOperations(fixture.manager);
    const pending = await lifecycle.startLogin(pair);
    writeAccountJson(
      fixture.dataRoot,
      pair,
      validAccountRecord(pair, { vaultReferenceId: 'vault_00000000-0000-752d-9b1d-28eb30b15d0f' })
    );
    await createExactCoreReference(fixture, 'vault_00000000-0000-752d-9b1d-28eb30b15d0f');

    await expectAccountError(
      () => lifecycle.cancelLogin(pair, pending.interaction?.interactionId ?? ''),
      PERSISTENCE_ERROR
    );
    expect(aborted).not.toHaveBeenCalled();
  });

  it('lets admitted refresh finish before logout and blocks starts until logout settlement', async () => {
    const refreshFixture = createFixture();
    const refreshPair = accountPair('refresh_then_logout');
    const refreshHandle = await createStoredPair(
      refreshFixture,
      refreshPair,
      'vault_00000000-0000-75fe-a5d1-ee3d06f1606a',
      oauthCredential('refresh-v1')
    );
    const refreshEntered = deferredGate();
    const releaseRefresh = deferredGate();
    const events: string[] = [];
    const backend = refreshFixture.backend();
    const realRevoke = backend.revoke.bind(backend);

    vi.spyOn(backend, 'revoke').mockImplementation((input) => {
      events.push('logout:revoke');
      expect(backend.listReferences()).toContainEqual(
        expect.objectContaining({
          currentVersion: 2,
          referenceId: 'vault_00000000-0000-75fe-a5d1-ee3d06f1606a',
          revoked: false,
        })
      );
      return realRevoke(input);
    });

    const refresh = refreshHandle.credentials.modify(
      refreshPair.subscriptionProviderId,
      async (current) => {
        events.push('refresh:start');
        expect(current).toEqual(oauthCredential('refresh-v1'));
        refreshEntered.resolve();
        await releaseRefresh.promise;
        events.push('refresh:end');
        return oauthCredential('refresh-v2');
      }
    );
    await refreshEntered.promise;
    let logoutSettled = false;
    const logout = lifecycleOperations(refreshFixture.manager)
      .logout(refreshPair)
      .finally(() => {
        logoutSettled = true;
      });

    expect(logoutSettled).toBe(false);
    expect(events).toEqual(['refresh:start']);
    releaseRefresh.resolve();
    await expect(refresh).resolves.toEqual(oauthCredential('refresh-v2'));
    await expect(logout).resolves.toMatchObject({ status: 'logged_out' });
    expect(events).toEqual(['refresh:start', 'refresh:end', 'logout:revoke']);
    await expect(
      refreshHandle.credentials.read(refreshPair.subscriptionProviderId)
    ).resolves.toBeUndefined();

    const settlingFixture = createFixture();
    const settlingPair = accountPair('logout_settling');
    await settlingFixture.manager.createAccount(settlingPair);
    const settlingHandle = await settlingFixture.manager.getPairHandle(settlingPair);
    const settlingOAuth = requireProviderOAuth(settlingHandle, settlingPair);
    const releaseProvider = deferredGate();
    const aborted = deferredGate();
    const settlingBefore = authoritySnapshot(settlingFixture);

    vi.spyOn(settlingOAuth, 'login').mockImplementation(async (interaction: AuthInteraction) => {
      interaction.signal?.addEventListener('abort', aborted.resolve, { once: true });
      interaction.notify({
        type: 'device_code',
        userCode: 'LOGOUT-LATE',
        verificationUri: 'https://login.example.test/logout-late',
      });
      await releaseProvider.promise;
      return oauthCredential('logout-late-success');
    });

    const settlingLifecycle = lifecycleOperations(settlingFixture.manager);
    await expect(settlingLifecycle.startLogin(settlingPair)).resolves.toMatchObject({
      status: 'pending',
    });
    const settlingLogout = settlingLifecycle.logout(settlingPair);
    await aborted.promise;
    await expectAccountError(() => settlingLifecycle.startLogin(settlingPair), LOGIN_ACTIVE_ERROR);
    releaseProvider.resolve();

    await expect(settlingLogout).resolves.toMatchObject({ status: 'logged_out' });
    await expect(
      settlingHandle.credentials.read(settlingPair.subscriptionProviderId)
    ).resolves.toBeUndefined();
    expect(authoritySnapshot(settlingFixture)).toEqual(settlingBefore);
  });

  it('rejects invalid account authority before aborting login or invoking Models logout', async () => {
    const invalidLogoutFixture = createFixture();
    const invalidLogoutPair = accountPair('login_invalid_logout');
    await invalidLogoutFixture.manager.createAccount(invalidLogoutPair);
    const invalidLogoutHandle = await invalidLogoutFixture.manager.getPairHandle(invalidLogoutPair);
    const invalidLogoutOAuth = requireProviderOAuth(invalidLogoutHandle, invalidLogoutPair);
    const invalidLogoutAbort = vi.fn();
    const invalidModelsLogout = vi.spyOn(invalidLogoutHandle.models, 'logout');
    vi.spyOn(invalidLogoutOAuth, 'login').mockImplementation(
      async (interaction: AuthInteraction) => {
        interaction.notify({
          type: 'device_code',
          userCode: 'INVALID-LOGOUT',
          verificationUri: 'https://login.example.test/invalid-logout',
        });
        return new Promise<OAuthCredential>((_resolve, reject) => {
          interaction.signal?.addEventListener('abort', () => reject(invalidLogoutAbort()), {
            once: true,
          });
        });
      }
    );
    await expect(
      lifecycleOperations(invalidLogoutFixture.manager).startLogin(invalidLogoutPair)
    ).resolves.toMatchObject({ status: 'pending' });
    writeAccountJson(
      invalidLogoutFixture.dataRoot,
      invalidLogoutPair,
      validAccountRecord(invalidLogoutPair, {
        vaultReferenceId: 'vault_00000000-0000-708a-80e9-c7af21ac9e04',
      })
    );
    await createExactCoreReference(
      invalidLogoutFixture,
      'vault_00000000-0000-708a-80e9-c7af21ac9e04'
    );
    mutateCoreReference(
      invalidLogoutFixture,
      'vault_00000000-0000-708a-80e9-c7af21ac9e04',
      "secret_kind = 'provider-api-key'"
    );

    await expectAccountError(
      () => lifecycleOperations(invalidLogoutFixture.manager).logout(invalidLogoutPair),
      PERSISTENCE_ERROR
    );
    expect(invalidLogoutAbort).not.toHaveBeenCalled();
    expect(invalidModelsLogout).not.toHaveBeenCalled();
  });

  it.each([
    {
      backendCode: 'vault-locked',
      expected: LOCKED_ERROR,
      slot: 'logout_locked',
    },
    {
      backendCode: 'backend-unavailable',
      expected: VAULT_UNAVAILABLE_ERROR,
      slot: 'logout_unavailable',
    },
  ] as const)(
    'maps stock Models logout $backendCode failures without changing authority',
    async (failure) => {
      const fixture = createFixture();
      const pair = accountPair(failure.slot);
      await createStoredPair(fixture, pair, testEntityId('vault', `${failure.slot}_r1`));
      const revoke = vi.spyOn(fixture.backend(), 'revoke').mockImplementation(() => {
        throw new VaultBackendError(failure.backendCode, 'Private backend failure.');
      });
      const before = authoritySnapshot(fixture);

      await expectAccountError(
        () => lifecycleOperations(fixture.manager).logout(pair),
        failure.expected
      );
      expect(revoke).toHaveBeenCalledTimes(1);
      expect(authoritySnapshot(fixture)).toEqual(before);
    }
  );

  it('continues logout from a current credential tombstone without retrying Vault writes', async () => {
    const tombstoneFixture = createFixture();
    const tombstonePair = accountPair('logout_current_tombstone');
    const tombstoneHandle = await createStoredPair(
      tombstoneFixture,
      tombstonePair,
      'vault_00000000-0000-7c8b-811e-ddce0e3ef567'
    );
    tombstoneFixture
      .backend()
      .revoke({ referenceId: 'vault_00000000-0000-7c8b-811e-ddce0e3ef567' });
    const tombstoneRetryWrites = [
      vi.spyOn(tombstoneFixture.backend(), 'store'),
      vi.spyOn(tombstoneFixture.backend(), 'rotate'),
      vi.spyOn(tombstoneFixture.backend(), 'revoke'),
    ];

    await expect(
      lifecycleOperations(tombstoneFixture.manager).logout(tombstonePair)
    ).resolves.toMatchObject({ status: 'logged_out' });
    for (const write of tombstoneRetryWrites) {
      expect(write).not.toHaveBeenCalled();
    }
    expect(readAccountJson(tombstoneFixture.dataRoot, tombstonePair)).toEqual({
      accountSlotId: 'logout_current_tombstone',
      createdAt: DEFAULT_TIME,
      schemaVersion: 1,
      status: 'logged_out',
      subscriptionProviderId: 'openai-codex',
      updatedAt: DEFAULT_TIME,
    });
    expect(
      getVaultReference(tombstoneFixture.coreDb, 'vault_00000000-0000-7c8b-811e-ddce0e3ef567')
    ).toMatchObject({
      currentVersion: 1,
      status: 'revoked',
    });
    await expect(
      tombstoneHandle.credentials.read(tombstonePair.subscriptionProviderId)
    ).resolves.toBeUndefined();
  });
});

describe('same-credential inference observations', () => {
  it.each(['openai-codex', 'xai'] as const)(
    'records and clears only the exact %s account and version',
    async (subscriptionProviderId) => {
      const fixture = createFixture();
      const pair = { subscriptionProviderId, accountSlotId: 'observed' };
      const handle = await createStoredPair(
        fixture,
        pair,
        'vault_00000000-0000-71b0-bf66-b1dd14f78f14'
      );
      const presented = (await handle.resolveInferenceAuth())?.presented;
      expect(presented).toBeDefined();
      const before = authoritySnapshot(fixture);
      await handle.observeInference(
        presented!,
        { kind: 'auth_rejected', settled: true, status: 401 },
        Date.now() + 1000
      );
      expect(await handle.getObservation()).toMatchObject({
        accessRejected: { observedAt: DEFAULT_TIME },
      });
      expect(await fixture.manager.getStatus(pair)).toMatchObject({ status: 'logged_in' });
      expect(authoritySnapshot(fixture)).toEqual(before);
      await handle.observeInference(presented!, {
        kind: 'quota_exhausted',
        settled: true,
        providerCode: 'insufficient_quota',
      });
      expect(await handle.getObservation()).toMatchObject({
        accessRejected: { observedAt: DEFAULT_TIME },
        quotaExhausted: { observedAt: DEFAULT_TIME },
      });
      await handle.observeInference(presented!, { kind: 'cancelled', settled: false });
      expect(await handle.getObservation()).toMatchObject({
        accessRejected: { observedAt: DEFAULT_TIME },
        quotaExhausted: { observedAt: DEFAULT_TIME },
      });
      await handle.observeInference(presented!, undefined);
      expect(await handle.getObservation()).toEqual({
        quotaExhausted: { observedAt: DEFAULT_TIME },
      });
      await handle.observeQuota(presented!.version, 'temporarily_unavailable');
      expect(await handle.getObservation()).toMatchObject({
        quotaExhausted: { observedAt: DEFAULT_TIME },
      });
      await handle.observeQuota(presented!.version, 'available');
      expect(await handle.getObservation()).toBeUndefined();
      await handle.observeInference(
        presented!,
        { kind: 'auth_rejected', settled: true, status: 401 },
        Date.now() + 1000
      );
      await handle.observeInference(presented!, { kind: 'quota_exhausted', settled: true });
      const restarted = await fixture.createManager().getPairHandle(pair);
      expect(await restarted.getObservation()).toBeUndefined();
      await handle.credentials.modify(subscriptionProviderId, async () =>
        oauthCredential('observed-v2')
      );
      expect(await handle.getObservation()).toBeUndefined();
      await handle.observeInference(
        presented!,
        { kind: 'auth_rejected', settled: true, status: 401 },
        Date.now() + 1000
      );
      await handle.observeInference(presented!, { kind: 'quota_exhausted', settled: true });
      expect(await handle.getObservation()).toBeUndefined();
      const replacement = (await handle.resolveInferenceAuth())?.presented;
      await handle.observeInference(
        replacement!,
        { kind: 'auth_rejected', settled: true, status: 401 },
        Date.now() + 1000
      );
      await fixture.manager.logout(pair);
      expect(await handle.getObservation()).toBeUndefined();
    }
  );

  it.each(['openai-codex', 'xai'] as const)(
    'suppresses late, cancelled, dependency and entitlement failures for %s',
    async (subscriptionProviderId) => {
      const fixture = createFixture();
      const pair = { subscriptionProviderId, accountSlotId: 'bounded' };
      const handle = await createStoredPair(
        fixture,
        pair,
        'vault_00000000-0000-71df-b932-d8881f195c73'
      );
      const presented = (await handle.resolveInferenceAuth())?.presented;
      for (const failure of [
        { kind: 'auth_rejected', settled: true, status: 403 },
        { kind: 'auth_rejected', settled: false },
        { kind: 'unknown', settled: true, status: 403 },
        { kind: 'provider_unavailable', settled: false },
        { kind: 'refused', settled: true },
      ] as const) {
        await handle.observeInference(presented!, failure, Date.now() + 1000);
        expect(await handle.getObservation()).toBeUndefined();
      }
      await handle.observeInference(
        presented!,
        { kind: 'auth_rejected', settled: true, status: 401 },
        Date.now() - 1
      );
      expect(await handle.getObservation()).toBeUndefined();
      const controller = new AbortController();
      controller.abort();
      await handle.observeInference(
        presented!,
        { kind: 'auth_rejected', settled: true, status: 401 },
        Date.now() + 1000,
        controller.signal
      );
      expect(await handle.getObservation()).toBeUndefined();
      const read = vi.spyOn(handle.credentials, 'read').mockImplementation(async () => {
        throw new Error('store unavailable');
      });
      await handle.observeInference(
        presented!,
        { kind: 'auth_rejected', settled: true, status: 401 },
        Date.now() + 1000
      );
      read.mockRestore();
      expect(await handle.getObservation()).toBeUndefined();
      const other = await createStoredPair(
        fixture,
        { subscriptionProviderId, accountSlotId: 'other' },
        'vault_00000000-0000-758e-b93d-9fe38f0ea41e'
      );
      expect(await other.getObservation()).toBeUndefined();
      await fixture.manager.deleteAccount(pair);
      expect(await handle.getObservation()).toBeUndefined();
    }
  );
});

describe('inference rejection deadline', () => {
  it.each(['openai-codex', 'xai'] as const)(
    'discards a %s recheck completing after the explicit absolute deadline',
    async (subscriptionProviderId) => {
      const fixture = createFixture();
      const handle = await createStoredPair(
        fixture,
        { subscriptionProviderId, accountSlotId: 'deadline' },
        'vault_00000000-0000-76c6-8ece-b9022b70274b'
      );
      const presented = (await handle.resolveInferenceAuth())?.presented;
      vi.useFakeTimers();
      try {
        const original = handle.credentials.read.bind(handle.credentials);
        vi.spyOn(handle.credentials, 'read').mockImplementation(async (id) => {
          await new Promise((resolve) => setTimeout(resolve, 50));
          return original(id);
        });
        const check = handle.observeInference(
          presented!,
          { kind: 'auth_rejected', settled: true, status: 401 },
          Date.now() + 20
        );
        await vi.advanceTimersByTimeAsync(21);
        await check;
        expect(await handle.getObservation()).toBeUndefined();
        await vi.advanceTimersByTimeAsync(100);
        expect(await handle.getObservation()).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    }
  );
});

describe('subscription-backed synthetic inference observations', () => {
  it.each(['openai-codex', 'xai'] as const)(
    'records real %s quota failure and clears only on accepted access',
    async (subscriptionProviderId) => {
      const fixture = createFixture();
      const pair = { subscriptionProviderId, accountSlotId: 'inference' };
      const handle = await createStoredPair(
        fixture,
        pair,
        'vault_00000000-0000-70aa-931b-65de83f63bd8'
      );
      const models = handle.models as MutableModels;
      const stock = models.getProvider(subscriptionProviderId)!;
      const faux = fauxProvider({
        provider: subscriptionProviderId,
        api: subscriptionProviderId === 'openai-codex' ? 'openai-responses' : 'openai-completions',
        models: [{ id: 'gpt-test' }],
      });
      models.setProvider({ ...faux.provider, auth: stock.auth });
      const provider = {
        id: 'subscription',
        adapterId: subscriptionProviderId,
        subscriptionProviderId,
        accountSlotId: pair.accountSlotId,
        backend: 'pi-ai',
        apiKey: null,
        requiresApiKey: false,
        baseUrl: null,
        displayName: 'Subscription',
        models: ['gpt-test'],
        gatewayCapabilities: { chatCompletions: 'native', responses: 'bridged' },
      } as ResolvedLLMProviderConfig;
      const client = new PiAiGatewayClient();
      const presented = (await handle.resolveInferenceAuth())?.presented;
      await handle.observeInference(
        presented!,
        { kind: 'auth_rejected', settled: true, status: 401 },
        Date.now() + 1000
      );
      const before = authoritySnapshot(fixture);
      faux.setResponses([
        fauxAssistantMessage([], { stopReason: 'error', errorMessage: 'insufficient_quota' }),
      ]);
      await expect(
        client.createChatCompletion(
          provider,
          { model: 'gpt-test', messages: [{ role: 'user', content: 'hello' }] },
          undefined,
          {},
          models
        )
      ).rejects.toMatchObject({ failure: { kind: 'quota_exhausted' } });
      expect(await handle.getObservation()).toMatchObject({
        accessRejected: { observedAt: DEFAULT_TIME },
        quotaExhausted: { observedAt: DEFAULT_TIME },
      });
      const controller = new AbortController();
      faux.setResponses([fauxAssistantMessage([fauxText('accepted')])]);
      await expect(
        client.createChatCompletion(
          provider,
          { model: 'gpt-test', messages: [] },
          () => controller.abort(),
          { signal: controller.signal },
          models
        )
      ).rejects.toBeDefined();
      expect(await handle.getObservation()).toMatchObject({
        accessRejected: { observedAt: DEFAULT_TIME },
        quotaExhausted: { observedAt: DEFAULT_TIME },
      });
      faux.setResponses([fauxAssistantMessage([fauxText('accepted')])]);
      const stream = await client.createChatCompletionStream(
        provider,
        { model: 'gpt-test', messages: [], stream: true },
        undefined,
        {},
        models
      );
      await new Response(stream).text();
      expect(await handle.getObservation()).toEqual({
        quotaExhausted: { observedAt: DEFAULT_TIME },
      });
      expect(await fixture.manager.getStatus(pair)).toMatchObject({ status: 'logged_in' });
      expect(authoritySnapshot(fixture)).toEqual(before);
    }
  );
});

describe('captured inference rejection and routing', () => {
  it.each(['openai-codex', 'xai'] as const)(
    'checks the actual %s rejected inference snapshot with an explicit deadline',
    async (subscriptionProviderId) => {
      const fixture = createFixture();
      const pair = { subscriptionProviderId, accountSlotId: 'actual' };
      const handle = await createStoredPair(
        fixture,
        pair,
        'vault_00000000-0000-788b-b7fb-294f007fb845'
      );
      const models = handle.models as MutableModels;
      const stock = models.getProvider(subscriptionProviderId)!;
      const faux = fauxProvider({
        provider: subscriptionProviderId,
        api: 'openai-completions',
        models: [{ id: 'gpt-test' }],
      });
      models.setProvider({ ...faux.provider, auth: stock.auth });
      const observed = vi.spyOn(handle, 'observeInference');
      let bearer: string | undefined;
      faux.setResponses([
        (_context, options) => {
          bearer = options.apiKey;
          return Object.assign(
            fauxAssistantMessage([], { stopReason: 'error', errorMessage: 'invalid_token' }),
            { status: 401 }
          );
        },
      ]);
      const provider = {
        id: 'actual',
        adapterId: subscriptionProviderId,
        subscriptionProviderId,
        accountSlotId: pair.accountSlotId,
        backend: 'pi-ai',
        apiKey: null,
        requiresApiKey: false,
        baseUrl: null,
        displayName: 'Actual',
        models: ['gpt-test'],
        gatewayCapabilities: { chatCompletions: 'native', responses: 'bridged' },
      } as ResolvedLLMProviderConfig;
      await expect(
        new PiAiGatewayClient().createChatCompletion(
          provider,
          { model: 'gpt-test', messages: [] },
          undefined,
          {},
          models
        )
      ).rejects.toMatchObject({
        failure: { kind: 'auth_rejected', settled: true, status: 401 },
      });
      expect(observed).toHaveBeenCalledTimes(1);
      const [presented, failure] = observed.mock.calls[0]!;
      expect(presented.auth.apiKey).toBe(bearer);
      // Direct proof checks reuse the captured auth independently of route deadline forwarding.
      await handle.observeInference(presented, failure, Date.now() + 1000);
      expect(await handle.getObservation()).toMatchObject({
        accessRejected: { observedAt: DEFAULT_TIME },
      });
      const read = vi
        .spyOn(handle.credentials, 'read')
        .mockRejectedValue(new Error('local store failure'));
      await handle.observeInference(presented, failure, Date.now() + 1000);
      read.mockRestore();
      expect(await handle.getObservation()).toMatchObject({
        accessRejected: { observedAt: DEFAULT_TIME },
      });
      // Rotation of identical bytes is nevertheless a new material version.
      await handle.credentials.modify(subscriptionProviderId, async (current) => current!);
      expect(await handle.getObservation()).toBeUndefined();
      await handle.observeInference(presented, failure, Date.now() + 1000);
      expect(await handle.getObservation()).toBeUndefined();
    }
  );

  it('preserves authored order and primary eligibility with rejection and exhausted quota', async () => {
    const fixture = createFixture();
    const pair = accountPair('availability');
    const handle = await createStoredPair(
      fixture,
      pair,
      'vault_00000000-0000-75c8-89e4-e659a8f043ef'
    );
    writeAvailabilitySupply(fixture);
    const gatewayPath = join(fixture.dataRoot, 'config/gateway.jsonc');
    const config = JSON.parse(readFileSync(gatewayPath, 'utf8'));
    config.logicalModels[0].routes.push({
      id: 'authored-backup',
      providerProfileId: 'independent',
      providerModel: 'gpt-5.1',
    });
    writeFileSync(gatewayPath, JSON.stringify(config));
    const bytes = readFileSync(gatewayPath);
    const snapshot = loadRuntimeConfig(fixture.dataRoot);
    const resolve = () =>
      resolveLogicalModel(
        snapshot.gatewayConfig,
        snapshot.providerRegistry,
        'bound-tier',
        fixture.manager
      )!;
    const before = resolve().routes.map((route) => ({ id: route.id, available: route.available }));
    const presented = (await handle.resolveInferenceAuth())?.presented;
    await handle.observeInference(
      presented!,
      { kind: 'auth_rejected', settled: true, status: 401 },
      Date.now() + 1000
    );
    await handle.observeInference(presented!, { kind: 'quota_exhausted', settled: true });
    expect(resolve().routes.map((route) => ({ id: route.id, available: route.available }))).toEqual(
      before
    );
    const order: string[] = [];
    await dispatchLogicalModel({
      logicalModel: resolve(),
      signal: new AbortController().signal,
      providerSubscriptionAccountManager: fixture.manager,
      resolveGatewayProvider: (id, model) =>
        ({
          id,
          adapterId: 'openai-codex',
          subscriptionProviderId: id === 'bound' ? 'openai-codex' : undefined,
          accountSlotId: id === 'bound' ? pair.accountSlotId : undefined,
          models: [model],
          backend: 'pi-ai',
          apiKey: null,
          requiresApiKey: false,
          gatewayCapabilities: { chatCompletions: 'native', responses: 'native' },
        }) as ResolvedLLMProviderConfig,
      attempt: async ({ provider }) => {
        order.push(provider.id);
        if (provider.id === 'bound')
          throw Object.assign(new Error('quota'), {
            failure: { kind: 'quota_exhausted', settled: true },
          });
        return 'accepted';
      },
    });
    expect(order).toEqual(['bound', 'independent']);
    expect(readFileSync(gatewayPath)).toEqual(bytes);
  });
});

describe('pair proof dependency exclusions', () => {
  it('retains Codex OAuth, bearer and account equality and suppresses missing or invalid rechecks', async () => {
    const fixture = createFixture();
    const handle = await createStoredPair(
      fixture,
      accountPair('proof'),
      'vault_00000000-0000-79ad-822b-45a1c4d88ec0'
    );
    const presented = (await handle.resolveInferenceAuth())?.presented;
    const original = await handle.credentials.read('openai-codex');
    for (const current of [
      undefined,
      { ...original, type: 'api_key' },
      { ...original, access: 'other' },
      { ...original, accountId: 'other' },
    ]) {
      const read = vi.spyOn(handle.credentials, 'read').mockResolvedValue(current as never);
      await handle.observeInference(
        presented!,
        { kind: 'auth_rejected', settled: true, status: 401 },
        Date.now() + 1000
      );
      read.mockRestore();
      expect(await handle.getObservation()).toBeUndefined();
    }
  });
  it('suppresses changed or missing xAI bearer auth without inspecting provider credential fields', async () => {
    const fixture = createFixture();
    const handle = await createStoredPair(
      fixture,
      { subscriptionProviderId: 'xai', accountSlotId: 'proof' },
      'vault_00000000-0000-7a8c-bf98-bea97503c2dd'
    );
    const presented = (await handle.resolveInferenceAuth())?.presented;
    for (const auth of [undefined, { auth: { apiKey: 'different-bearer' } }]) {
      const getAuth = vi.spyOn(handle.models, 'getAuth').mockResolvedValue(auth);
      await handle.observeInference(
        presented!,
        { kind: 'auth_rejected', settled: true, status: 401 },
        Date.now() + 1000
      );
      getAuth.mockRestore();
      expect(await handle.getObservation()).toBeUndefined();
    }
  });
});

describe('public inference observation read model', () => {
  it.each(['openai-codex', 'xai'] as const)(
    'projects independent %s timestamps without quota reads',
    async (subscriptionProviderId) => {
      const fixture = createFixture();
      const pair = accountPair('public', subscriptionProviderId);
      const handle = await createStoredPair(
        fixture,
        pair,
        'vault_00000000-0000-7b65-922a-a84acfa604c4'
      );
      const presented = (await handle.resolveInferenceAuth())!.presented!;
      const app = createApp({
        coreDb: fixture.coreDb,
        dataRoot: fixture.dataRoot,
        providerSubscriptionAccountManager: fixture.manager,
      });
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockRejectedValue(new Error('Account reads must not fetch quota.'));
      const before = authoritySnapshot(fixture);
      const read = async () => {
        fixture.clock.use(DEFAULT_TIME);
        const list = await app.request(
          ...operationRequest('provider-subscription.account-list', {
            subscriptionProviderId: subscriptionProviderId,
          })
        );
        const detail = await app.request(
          ...operationRequest('provider-subscription.account-status', {
            subscriptionProviderId: subscriptionProviderId,
            accountSlotId: 'public',
          })
        );
        expect(list.status).toBe(200);
        expect(detail.status).toBe(200);
        const accounts = (await list.json()).accounts;
        const account = await detail.json();
        expect(accounts).toEqual([account]);
        expect(account.status).toBe('logged_in');
        return account;
      };
      expect(await read()).not.toHaveProperty('inferenceObservation');
      const accessAt = '2026-10-02T01:00:00.000Z';
      const quotaAt = '2026-10-02T02:00:00.000Z';
      fixture.clock.use(accessAt);
      await handle.observeInference(
        presented,
        { kind: 'auth_rejected', settled: true, status: 401 },
        Date.now() + 1000
      );
      fixture.clock.use(quotaAt);
      await handle.observeInference(presented, { kind: 'quota_exhausted', settled: true });
      expect((await read()).inferenceObservation).toEqual({
        accessRejected: { observedAt: accessAt },
        quotaExhausted: { observedAt: quotaAt },
      });
      await handle.observeInference(presented);
      expect((await read()).inferenceObservation).toEqual({
        quotaExhausted: { observedAt: quotaAt },
      });
      await handle.observeQuota(presented.version, 'available');
      expect(await read()).not.toHaveProperty('inferenceObservation');
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(authoritySnapshot(fixture)).toEqual(before);
    }
  );

  it.each(['openai-codex', 'xai'] as const)(
    'clears %s observations only on accepted same-version uncancelled quota',
    async (subscriptionProviderId) => {
      const fixture = createFixture();
      const pair = accountPair('quota_clear', subscriptionProviderId);
      const handle = await createStoredPair(
        fixture,
        pair,
        'vault_00000000-0000-7817-beca-2e6ab68aadec'
      );
      const presented = (await handle.resolveInferenceAuth())!.presented!;
      await handle.observeInference(
        presented,
        { kind: 'auth_rejected', settled: true, status: 401 },
        Date.now() + 1000
      );
      await handle.observeInference(presented, { kind: 'quota_exhausted', settled: true });
      const both = await handle.getObservation();
      await handle.observeQuota('predecessor:1', 'available');
      expect(await handle.getObservation()).toEqual(both);
      const controller = new AbortController();
      controller.abort();
      await handle.observeQuota(presented.version, 'available', true, controller.signal);
      expect(await handle.getObservation()).toEqual(both);
      await handle.observeQuota(presented.version, 'temporarily_unavailable');
      expect(await handle.getObservation()).toEqual(both);
      await handle.observeQuota(presented.version, 'temporarily_unavailable', true);
      expect(await handle.getObservation()).toEqual({
        quotaExhausted: { observedAt: DEFAULT_TIME },
      });
      await handle.observeQuota(presented.version, 'available');
      expect(await handle.getObservation()).toBeUndefined();
    }
  );
});

describe('live quota and inference observations', () => {
  it.each(['openai-codex', 'xai'] as const)(
    'keeps live %s quota independent and clears through the real owner',
    async (subscriptionProviderId) => {
      const fixture = createFixture();
      const pair = accountPair('live_quota', subscriptionProviderId);
      const handle = await createStoredPair(
        fixture,
        pair,
        'vault_00000000-0000-7698-afb3-d211797cfe6f'
      );
      const presented = (await handle.resolveInferenceAuth())!.presented!;
      await handle.observeInference(
        presented,
        { kind: 'auth_rejected', settled: true, status: 401 },
        Date.now() + 1000
      );
      await handle.observeInference(presented, { kind: 'quota_exhausted', settled: true });
      const both = await handle.getObservation();
      const before = authoritySnapshot(fixture);
      const app = createApp({
        coreDb: fixture.coreDb,
        dataRoot: fixture.dataRoot,
        providerSubscriptionAccountManager: fixture.manager,
      });
      const upstream = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(new Response('', { status: 503 }));
      const failed = await app.request(
        ...operationRequest('provider-subscription.account-quota', {
          subscriptionProviderId: subscriptionProviderId,
          accountSlotId: 'live_quota',
        })
      );
      expect(failed.status).toBe(200);
      expect(await failed.json()).toEqual({
        ...pair,
        availability: 'temporarily_unavailable',
        observedAt: expect.any(String),
      });
      expect(await handle.getObservation()).toEqual(both);
      if (subscriptionProviderId === 'xai') {
        upstream
          .mockResolvedValueOnce(
            new Response(JSON.stringify({ userId: 'private-user', subscriptionTier: 'SuperGrok' }))
          )
          .mockResolvedValueOnce(new Response('', { status: 503 }));
        const partial = await app.request(
          ...operationRequest('provider-subscription.account-quota', {
            subscriptionProviderId: subscriptionProviderId,
            accountSlotId: 'live_quota',
          })
        );
        expect((await partial.json()).availability).toBe('temporarily_unavailable');
        expect(await handle.getObservation()).toEqual({
          quotaExhausted: { observedAt: DEFAULT_TIME },
        });
        upstream
          .mockResolvedValueOnce(
            new Response(JSON.stringify({ userId: 'private-user', subscriptionTier: 'SuperGrok' }))
          )
          .mockResolvedValueOnce(
            new Response(JSON.stringify({ config: { creditUsagePercent: 10 } }))
          );
      } else {
        upstream.mockResolvedValueOnce(
          new Response(JSON.stringify({ plan_type: 'pro', rate_limit: null }))
        );
      }
      const available = await app.request(
        ...operationRequest('provider-subscription.account-quota', {
          subscriptionProviderId: subscriptionProviderId,
          accountSlotId: 'live_quota',
        })
      );
      expect(available.status).toBe(200);
      expect((await available.json()).availability).toBe('available');
      expect(await handle.getObservation()).toBeUndefined();
      expect(await fixture.manager.getStatus(pair)).not.toHaveProperty('inferenceObservation');
      expect(authoritySnapshot(fixture)).toEqual(before);
    }
  );
});

/**
 * Builds a real inference app using the account fixture's existing pair owner.
 * @param subscriptionProviderId Provider whose stock auth and synthetic inference are exercised.
 * @param worker Whether to admit the existing trusted Worker relay and submitted execution attempt.
 * @returns App, real account owner, admitted Turn and controlled synthetic Provider.
 */
async function createObservedInferenceRouteFixture(
  subscriptionProviderId: 'openai-codex' | 'xai',
  worker: boolean
) {
  const fixture = createFixture();
  const pair = accountPair('route_rejection', subscriptionProviderId);
  const handle = await createStoredPair(
    fixture,
    pair,
    'vault_00000000-0000-799d-848e-914aef612c73'
  );
  if (subscriptionProviderId === 'openai-codex') {
    // This fixture tests inference authentication, not quota admission or weekly recovery.
    await fixture.manager.updateCodexSettings(pair, {
      codexUseCredits: true,
      codexAutoUseWeeklyReset: false,
    });
  }
  const providerModel =
    subscriptionProviderId === 'openai-codex' ? 'openai-codex/gpt-5.6-sol' : 'grok-4.3';
  const models = handle.models as MutableModels;
  const stock = models.getProvider(subscriptionProviderId)!;
  const faux = fauxProvider({
    provider: subscriptionProviderId,
    api:
      subscriptionProviderId === 'openai-codex' ? 'openai-codex-responses' : 'openai-completions',
    models: [{ id: providerModel.replace('openai-codex/', '') }],
  });
  models.setProvider({ ...faux.provider, auth: stock.auth });
  const gatewayConfig = {
    schemaVersion: 1,
    enabled: true,
    defaultLogicalModelId: 'observed-tier',
    logicalModels: [
      {
        id: 'observed-tier',
        displayName: 'Observed',
        contextManagement: [{ type: 'compaction', compactThreshold: 8000 }],
        routes: [{ id: 'authored-primary', providerProfileId: 'observed-provider', providerModel }],
      },
    ],
  };
  const server = worker
    ? undefined
    : await testServerWorkOptions(fixture.coreDb, { gatewayConfig });
  const store = await createDemoStore({ dataRoot: fixture.dataRoot, ...server });
  const turn = await store.createTurn(
    'ws_00000000-0000-7000-8000-000000000001',
    'th_00000000-0000-7000-8000-000000000001',
    'Inference observation regression',
    {
      kind: 'user',
      id: 'usr_00000000-0000-7000-8000-000000000001',
    }
  );
  ensureLocalUser(fixture.coreDb);
  recordWorkspaceOwnerMembership({
    coreDb: fixture.coreDb,
    workspaceId: workspaceIdForOwner(turn.owner),
    ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
  });
  let workerControlGateway: WorkerControlGateway | undefined;
  const token = 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
  if (worker) {
    const environmentPackage = await resolveAgentEnvironmentPackage({
      captureCoverage: store.getTurnCaptureCoverage(turn.id)!,
      agentSetup: createTestAgentSetup({
        logicalModelId: 'observed-tier',
        privateRoute: { providerProfileId: 'observed-provider', providerModel },
        requiredCapabilities: ['trusted-worker-inference-relay'],
      }),
      launchId: 'launch_00000000-0000-73a6-ad6e-94db2c0fc59a',
      backend: { kind: 'openshell' },
      createdAt: DEFAULT_TIME,
      requestId: 'req_observed_worker',
      triggerActor: {
        kind: 'automation',
        id: 'auto_00000000-0000-7632-841a-e500ef6a5297',
        responsibleUserId: 'usr_00000000-0000-7000-8000-000000000001',
      },
      turn,
      workspaceCwd: '/workspace/openkit',
      workspaceRoots: [],
    });
    const entry = createSchedulerAdmissionEntry(fixture.coreDb, {
      backendId: 'nanohost',
      queueEntryId: 'queue_observed',
      requestId: 'req_observed_worker',
      triggerActor: environmentPackage.scope.triggerActor,
      serverAdminTokenId: null,
      workspaceId: workspaceIdForOwner(turn.owner),
      threadId: turn.threadId,
      turnId: turn.id,
      inputRef: schedulerFixtureInput(
        workspaceIdForOwner(turn.owner),
        turn.id,
        'Inference observation regression'
      ),
      requestedAgentId: environmentPackage.agent.agentId,
    });
    recordTestExecutionAttempt(fixture.coreDb, {
      entry,
      attemptId: 'attempt_00000000-0000-78e7-a1a8-e35549517347',
      launchId: environmentPackage.scope.launchId,
      inputRef: environmentPackage.snapshotId,
      bindingRef: 'lease-binding:observed',
      sessionCompatibilityKey: 'observed-inference',
      operationId: 'submit:observed',
      now: () => new Date().toISOString(),
    });
    workerControlGateway = new WorkerControlGateway({
      resolveTokenBinding: () => ({ status: 'accepted' }),
    });
    workerControlGateway.registerSession(environmentPackage, {
      sandboxBindingRef: 'lease-binding:observed',
      workerControlToken: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      workerInferenceToken: token,
      workerCapabilityToken: 'CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC',
    });
  }
  const app = createApp({
    coreDb: fixture.coreDb,
    dataRoot: fixture.dataRoot,
    store,
    providerSubscriptionAccountManager: fixture.manager,
    ...(workerControlGateway ? { workerControlGateway } : {}),
    gatewayConfig,
    providerRegistry: new ProviderRegistry([
      {
        id: 'observed-provider',
        displayName: 'Observed',
        kind: 'oauth',
        vendor: subscriptionProviderId,
        models: [providerModel],
        extensions: { openkit: { subscriptionAccount: { accountSlotId: pair.accountSlotId } } },
      },
    ]),
    llmGatewayDispatcher: new LLMGatewayProviderDispatcher({ piAiClient: new PiAiGatewayClient() }),
  });
  return { fixture, pair, handle, faux, app, turn, token, providerModel, server };
}

describe('inference route same-credential rejection', () => {
  const routes = [
    { worker: false, endpoint: 'chat/completions', stream: false },
    { worker: false, endpoint: 'chat/completions', stream: true },
    { worker: false, endpoint: 'responses', stream: false },
    { worker: false, endpoint: 'responses', stream: true },
    { worker: true, endpoint: 'chat/completions', stream: true },
    { worker: true, endpoint: 'responses', stream: false },
  ];
  for (const route of routes)
    for (const subscriptionProviderId of ['openai-codex', 'xai'] as const) {
      it.each(['proven', 'predecessor', 'deadline'] as const)(
        `${subscriptionProviderId} ${route.worker ? 'Worker' : 'public'} ${route.endpoint} stream=${route.stream} %s preserves outcome and lineage`,
        async (scenario) => {
          const f = await createObservedInferenceRouteFixture(subscriptionProviderId, route.worker);
          const epoch = Date.now();
          const clock = vi.spyOn(Date, 'now').mockReturnValue(epoch);
          const observed = vi.spyOn(f.handle, 'observeInference');
          const fetchSpy = vi
            .spyOn(globalThis, 'fetch')
            .mockRejectedValue(new Error('Inference observation must not fetch quota.'));
          let bearer: string | undefined;
          const reject = async (_context: unknown, options: StreamOptions | undefined) => {
            // This controlled native source emits only a framing event before its classified rejection.
            // Invoke the installed pre-conversion hook so the Worker can prove its complete empty output.
            const model = f.handle.models.getModel(
              subscriptionProviderId,
              f.providerModel.replace('openai-codex/', '')
            )!;
            if (!route.worker && subscriptionProviderId === 'openai-codex') {
              // The faux source has no serializer. Preserve the final admission before contact.
              await options?.onPayload?.({ model: model.id, input: 'Hello' }, model);
            }
            if (route.worker) {
              await options?.onProviderStreamEvent?.(
                subscriptionProviderId === 'openai-codex'
                  ? {
                      type: 'response.created',
                      response: { id: 'resp_observed_rejection', output: [] },
                    }
                  : { id: 'chatcmpl_observed_rejection', choices: [] },
                model
              );
            }
            bearer = options?.apiKey;
            if (scenario === 'predecessor')
              await f.handle.credentials.modify(
                subscriptionProviderId,
                async (current) => current!
              );
            if (scenario === 'deadline') clock.mockReturnValue(epoch + 120001);
            return Object.assign(
              fauxAssistantMessage([], {
                stopReason: 'error',
                errorMessage: 'invalid_token private-inference-marker',
              }),
              { status: 401 }
            );
          };
          const request = async () => {
            clock.mockReturnValue(epoch);
            f.faux.setResponses([reject]);
            const response = await f.app.request(
              `${route.worker ? '/api/worker-inference' : ''}/v1/${route.endpoint}`,
              {
                method: 'POST',
                headers: {
                  'content-type': 'application/json',
                  ...(route.worker ? { authorization: `Bearer ${f.token}` } : {}),
                },
                body: JSON.stringify({
                  model: 'observed-tier',
                  stream: route.stream,
                  // Keep synthetic input measurements identical across the control and observed calls.
                  prompt_cache_retention: 'none',
                  ...(route.endpoint === 'responses'
                    ? { input: 'Hello' }
                    : { messages: [{ role: 'user', content: 'Hello' }] }),
                  ...(!route.worker && subscriptionProviderId !== 'openai-codex'
                    ? {
                        metadata: {
                          openkit: {
                            requestId: randomUUID(),
                            workspaceId: workspaceIdForOwner(f.turn.owner),
                            threadId: f.turn.threadId,
                            turnId: f.turn.id,
                          },
                        },
                      }
                    : {}),
                }),
              }
            );
            return {
              status: response.status,
              contentType: response.headers.get('content-type'),
              body: await response.text(),
            };
          };
          // The control changes only observation consumption, retaining real dispatch and route owners.
          observed.mockResolvedValueOnce(undefined);
          const control = await request();
          expect(await f.handle.getObservation()).toBeUndefined();
          const outcome = await request();
          expect(outcome).toEqual(control);
          expect(outcome.body).toMatch(
            /gateway_logical_model_unavailable|gateway_provider_authentication_failed/
          );
          expect(outcome.body).not.toContain('private-inference-marker');
          expect(observed).toHaveBeenCalledTimes(2);
          const [presented, failure, deadline] = observed.mock.calls[1]!;
          expect(presented.auth.apiKey).toBe(bearer);
          expect(failure).toMatchObject({
            kind: 'auth_rejected',
            settled: true,
            status: 401,
          });
          expect(deadline).toBe(epoch + 120000);
          if (scenario === 'predecessor')
            expect(await f.handle.getCredentialVersion()).not.toBe(presented.version);
          if (scenario === 'deadline') expect(Date.now()).toBeGreaterThan(deadline!);
          const list = await f.app.request(
            ...operationRequest('provider-subscription.account-list', {
              subscriptionProviderId: subscriptionProviderId,
            })
          );
          const detail = await f.app.request(
            ...operationRequest('provider-subscription.account-status', {
              subscriptionProviderId: subscriptionProviderId,
              accountSlotId: f.pair.accountSlotId,
            })
          );
          expect(list.status).toBe(200);
          expect(detail.status).toBe(200);
          const account = await detail.json();
          expect((await list.json()).accounts).toEqual([account]);
          expect(account.status).toBe('logged_in');
          if (scenario === 'proven')
            expect(account.inferenceObservation).toEqual({
              accessRejected: { observedAt: DEFAULT_TIME },
            });
          else expect(account).not.toHaveProperty('inferenceObservation');
          expect(fetchSpy).not.toHaveBeenCalled();
          const db = openWorkspaceDb(f.fixture.dataRoot, workspaceIdForOwner(f.turn.owner));
          try {
            const calls = listWorkspaceCapabilityCalls(db, workspaceIdForOwner(f.turn.owner));
            // Codex native admission excludes public metadata; Worker scope supplies its durable attribution.
            if (!route.worker && subscriptionProviderId === 'openai-codex') {
              expect(calls).toHaveLength(0);
              const serverCalls = listServerCapabilityCalls(
                f.fixture.coreDb,
                f.server?.serverWorkReader
              );
              expect(serverCalls).toHaveLength(2);
              expect(serverCalls.map(({ status }) => status)).toEqual(['failed', 'failed']);
              return;
            }
            expect(calls).toHaveLength(2);
            const facts = calls.map((call) => ({
              status: call.status,
              errorCode: call.errorCode,
              providerRef: call.providerRef,
              entries: call.extensions?.['openkit.gateway/routeLineage']?.entries.map(
                ({ usageRecordIds, ...entry }) => ({
                  ...entry,
                  usageRecords: usageRecordIds?.length ?? 0,
                })
              ),
            }));
            expect(facts[1]).toEqual(facts[0]);
            expect(facts[1]).toMatchObject({
              status: 'failed',
              providerRef: null,
              entries: [
                {
                  kind: 'attempt',
                  routeMemberId: 'authored-primary',
                  providerProfileId: 'observed-provider',
                  providerModel: f.providerModel,
                  selectionReason: 'primary',
                  attemptOrder: 0,
                  retryIndex: 0,
                  terminalResult: 'failed',
                  failureKind: 'auth_rejected',
                },
              ],
            });
            expect(facts[1]!.entries).toHaveLength(1);
            expect(JSON.stringify(facts)).not.toMatch(
              /route_rejection|accessRejected|private-inference-marker/
            );
          } finally {
            db.sqlite.close();
          }
        }
      );
    }
});

describe('subscription refresh inference ownership', () => {
  it.each([
    {
      errorClass: 'invalid_grant',
      needsRelogin: true,
      upstream: 'xAI OAuth token refresh failed (HTTP 400): invalid_grant',
    },
    {
      errorClass: 'reused',
      needsRelogin: true,
      upstream:
        'OpenAI Codex token refresh failed (400): {"error":"invalid_grant","error_description":"refresh token reused upstream-canary-never-logged"}',
    },
    {
      errorClass: 'expired',
      needsRelogin: true,
      upstream: 'xAI OAuth token refresh failed (HTTP 400): expired_token',
    },
    {
      errorClass: 'network',
      needsRelogin: false,
      upstream: 'OpenAI Codex token refresh error: fetch failed',
    },
    {
      errorClass: 'network',
      needsRelogin: false,
      upstream:
        'xAI OAuth token refresh failed (HTTP 503): {"error":"temporarily_unavailable","error_description":"Upstream request deadline expired"}',
    },
    {
      errorClass: 'network',
      needsRelogin: false,
      upstream:
        'xAI OAuth token refresh failed (HTTP 503): {"error":"temporarily_unavailable","error_description":"Upstream service access token expired. Retry later."}',
    },
    {
      errorClass: 'network',
      needsRelogin: false,
      upstream:
        'xAI OAuth token refresh failed (HTTP 400): temporarily_unavailable: Upstream service access token expired. Retry later.',
    },
    {
      errorClass: 'unknown',
      needsRelogin: false,
      upstream: 'refresh dependency failed',
    },
  ] as const)(
    'records a redacted $errorClass refresh failure and current relogin health',
    async ({ errorClass, needsRelogin, upstream }) => {
      const fixture = createFixture();
      const pair = accountPair('refresh_evidence');
      const referenceId = 'vault_00000000-0000-7aa8-a8aa-596000000596';
      const handle = await createStoredPair(fixture, pair, referenceId);
      const warnings: unknown[][] = [];
      vi.spyOn(console, 'warn').mockImplementation(captureConsole(warnings));
      const updaterFailure = new Error('OAuth refresh failed for provider', {
        cause: new Error(upstream),
      });

      await expect(
        handle.credentials.modify(pair.subscriptionProviderId, async () => {
          throw updaterFailure;
        })
      ).rejects.toBe(updaterFailure);

      const rotationRows = fixture.coreDb.sqlite
        .prepare(
          "SELECT outcome, error_code, summary, resource FROM audit_events WHERE action = 'provider_subscription.credential.rotate' ORDER BY rowid"
        )
        .all() as Array<{
        readonly outcome: string;
        readonly error_code: string | null;
        readonly summary: string;
        readonly resource: string;
      }>;
      expect(rotationRows).toEqual([
        {
          outcome: 'failed',
          error_code: errorClass,
          summary: 'Provider subscription credential rotating failed.',
          resource: `provider-subscription:${pair.subscriptionProviderId}:${pair.accountSlotId}`,
        },
      ]);
      expect(warnings).toHaveLength(1);
      expect(JSON.parse(String(warnings[0]?.[0]))).toEqual({
        code: 'provider_subscription_refresh_failed',
        message: 'Provider subscription credential refresh failed.',
        subscriptionProviderId: pair.subscriptionProviderId,
        accountSlotId: pair.accountSlotId,
        errorClass,
      });
      const evidence = JSON.stringify({ rotationRows, warnings });
      expect(evidence).not.toContain('upstream-canary-never-logged');
      expect(evidence).not.toContain(referenceId);

      const app = createApp({
        coreDb: fixture.coreDb,
        dataRoot: fixture.dataRoot,
        providerSubscriptionAccountManager: fixture.manager,
      });
      const detail = await app.request(
        ...operationRequest('provider-subscription.account-status', {
          subscriptionProviderId: pair.subscriptionProviderId,
          accountSlotId: pair.accountSlotId,
        })
      );
      expect(detail.status).toBe(200);
      const account = await detail.json();
      expect(account.status).toBe('logged_in');
      if (needsRelogin) {
        expect(account.inferenceObservation).toEqual({
          reloginRequired: { observedAt: DEFAULT_TIME },
        });
      } else {
        expect(account).not.toHaveProperty('inferenceObservation');
      }
    }
  );

  it.each([
    {
      subscriptionProviderId: 'xai',
      tokenUrl: 'https://auth.x.ai/oauth2/token',
      body: {
        error: 'temporarily_unavailable',
        error_description:
          'Downstream response: {"error":"invalid_grant"} upstream-canary-never-logged',
      },
    },
    {
      subscriptionProviderId: 'openai-codex',
      tokenUrl: 'https://auth.openai.com/oauth/token',
      body: {
        upstream: { error: 'invalid_grant' },
        error: 'temporarily_unavailable',
        error_description: 'upstream-canary-never-logged',
      },
    },
  ] as const)(
    'keeps the $subscriptionProviderId adapter primary refresh code ahead of downstream errors',
    async ({ subscriptionProviderId, tokenUrl, body }) => {
      const fixture = createFixture();
      const pair = accountPair('refresh_primary', subscriptionProviderId);
      const referenceId = 'vault_00000000-0000-7aa8-a8aa-596000000596';
      const handle = await createStoredPair(fixture, pair, referenceId);
      const version = await handle.getCredentialVersion();
      const warnings: unknown[][] = [];
      vi.spyOn(console, 'warn').mockImplementation(captureConsole(warnings));
      const http = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const request = new Request(input, init);
        expect(request.url).toBe(tokenUrl);
        expect(request.method).toBe('POST');
        expect(new URLSearchParams(await request.text()).get('grant_type')).toBe('refresh_token');
        return Response.json(body, { status: 400 });
      });
      const oauth = requireProviderOAuth(handle, pair);
      let adapterFailure: unknown;
      const failure = await handle.credentials
        .modify(subscriptionProviderId, async (current) => {
          try {
            return await oauth.refresh(current as OAuthCredential, new AbortController().signal);
          } catch (error) {
            adapterFailure = error;
            throw error;
          }
        })
        .catch((error: unknown) => error);
      expect(adapterFailure).toBeInstanceOf(Error);
      expect(failure).toBe(adapterFailure);
      expect(http).toHaveBeenCalledTimes(1);
      expect(await handle.getCredentialVersion()).toBe(version);
      const rotationRows = fixture.coreDb.sqlite
        .prepare(
          "SELECT outcome, error_code FROM audit_events WHERE action = 'provider_subscription.credential.rotate' ORDER BY rowid"
        )
        .all();
      expect(rotationRows).toEqual([{ outcome: 'failed', error_code: 'network' }]);
      expect(warnings).toHaveLength(1);
      expect(JSON.parse(String(warnings[0]?.[0]))).toEqual({
        code: 'provider_subscription_refresh_failed',
        message: 'Provider subscription credential refresh failed.',
        subscriptionProviderId,
        accountSlotId: pair.accountSlotId,
        errorClass: 'network',
      });
      const evidence = JSON.stringify({ rotationRows, warnings });
      expect(evidence).not.toContain('upstream-canary-never-logged');
      expect(evidence).not.toContain(referenceId);
      const app = createApp({
        coreDb: fixture.coreDb,
        dataRoot: fixture.dataRoot,
        providerSubscriptionAccountManager: fixture.manager,
      });
      const detail = await app.request(
        ...operationRequest('provider-subscription.account-status', pair)
      );
      expect(detail.status).toBe(200);
      const account = await detail.json();
      expect(account.status).toBe('logged_in');
      expect(account).not.toHaveProperty('inferenceObservation');
    }
  );

  // The raw bodies preserve field case, order and whitespace before either stock adapter reads them.
  it.each(
    (['openai-codex', 'xai'] as const).flatMap((subscriptionProviderId) =>
      [
        {
          row: '01',
          status: 503,
          body: '{"error":"temporarily_unavailable","error_description":"Upstream request deadline expired."}',
          errorClass: 'network',
        },
        {
          row: '02',
          status: 503,
          body: '{"error":"temporarily_unavailable","error_description":"Upstream service access token expired. Retry later."}',
          errorClass: 'network',
        },
        { row: '03', body: '{"error":"invalid_grant"}', errorClass: 'invalid_grant' },
        {
          row: '04',
          body: '{"error":"temporarily_unavailable","error_description":"Upstream service access token expired. Retry later."}',
          errorClass: 'network',
        },
        {
          row: '05',
          body: '{"error":"temporarily_unavailable","error_description":"Dependency returned {\\"error\\":\\"invalid_grant\\"}."}',
          errorClass: 'network',
        },
        {
          row: '06',
          body: '{"upstream":{"error":"invalid_grant"},"error":"temporarily_unavailable"}',
          errorClass: 'network',
        },
        { row: '07', body: ' \r\n\t{"error":"invalid_grant"}\r\n', errorClass: 'invalid_grant' },
        {
          row: '08',
          body: '{"error":"temporarily_unavailable","ERROR":"invalid_grant"}',
          errorClass: 'network',
        },
        {
          row: '09',
          body: '{"ERROR":"invalid_grant","error":"temporarily_unavailable"}',
          errorClass: 'network',
        },
        { row: '10', body: '{"ERROR":"invalid_grant"}', errorClass: 'unknown' },
        {
          row: '11',
          body: '{"error_description":"invalid_grant: downstream service returned this code"}',
          errorClass: 'unknown',
        },
        {
          row: '12',
          body: '{"error":"invalid_grant","error_description":"downstream service returned this code"}',
          errorClass: 'invalid_grant',
        },
        { row: '13', body: '{"upstream":{"error":"invalid_grant"}}', errorClass: 'unknown' },
        { row: '14', body: '{"error":{"error":"invalid_grant"}}', errorClass: 'unknown' },
        { row: '15', body: '[{"error":"invalid_grant"}]', errorClass: 'unknown' },
        {
          row: '16',
          body: 'invalid_grant: downstream service returned this code',
          errorClass: 'unknown',
        },
        { row: '17', body: '{"error":"invalid_grant"', errorClass: 'unknown' },
        {
          row: '18',
          body: '{"error":"other_failure","error_description":"refresh token reused"}',
          errorClass: 'unknown',
        },
        { row: '19', body: '{"error":"expired_token"}', errorClass: 'expired' },
        {
          row: '20',
          body: '{"error":"invalid_grant","error_description":"refresh token reused"}',
          errorClass: 'reused',
        },
        {
          row: '21',
          body: '{"error":"invalid_grant","error_description":"refresh token expired"}',
          errorClass: 'expired',
        },
        { row: '22', status: 503, body: '{"error":"invalid_grant"}', errorClass: 'network' },
        { row: '23', status: 503, body: 'Service unavailable', errorClass: 'network' },
        { row: '24', errorClass: 'network' },
      ].map((scenario) => ({ status: 400, body: undefined, ...scenario, subscriptionProviderId }))
    )
  )(
    'refresh primary origin $subscriptionProviderId row $row',
    async ({ subscriptionProviderId, row, status, body, errorClass }) => {
      const fixture = createFixture();
      const pair = accountPair('refresh_origin', subscriptionProviderId);
      const referenceId = 'vault_00000000-0000-7aa8-a8aa-596000000596';
      const handle = await createStoredPair(fixture, pair, referenceId);
      const version = await handle.getCredentialVersion();
      expect(await fixture.manager.getStatus(pair)).not.toHaveProperty('inferenceObservation');
      const warnings: unknown[][] = [];
      vi.spyOn(console, 'warn').mockImplementation(captureConsole(warnings));
      const http = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const request = new Request(input, init);
        expect(request.url).toBe(
          subscriptionProviderId === 'xai'
            ? 'https://auth.x.ai/oauth2/token'
            : 'https://auth.openai.com/oauth/token'
        );
        expect(request.method).toBe('POST');
        const form = new URLSearchParams(await request.text());
        expect(form.get('grant_type')).toBe('refresh_token');
        expect(form.get('refresh_token')).toBe(`refresh-${referenceId}`);
        if (body === undefined) throw new TypeError('fetch failed');
        return new Response(body, { status, headers: { 'content-type': 'application/json' } });
      });
      const oauth = requireProviderOAuth(handle, pair);
      if (subscriptionProviderId === 'xai' && row === '11') {
        // Known limit: stock xAI loses code origin; see the waiver in legacy:docs/specs/20260721-provider_subscription_accounts.md.
        const current = await handle.credentials.read(subscriptionProviderId);
        await expect(
          oauth.refresh(current as OAuthCredential, new AbortController().signal)
        ).rejects.toThrow(
          'xAI OAuth token refresh failed (HTTP 400): invalid_grant: downstream service returned this code'
        );
        expect(http).toHaveBeenCalledTimes(1);
        expect(await handle.getCredentialVersion()).toBe(version);
        expect(warnings).toEqual([]);
        expect(
          fixture.coreDb.sqlite
            .prepare(
              "SELECT outcome FROM audit_events WHERE action = 'provider_subscription.credential.rotate'"
            )
            .all()
        ).toEqual([]);
        const account = await fixture.manager.getStatus(pair);
        expect(account.status).toBe('logged_in');
        expect(account).not.toHaveProperty('inferenceObservation');
        return;
      }
      let adapterFailure: unknown;
      const failure = await handle.credentials
        .modify(subscriptionProviderId, async (current) => {
          try {
            return await oauth.refresh(current as OAuthCredential, new AbortController().signal);
          } catch (error) {
            adapterFailure = error;
            throw error;
          }
        })
        .catch((error: unknown) => error);
      expect(adapterFailure).toBeInstanceOf(Error);
      expect(failure).toBe(adapterFailure);
      expect(http).toHaveBeenCalledTimes(1);
      expect(await handle.getCredentialVersion()).toBe(version);
      const rotationRows = fixture.coreDb.sqlite
        .prepare(
          "SELECT outcome, error_code, summary, resource FROM audit_events WHERE action = 'provider_subscription.credential.rotate' ORDER BY rowid"
        )
        .all();
      expect(rotationRows).toEqual([
        {
          outcome: 'failed',
          error_code: errorClass,
          summary: 'Provider subscription credential rotating failed.',
          resource: `provider-subscription:${subscriptionProviderId}:${pair.accountSlotId}`,
        },
      ]);
      expect(warnings).toHaveLength(1);
      expect(JSON.parse(String(warnings[0]?.[0]))).toEqual({
        code: 'provider_subscription_refresh_failed',
        message: 'Provider subscription credential refresh failed.',
        subscriptionProviderId,
        accountSlotId: pair.accountSlotId,
        errorClass,
      });
      const evidence = JSON.stringify({ rotationRows, warnings });
      expect(evidence).not.toContain(referenceId);
      expect(evidence).not.toContain(`access-${referenceId}`);
      expect(evidence).not.toContain(`refresh-${referenceId}`);
      expect(evidence).not.toContain('error_description');
      expect(evidence).not.toContain('downstream service');
      expect(evidence).not.toContain('Upstream');
      const app = createApp({
        coreDb: fixture.coreDb,
        dataRoot: fixture.dataRoot,
        providerSubscriptionAccountManager: fixture.manager,
      });
      const detail = await app.request(
        ...operationRequest('provider-subscription.account-status', pair)
      );
      expect(detail.status).toBe(200);
      const account = await detail.json();
      expect(account.status).toBe('logged_in');
      if (['invalid_grant', 'reused', 'expired'].includes(errorClass)) {
        expect(account.inferenceObservation).toEqual({
          reloginRequired: { observedAt: DEFAULT_TIME },
        });
      } else {
        expect(account).not.toHaveProperty('inferenceObservation');
      }
      if (row === '03') {
        await handle.credentials.modify(subscriptionProviderId, async () =>
          oauthCredential('fresh')
        );
        expect(await handle.getCredentialVersion()).not.toBe(version);
        const refreshed = await app.request(
          ...operationRequest('provider-subscription.account-status', pair)
        );
        expect(refreshed.status).toBe(200);
        const refreshedAccount = await refreshed.json();
        expect(refreshedAccount.status).toBe('logged_in');
        expect(refreshedAccount).not.toHaveProperty('inferenceObservation');
      }
    }
  );

  // Real credential storage and inference closeout need a local runner budget; provider deadlines stay unchanged.
  it.each(['openai-codex', 'xai'] as const)(
    'terminates one %s member attempt on its first stock refresh failure',
    async (subscriptionProviderId) => {
      const f = await createObservedInferenceRouteFixture(subscriptionProviderId, true);
      await f.handle.credentials.modify(subscriptionProviderId, async () => ({
        ...oauthCredential('expired'),
        expires: Date.now() - 1,
      }));
      const oauth = requireProviderOAuth(f.handle, f.pair);
      const refresh = vi
        .spyOn(oauth, 'refresh')
        .mockRejectedValueOnce(new Error('refresh dependency failed'))
        .mockResolvedValue(oauthCredential('fresh'));
      const inference = vi.fn(() => fauxAssistantMessage([fauxText('accepted')]));
      f.faux.setResponses([inference]);
      const attempt = vi.spyOn(PiAiGatewayClient.prototype, 'createChatCompletion');
      const response = await f.app.request('/api/worker-inference/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${f.token}` },
        body: JSON.stringify({
          model: 'observed-tier',
          messages: [{ role: 'user', content: 'Hello' }],
          prompt_cache_retention: 'none',
        }),
      });
      // Stock setup errors have no HTTP/delivery evidence; the existing unknown projection is 400.
      expect(response.status).toBe(400);
      expect(attempt).toHaveBeenCalledTimes(1);
      await expect(attempt.mock.results[0]!.value).rejects.toMatchObject({
        message: `OAuth refresh failed for ${subscriptionProviderId}: refresh dependency failed`,
        failure: { kind: 'unknown', settled: false },
      });
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(inference).not.toHaveBeenCalled();
      expect(await f.handle.getCredentialVersion()).toBe(
        'vault_00000000-0000-799d-848e-914aef612c73:2'
      );
      expect(await f.fixture.manager.getStatus(f.pair)).not.toHaveProperty('inferenceObservation');
      const db = openWorkspaceDb(f.fixture.dataRoot, workspaceIdForOwner(f.turn.owner));
      try {
        const calls = listWorkspaceCapabilityCalls(db, workspaceIdForOwner(f.turn.owner));
        expect(calls).toHaveLength(1);
        expect(calls[0]).toMatchObject({ status: 'failed', providerRef: null });
        expect(calls[0]!.extensions?.['openkit.gateway/routeLineage']?.entries).toEqual([
          expect.objectContaining({
            kind: 'attempt',
            attemptOrder: 0,
            retryIndex: 0,
            terminalResult: 'failed',
            failureKind: 'unknown',
            routeMemberId: 'authored-primary',
          }),
        ]);
      } finally {
        db.sqlite.close();
      }
    },
    60_000
  );

  for (const subscriptionProviderId of ['openai-codex', 'xai'] as const)
    it.each(['auth_rejected', 'quota_exhausted'] as const)(
      `projects post-refresh ${subscriptionProviderId} %s from the actual bearer`,
      async (kind) => {
        // Refresh attribution must finish within the unchanged deadline, independent of real Vault I/O speed.
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
        vi.setSystemTime(DEFAULT_TIME);
        const fixture = createFixture();
        const pair = accountPair('refresh', subscriptionProviderId);
        const handle = await createStoredPair(
          fixture,
          pair,
          'vault_00000000-0000-79d6-aa15-2f46423f0a70',
          {
            ...oauthCredential('expired'),
            expires: Date.now() - 1,
          }
        );
        const models = handle.models as MutableModels;
        const stock = models.getProvider(subscriptionProviderId)!;
        const fresh = oauthCredential('fresh');
        const refresh = vi.spyOn(stock.auth.oauth!, 'refresh').mockResolvedValue(fresh);
        const faux = fauxProvider({
          provider: subscriptionProviderId,
          api: 'openai-completions',
          models: [{ id: 'gpt-test' }],
        });
        models.setProvider({ ...faux.provider, auth: stock.auth });
        let bearer: string | undefined;
        faux.setResponses([
          (_context, options) => {
            bearer = options.apiKey;
            return Object.assign(
              fauxAssistantMessage([], {
                stopReason: 'error',
                errorMessage: kind === 'auth_rejected' ? 'invalid_token' : 'insufficient_quota',
              }),
              { status: kind === 'auth_rejected' ? 401 : 429 }
            );
          },
        ]);
        const provider = {
          id: 'subscription',
          adapterId: subscriptionProviderId,
          subscriptionProviderId,
          accountSlotId: pair.accountSlotId,
          backend: 'pi-ai',
          apiKey: null,
          requiresApiKey: false,
          baseUrl: null,
          displayName: 'Subscription',
          models: ['gpt-test'],
          gatewayCapabilities: { chatCompletions: 'native', responses: 'bridged' },
        } as ResolvedLLMProviderConfig;
        const observed = vi.spyOn(handle, 'observeInference');
        await expect(
          new PiAiGatewayClient().createChatCompletion(
            provider,
            { model: 'gpt-test', messages: [] },
            undefined,
            { deadline: Date.now() + 1000 },
            models
          )
        ).rejects.toMatchObject({
          failure: {
            kind,
            settled: true,
            status: kind === 'auth_rejected' ? 401 : 429,
          },
        });
        expect(refresh).toHaveBeenCalledTimes(1);
        expect(bearer).toBe(fresh.access);
        expect(await handle.getCredentialVersion()).toBe(
          'vault_00000000-0000-79d6-aa15-2f46423f0a70:2'
        );
        expect(observed).toHaveBeenCalledTimes(1);
        expect(observed.mock.calls[0]![0]).toMatchObject({
          version: 'vault_00000000-0000-79d6-aa15-2f46423f0a70:2',
          auth: { apiKey: fresh.access },
        });
        const app = createApp({
          coreDb: fixture.coreDb,
          dataRoot: fixture.dataRoot,
          providerSubscriptionAccountManager: fixture.manager,
        });
        const fetchSpy = vi
          .spyOn(globalThis, 'fetch')
          .mockRejectedValue(new Error('No quota request allowed.'));
        const detail = await app.request(
          ...operationRequest('provider-subscription.account-status', {
            subscriptionProviderId: subscriptionProviderId,
            accountSlotId: 'refresh',
          })
        );
        const list = await app.request(
          ...operationRequest('provider-subscription.account-list', {
            subscriptionProviderId: subscriptionProviderId,
          })
        );
        expect(detail.status).toBe(200);
        expect(list.status).toBe(200);
        const account = await detail.json();
        expect((await list.json()).accounts).toEqual([account]);
        expect(account).toMatchObject({
          status: 'logged_in',
          inferenceObservation: {
            [kind === 'auth_rejected' ? 'accessRejected' : 'quotaExhausted']: {
              observedAt: DEFAULT_TIME,
            },
          },
        });
        expect(fetchSpy).not.toHaveBeenCalled();
      }
    );
});

describe('subscription auth attribution isolation', () => {
  for (const subscriptionProviderId of ['openai-codex', 'xai'] as const) {
    it(`keeps resolved ${subscriptionProviderId} auth when optional attribution is unreadable`, async () => {
      const fixture = createFixture();
      const pair = accountPair('advisory', subscriptionProviderId);
      const handle = await createStoredPair(
        fixture,
        pair,
        'vault_00000000-0000-7abd-84b1-ca3ac953559e'
      );
      const models = handle.models as MutableModels;
      const stock = models.getProvider(subscriptionProviderId)!;
      const faux = fauxProvider({
        provider: subscriptionProviderId,
        api: 'openai-completions',
        models: [{ id: 'gpt-test' }],
      });
      models.setProvider({ ...faux.provider, auth: stock.auth });
      const original = models.getAuth.bind(models);
      const getAuth = vi.spyOn(models, 'getAuth').mockImplementation(async (...args) => {
        const resolved = await original(...args);
        fixture.replaceBackend({
          ...fixture.backend(),
          listReferences: () => {
            throw new Error('optional attribution unavailable');
          },
        });
        return resolved;
      });
      faux.setResponses([
        (_context, options) => {
          fixture.replaceBackend();
          expect(options.apiKey).toBe(
            oauthCredential('vault_00000000-0000-7abd-84b1-ca3ac953559e').access
          );
          return fauxAssistantMessage([fauxText('accepted')]);
        },
      ]);
      const provider = {
        id: 'subscription',
        adapterId: subscriptionProviderId,
        subscriptionProviderId,
        accountSlotId: pair.accountSlotId,
        backend: 'pi-ai',
        apiKey: null,
        requiresApiKey: false,
        baseUrl: null,
        displayName: 'Subscription',
        models: ['gpt-test'],
        gatewayCapabilities: { chatCompletions: 'native', responses: 'bridged' },
      } as ResolvedLLMProviderConfig;
      const response = await new PiAiGatewayClient().createChatCompletion(
        provider,
        { model: 'gpt-test', messages: [] },
        undefined,
        {},
        models
      );
      expect(response.choices[0]!.message.content).toBe('accepted');
      expect(getAuth).toHaveBeenCalledTimes(1);
      expect(await handle.getObservation()).toBeUndefined();
    });

    it.each(['auth_rejected', 'quota_exhausted'] as const)(
      `suppresses ${subscriptionProviderId} %s after identical material is replaced during auth derivation`,
      async (kind) => {
        const fixture = createFixture();
        const pair = accountPair('derivation', subscriptionProviderId);
        const handle = await createStoredPair(
          fixture,
          pair,
          'vault_00000000-0000-740a-b6b4-6b4c397f0315'
        );
        const models = handle.models as MutableModels;
        const stock = models.getProvider(subscriptionProviderId)!;
        const original = stock.auth.oauth!.toAuth.bind(stock.auth.oauth!);
        vi.spyOn(stock.auth.oauth!, 'toAuth').mockImplementation(async (credential) => {
          const auth = await original(credential);
          await handle.credentials.modify(subscriptionProviderId, async (current) => current!);
          return auth;
        });
        const getAuth = vi.spyOn(models, 'getAuth');
        const faux = fauxProvider({
          provider: subscriptionProviderId,
          api: 'openai-completions',
          models: [{ id: 'gpt-test' }],
        });
        models.setProvider({ ...faux.provider, auth: stock.auth });
        faux.setResponses([
          Object.assign(
            fauxAssistantMessage([], {
              stopReason: 'error',
              errorMessage: kind === 'auth_rejected' ? 'invalid_token' : 'insufficient_quota',
            }),
            { status: kind === 'auth_rejected' ? 401 : 429 }
          ),
        ]);
        const provider = {
          id: 'subscription',
          adapterId: subscriptionProviderId,
          subscriptionProviderId,
          accountSlotId: pair.accountSlotId,
          backend: 'pi-ai',
          apiKey: null,
          requiresApiKey: false,
          baseUrl: null,
          displayName: 'Subscription',
          models: ['gpt-test'],
          gatewayCapabilities: { chatCompletions: 'native', responses: 'bridged' },
        } as ResolvedLLMProviderConfig;
        await expect(
          new PiAiGatewayClient().createChatCompletion(
            provider,
            { model: 'gpt-test', messages: [] },
            undefined,
            { deadline: Date.now() + 1000 },
            models
          )
        ).rejects.toMatchObject({ failure: { kind } });
        expect(getAuth).toHaveBeenCalledTimes(1);
        expect(await handle.getCredentialVersion()).toBe(
          'vault_00000000-0000-740a-b6b4-6b4c397f0315:2'
        );
        expect(await fixture.manager.getStatus(pair)).not.toHaveProperty('inferenceObservation');
      }
    );
  }
});

describe('subscription account publication durability', () => {
  it('removes only its own unpublished empty directory after a failed account create', async () => {
    const fixture = createFixture();
    const pair = accountPair('failed_empty_create');
    const directory = accountDirectory(fixture.dataRoot, pair);
    durability.fail = (candidate, isDirectory) => !isDirectory && dirname(candidate) === directory;
    try {
      await expect(fixture.manager.createAccount(pair)).rejects.toMatchObject(PERSISTENCE_ERROR);
      expect(existsSync(accountPath(fixture.dataRoot, pair))).toBe(false);
      // Owner507 permits only this current attempt's proved empty pre-publication residue.
      expect(existsSync(directory)).toBe(false);
      durability.fail = undefined;
      expect(await fixture.createManager().createAccount(pair)).toMatchObject({
        ...pair,
        status: 'logged_out',
      });
    } finally {
      durability.fail = undefined;
    }
  });

  it('preserves a pre-existing empty account directory and refuses ordinary recovery', async () => {
    const fixture = createFixture();
    const pair = accountPair('preexisting_empty_create');
    const directory = accountDirectory(fixture.dataRoot, pair);
    mkdirSync(directory, { recursive: true });
    await expect(fixture.manager.createAccount(pair)).rejects.toMatchObject(PERSISTENCE_ERROR);
    expect(existsSync(directory)).toBe(true);
    expect(readdirSync(directory)).toEqual([]);
    await expect(fixture.createManager().getStatus(pair)).rejects.toMatchObject(PERSISTENCE_ERROR);
  });

  it.each(['nonempty', 'replaced'] as const)(
    'preserves %s account-directory residue after a failed unpublished create',
    async (residue) => {
      const fixture = createFixture();
      const pair = accountPair(`failed_${residue}_create`);
      const directory = accountDirectory(fixture.dataRoot, pair);
      const preserved = join(fixture.dataRoot, 'preserved-create-attempt');
      durability.fail = (candidate, isDirectory) => {
        if (isDirectory || dirname(candidate) !== directory) return false;
        if (residue === 'nonempty') {
          writeFileSync(join(directory, 'unknown-artifact'), 'Preserve this foreign artifact.');
        } else {
          renameSync(directory, preserved);
          mkdirSync(directory, { mode: 0o700 });
        }
        return true;
      };
      try {
        await expect(fixture.manager.createAccount(pair)).rejects.toMatchObject(PERSISTENCE_ERROR);
        durability.fail = undefined;
        expect(existsSync(directory)).toBe(true);
        if (residue === 'nonempty') {
          expect(
            readFileSync(join(directory, 'unknown-artifact'), 'utf8') ===
              'Preserve this foreign artifact.'
          ).toBe(true);
        } else {
          expect(readdirSync(directory)).toEqual([]);
          expect(existsSync(preserved)).toBe(true);
        }
        await expect(fixture.createManager().getStatus(pair)).rejects.toMatchObject(
          PERSISTENCE_ERROR
        );
      } finally {
        durability.fail = undefined;
      }
    }
  );

  it('preserves published account authority when fresh-create acknowledgement fails', async () => {
    const fixture = createFixture();
    const pair = accountPair('published_failed_create');
    const path = accountPath(fixture.dataRoot, pair);
    durability.events.length = 0;
    durability.fail = (candidate, isDirectory) =>
      isDirectory &&
      candidate === dirname(path) &&
      durability.events.some((event) => event.op === 'rename' && event.path === path);
    try {
      await expect(fixture.manager.createAccount(pair)).rejects.toMatchObject(PERSISTENCE_ERROR);
      durability.fail = undefined;
      expect(existsSync(path)).toBe(true);
      const published = readFileSync(path);
      expect(await fixture.createManager().getStatus(pair)).toMatchObject({
        ...pair,
        status: 'logged_out',
      });
      await expect(fixture.createManager().createAccount(pair)).rejects.toMatchObject(
        ACCOUNT_EXISTS_ERROR
      );
      expect(readFileSync(path).equals(published)).toBe(true);
    } finally {
      durability.fail = undefined;
    }
  });

  it('syncs account authority before rename and its exact parent after rename, then reopens the manager', async () => {
    const fixture = createFixture();
    const pair = accountPair('durable_slot');
    durability.events.length = 0;
    await fixture.manager.createAccount({ ...pair, displayName: 'Durable account' });
    const path = accountPath(fixture.dataRoot, pair);
    const renameAt = durability.events.findIndex(
      (event) => event.op === 'rename' && event.path === path
    );
    expect(renameAt).toBeGreaterThan(0);
    const staged = durability.events[renameAt].from;
    expect(
      durability.events
        .slice(0, renameAt)
        .some(
          (event) =>
            event.op === 'sync' && !event.directory && event.path === staged && event.mode === 0o600
        )
    ).toBe(true);
    expect(
      durability.events
        .slice(renameAt + 1)
        .some((event) => event.op === 'sync' && event.directory && event.path === dirname(path))
    ).toBe(true);
    expect(
      durability.events.some(
        (event) => event.op === 'sync' && event.directory && event.path === dirname(dirname(path))
      )
    ).toBe(true);
    expect(lstatSync(path).mode & 0o777).toBe(0o600);
    expect(await fixture.createManager().listAccounts(pair.subscriptionProviderId)).toEqual(
      expect.arrayContaining([expect.objectContaining({ ...pair, displayName: 'Durable account' })])
    );
  });

  it.each(['before', 'after'] as const)(
    'rejects success when synchronization fails %s the account rename',
    async (boundary) => {
      const fixture = createFixture();
      const pair = accountPair('durable_slot');
      await fixture.manager.createAccount({ ...pair, displayName: 'Prior name' });
      const path = accountPath(fixture.dataRoot, pair);
      durability.events.length = 0;
      durability.fail = (candidate, directory) =>
        boundary === 'before'
          ? !directory && dirname(candidate) === dirname(path)
          : directory &&
            candidate === dirname(path) &&
            durability.events.some((event) => event.op === 'rename' && event.path === path);
      try {
        await expect(
          fixture.manager.updateAccount(pair, { displayName: 'Replacement name' })
        ).rejects.toMatchObject(PERSISTENCE_ERROR);
        durability.fail = undefined;
        expect(await fixture.createManager().listAccounts(pair.subscriptionProviderId)).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              ...pair,
              displayName: boundary === 'before' ? 'Prior name' : 'Replacement name',
            }),
          ])
        );
      } finally {
        durability.fail = undefined;
      }
    }
  );
});

describe('uncommitted ancestor account recovery', () => {
  it('retries a failed managed-ancestor synchronization before account authority can be published', async () => {
    const fixture = createFixture();
    const pair = accountPair('ancestor_retry');
    const parent = join(fixture.dataRoot, 'server', 'files');
    const managedRoot = join(parent, 'provider-subscriptions');
    const path = accountPath(fixture.dataRoot, pair);
    durability.events.length = 0;
    durability.fail = (candidate, directory) => directory && candidate === parent;
    try {
      await expect(
        fixture.manager.createAccount({ ...pair, displayName: 'Retained account' })
      ).rejects.toMatchObject(PERSISTENCE_ERROR);
      expect(existsSync(managedRoot)).toBe(true);
      expect(existsSync(path)).toBe(false);
      durability.events.length = 0;
      await expect(
        fixture.createManager().createAccount({ ...pair, displayName: 'Retained account' })
      ).rejects.toMatchObject(PERSISTENCE_ERROR);
      expect(existsSync(path)).toBe(false);
      durability.events.length = 0;
      durability.fail = undefined;
      await fixture.createManager().createAccount({ ...pair, displayName: 'Retained account' });
      expect(await fixture.createManager().listAccounts(pair.subscriptionProviderId)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ ...pair, displayName: 'Retained account' }),
        ])
      );
      expect(lstatSync(path).mode & 0o777).toBe(0o600);
      expect(
        durability.events.some(
          (event) => event.op === 'sync' && event.directory && event.path === parent
        )
      ).toBe(true);
    } finally {
      durability.fail = undefined;
    }
  });
});

/** Builds the real account, Vault, Audit and HTTP operation crossing for Codex management. */
async function codexManagementFixture() {
  const fixture = createFixture();
  const pair = accountPair('codex_management');
  const userId = ensureLocalUser(fixture.coreDb);
  await createStoredPair(
    fixture,
    pair,
    'vault_00000000-0000-76b6-bb44-69ed58d73f3b',
    oauthCredential('management-canary')
  );
  const appFor = (manager = fixture.manager, coreDb = fixture.coreDb) =>
    createApp({ coreDb, dataRoot: fixture.dataRoot, providerSubscriptionAccountManager: manager });
  const app = appFor();
  return {
    ...fixture,
    pair,
    userId,
    appFor,
    invoke: (operation: string, input: Record<string, unknown> = {}, target = app) =>
      target.request(`/api/app/operations/provider-subscription.${operation}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...pair, ...input }),
      }),
  };
}

/** Serves synthetic usage, credit listing and consume responses; every other URL fails locally. */
function codexManagementTransport(
  consume: (body: { credit_id: string; redeem_request_id: string }) => Response | Promise<Response>
) {
  const available = [
    { id: 'never-credit', reset_type: 'weekly', status: 'available', expires_at: null },
    {
      id: 'later-credit',
      reset_type: 'weekly',
      status: 'available',
      expires_at: '2026-07-24T00:00:00.000Z',
    },
    {
      id: 'soon-credit',
      reset_type: 'weekly',
      status: 'available',
      expires_at: '2026-07-23T00:20:00.000Z',
    },
  ];
  const quota = {
    plan_type: 'pro',
    rate_limit: {
      allowed: false,
      limit_reached: true,
      primary_window: {
        used_percent: 100,
        limit_window_seconds: 604800,
        reset_at: Date.parse('2026-07-30T00:00:00.000Z') / 1000,
        reset_after_seconds: 604800,
      },
      secondary_window: null,
    },
    rate_limit_reset_credits: { available_count: available.length },
  };
  const bodies: Array<{ credit_id: string; redeem_request_id: string }> = [];
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === 'https://chatgpt.com/backend-api/wham/usage') {
      return Response.json(quota);
    }
    if (url === 'https://chatgpt.com/backend-api/wham/rate-limit-reset-credits') {
      return Response.json({ available_count: available.length, credits: available });
    }
    expect(url).toBe('https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume');
    expect(init?.method).toBe('POST');
    const body = JSON.parse(String(init?.body)) as (typeof bodies)[number];
    bodies.push(body);
    return consume(body);
  });
  return { available, bodies, fetchSpy, quota };
}

describe('subscription account status dependency projection', () => {
  it.each([
    { fault: 'locked', bound: false },
    { fault: 'locked', bound: true },
    { fault: 'unavailable', bound: false },
    { fault: 'unavailable', bound: true },
  ] as const)(
    'projects $fault Vault as unavailable for bound=$bound without changing authority',
    async ({ fault, bound }) => {
      const fixture = createFixture();
      const pair = accountPair(`status_${fault}_${bound}`);
      ensureLocalUser(fixture.coreDb);
      if (bound) {
        await createStoredPair(fixture, pair, testEntityId('vault', pair.accountSlotId));
      } else {
        await fixture.manager.createAccount(pair);
      }
      const before = authoritySnapshot(fixture);
      const app = createApp({
        coreDb: fixture.coreDb,
        dataRoot: fixture.dataRoot,
        providerSubscriptionAccountManager: fixture.createManager(),
      });
      const invoke = (operation: string) =>
        app.request(`/api/app/operations/provider-subscription.${operation}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(pair),
        });
      const expectedError = fault === 'locked' ? LOCKED_ERROR : VAULT_UNAVAILABLE_ERROR;
      const inventoryFailure =
        fault === 'unavailable'
          ? vi.spyOn(fixture.backend(), 'listReferences').mockImplementation(() => {
              throw new VaultBackendError('backend-unavailable', 'Private dependency failure.');
            })
          : undefined;
      if (fault === 'locked') fixture.vaultState.lock();
      try {
        // The account owner requires a successful read with a retryable status, not a Vault HTTP error.
        const status = await invoke('account-status');
        expect.soft(status.status).toBe(200);
        const projected = await status.json();
        expect.soft(projected).toMatchObject({
          ...pair,
          status: 'unavailable',
          message: expectedError.message,
        });
        expect.soft(projected).not.toHaveProperty('vaultReferenceId');
        expect.soft(JSON.stringify(projected)).not.toContain('Private dependency failure.');
        for (const operation of ['account-logout', 'account-delete']) {
          const mutation = await invoke(operation);
          expect(mutation.status).toBe(503);
          expect(await mutation.json()).toMatchObject(expectedError);
        }
      } finally {
        inventoryFailure?.mockRestore();
        if (fault === 'locked') fixture.vaultState.unlock({ masterKey: Buffer.alloc(32, 23) });
      }
      expect(authoritySnapshot(fixture)).toEqual(before);
      const recovered = await invoke('account-status');
      expect(recovered.status).toBe(200);
      expect(await recovered.json()).toMatchObject({
        ...pair,
        status: bound ? 'logged_in' : 'logged_out',
      });
    }
  );
});

describe('Codex settings and manual reset public behavior', () => {
  it('awaits native lifecycle and reset Audit while the canonical Main Core handle is query-only', async () => {
    const fixture = await codexManagementFixture();
    const writer = getControlStoreWorkerClient();
    const scope = nativeProductScope(fixture.dataRoot, { kind: 'server' });
    await writer.open({
      database: `core:${scope.path}`,
      path: scope.path,
      create: false,
      initialize: 'core',
      dataRoot: fixture.dataRoot,
      productOwner: scope.owner,
      contentMount: scope.contentMount,
    });
    fixture.coreDb.sqlite.pragma('query_only = ON');
    expect(fixture.coreDb.sqlite.pragma('query_only', { simple: true })).toBe(1);
    const redeemRequestId = randomUUID();
    const resource = `provider-subscription:${fixture.pair.subscriptionProviderId}:${fixture.pair.accountSlotId}`;
    const resetResource = `${resource}:reset-credit:soon-credit:`;
    const before = new Set(listServerAuditEvents(fixture.coreDb).map((event) => event.id));
    const lifecycleHeld = deferredGate();
    const releaseLifecycle = deferredGate();
    const intentHeld = deferredGate();
    const releaseIntent = deferredGate();
    const outcomeHeld = deferredGate();
    const releaseOutcome = deferredGate();
    const apply = writer.vault.bind(writer);
    const publication = vi.spyOn(writer, 'vault').mockImplementation(async (...args) => {
      const result = await apply(...args);
      if (args[0] === fixture.coreDb && args[1] === 'audit-insert') {
        const action = Reflect.get(args[2], 'action');
        if (action === 'provider_subscription.account.update') {
          lifecycleHeld.resolve();
          await releaseLifecycle.promise;
        } else if (
          action === 'provider_subscription.reset.manual' &&
          Reflect.get(args[2], 'requestId') === redeemRequestId
        ) {
          if (Reflect.get(args[2], 'outcome') === 'unknown') {
            intentHeld.resolve();
            await releaseIntent.promise;
          } else {
            outcomeHeld.resolve();
            await releaseOutcome.promise;
          }
        }
      }
      return result;
    });
    let update: Promise<Response> | undefined;
    let reset: Promise<Response> | undefined;
    let updateSettled = false;
    let resetSettled = false;
    const resetAudit = () =>
      listServerAuditEvents(fixture.coreDb)
        .filter((event) => event.requestId === redeemRequestId)
        .map((event) => ({
          actor: event.actor,
          authentication: event.authentication,
          requestId: event.requestId,
          action: event.action,
          resource: event.resource,
          outcome: event.outcome,
          errorCode: event.errorCode,
        }));
    const intent = {
      actor: { kind: 'user', id: fixture.userId },
      authentication: { credentialKind: 'local', credentialId: null },
      requestId: redeemRequestId,
      action: 'provider_subscription.reset.manual',
      resource: resetResource,
      outcome: 'unknown',
      errorCode: null,
    };
    const transport = codexManagementTransport((body) => {
      expect(body).toEqual({ credit_id: 'soon-credit', redeem_request_id: redeemRequestId });
      expect(resetAudit()).toEqual([intent]);
      return Response.json({
        code: 'reset',
        windows_reset: true,
        provider_private: 'native-audit-reset-canary',
      });
    });
    try {
      update = fixture.invoke('account-update', { displayName: 'Native Audit Account' });
      void update
        .finally(() => {
          updateSettled = true;
        })
        .catch(() => undefined);
      const lifecycleStage = await Promise.race([
        lifecycleHeld.promise.then(() => 'native-audit-held'),
        update.then(() => 'returned'),
      ]);
      // Establish actual file publication before classifying the reached Audit stage.
      expect(readAccountJson(fixture.dataRoot, fixture.pair).displayName).toBe(
        'Native Audit Account'
      );
      expect(lifecycleStage).toBe('native-audit-held');
      expect(updateSettled).toBe(false);
      expect(
        listServerAuditEvents(fixture.coreDb)
          .filter((event) => !before.has(event.id))
          .map((event) => ({
            actor: event.actor,
            authentication: event.authentication,
            requestId: event.requestId,
            action: event.action,
            resource: event.resource,
            outcome: event.outcome,
          }))
      ).toEqual([
        {
          actor: { kind: 'user', id: fixture.userId },
          authentication: { credentialKind: 'local', credentialId: null },
          requestId: null,
          action: 'provider_subscription.account.update',
          resource,
          outcome: 'succeeded',
        },
      ]);
      releaseLifecycle.resolve();
      expect((await update).status).toBe(200);

      reset = fixture.invoke('account-use-reset', { redeemRequestId });
      void reset
        .finally(() => {
          resetSettled = true;
        })
        .catch(() => undefined);
      expect(
        await Promise.race([
          intentHeld.promise.then(() => 'native-intent-held'),
          reset.then(() => 'returned'),
        ])
      ).toBe('native-intent-held');
      expect(resetSettled).toBe(false);
      expect(transport.bodies).toEqual([]);
      expect(resetAudit()).toEqual([intent]);
      releaseIntent.resolve();
      expect(
        await Promise.race([
          outcomeHeld.promise.then(() => 'native-outcome-held'),
          reset.then(() => 'returned'),
        ])
      ).toBe('native-outcome-held');
      expect(resetSettled).toBe(false);
      expect(transport.bodies).toEqual([
        { credit_id: 'soon-credit', redeem_request_id: redeemRequestId },
      ]);
      const retained = resetAudit();
      expect(retained).toHaveLength(2);
      expect(retained).toEqual(
        expect.arrayContaining([
          intent,
          { ...intent, outcome: 'succeeded', errorCode: 'codex_reset_reset_windows_reset' },
        ])
      );
      releaseOutcome.resolve();
      const response = await reset;
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toMatchObject({
        ...fixture.pair,
        redeemRequestId,
        creditId: 'soon-credit',
        outcome: 'reset',
        windowsReset: true,
      });
      expect(fixture.coreDb.sqlite.pragma('query_only', { simple: true })).toBe(1);
      const outward = JSON.stringify({ body, audit: listServerAuditEvents(fixture.coreDb) });
      for (const canary of ['management-canary', 'native-audit-reset-canary'])
        expect(outward.includes(canary)).toBe(false);
    } finally {
      releaseLifecycle.resolve();
      releaseIntent.resolve();
      releaseOutcome.resolve();
      await update?.catch(() => undefined);
      await reset?.catch(() => undefined);
      publication.mockRestore();
    }
  });

  it('projects defaults and persists partial settings separately from the display label', async () => {
    const fixture = await codexManagementFixture();
    const status = await fixture.invoke('account-status');
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({
      codexAutoUseWeeklyReset: true,
      codexAutoUseExpiringReset: true,
      codexUseCredits: false,
    });
    const updated = await fixture.invoke('codex-settings', {
      settings: { codexAutoUseWeeklyReset: false, codexUseCredits: true },
    });
    expect(updated.status).toBe(200);
    expect(await updated.json()).toMatchObject({
      codexAutoUseWeeklyReset: false,
      codexAutoUseExpiringReset: true,
      codexUseCredits: true,
    });
    const label = await fixture.invoke('account-update', { displayName: 'Renamed Codex' });
    expect(label.status).toBe(200);
    const restarted = fixture.appFor(fixture.createManager());
    const read = await fixture.invoke('account-status', {}, restarted);
    expect(await read.json()).toMatchObject({
      displayName: 'Renamed Codex',
      codexAutoUseWeeklyReset: false,
      codexAutoUseExpiringReset: true,
      codexUseCredits: true,
    });
  });

  it('retains the exact earliest credit and request in Server Audit before POST and redacts output', async () => {
    const fixture = await codexManagementFixture();
    const redeemRequestId = 'c5500c65-256c-4ad5-ab3a-abf457f2cb03';
    const transport = codexManagementTransport((body) => {
      expect(body).toEqual({ credit_id: 'soon-credit', redeem_request_id: redeemRequestId });
      const intent = fixture.coreDb.sqlite
        .prepare(
          'SELECT request_id, resource, outcome, actor_json FROM audit_events WHERE request_id = ?'
        )
        .all(redeemRequestId) as Array<{
        request_id: string;
        resource: string;
        outcome: string;
        actor_json: string;
      }>;
      expect(intent.length).toBeGreaterThan(0);
      expect(intent.some((row) => row.outcome === 'unknown')).toBe(true);
      expect(intent.some((row) => row.resource.includes('soon-credit'))).toBe(true);
      expect(intent.some((row) => row.resource.includes(fixture.pair.accountSlotId))).toBe(true);
      expect(intent.map((row) => JSON.parse(row.actor_json))).toContainEqual({
        kind: 'user',
        id: fixture.userId,
      });
      return Response.json({ code: 'reset', provider_private: 'raw-reset-canary' });
    });
    const response = await fixture.invoke('account-use-reset', { redeemRequestId });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({
      ...fixture.pair,
      redeemRequestId,
      creditId: 'soon-credit',
      outcome: 'reset',
    });
    expect(transport.bodies).toHaveLength(1);
    const audit = fixture.coreDb.sqlite
      .prepare('SELECT * FROM audit_events WHERE request_id = ?')
      .all(redeemRequestId);
    expect(audit).toEqual(
      expect.arrayContaining([expect.objectContaining({ outcome: 'succeeded' })])
    );
    const outward = JSON.stringify({ body, audit });
    for (const secret of ['management-canary', 'raw-reset-canary'])
      expect(outward).not.toContain(secret);
  });

  it('reuses the saved credit and UUID after an unknown transport result and a storage reopen', async () => {
    const fixture = await codexManagementFixture();
    const redeemRequestId = 'd98c622b-90e0-4f0e-b526-c03fdc8e5312';
    let calls = 0;
    const transport = codexManagementTransport(() => {
      if (++calls === 1) throw new TypeError('synthetic disconnect management-canary');
      return Response.json({ code: 'already_redeemed' });
    });
    const first = await fixture.invoke('account-use-reset', { redeemRequestId });
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({
      redeemRequestId,
      creditId: 'soon-credit',
      outcome: 'unknown',
    });
    transport.available.splice(0, transport.available.length, {
      id: 'different-credit',
      reset_type: 'weekly',
      status: 'available',
      expires_at: null,
    });
    const reopened = openCoreDb(fixture.dataRoot);
    try {
      const manager = new ProviderSubscriptionAccountManager({
        coreDb: reopened,
        onReferenceRevoked: (referenceId) =>
          closeRevokedCredentialBindings({ coreDb: reopened }, { referenceId }),
        now: fixture.clock.now,
        vaultBackend: fixture.backend,
      });
      const second = await fixture.invoke(
        'account-use-reset',
        { redeemRequestId },
        fixture.appFor(manager, reopened)
      );
      expect(second.status).toBe(200);
      expect(await second.json()).toMatchObject({
        redeemRequestId,
        creditId: 'soon-credit',
        outcome: 'already_redeemed',
      });
      expect(transport.bodies).toEqual([
        { credit_id: 'soon-credit', redeem_request_id: redeemRequestId },
        { credit_id: 'soon-credit', redeem_request_id: redeemRequestId },
      ]);
    } finally {
      await shutdownTestStoreWorker();
      reopened.sqlite.close();
    }
  });

  it('does not retry a saved unknown reset against a replacement account credential', async () => {
    const fixture = await codexManagementFixture();
    const redeemRequestId = '833278dc-6f5c-4b52-bfb8-6d5c4d2525a7';
    const transport = codexManagementTransport(() => {
      throw new TypeError('Synthetic disconnect.');
    });
    const first = await fixture.invoke('account-use-reset', { redeemRequestId });
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ outcome: 'unknown' });
    await fixture.manager.logout(fixture.pair);
    fixture.queueReferenceIds(allocateEntityId('vault'));
    const handle = await fixture.manager.getPairHandle(fixture.pair);
    await handle.credentials.modify('openai-codex', async () =>
      oauthCredential('replacement-account')
    );
    const second = await fixture.invoke('account-use-reset', { redeemRequestId });
    expect(second.status).not.toBe(404);
    expect(transport.bodies).toHaveLength(1);
    expect(await second.text()).not.toContain('"outcome":"reset"');
  });

  it('serializes concurrent delivery of the same reset identity without selecting another credit', async () => {
    const fixture = await codexManagementFixture();
    const redeemRequestId = '56bcd2c3-2468-4d3c-ab98-f0cf32015a38';
    let active = 0;
    let maximumActive = 0;
    const transport = codexManagementTransport(async () => {
      maximumActive = Math.max(maximumActive, ++active);
      await new Promise((resolve) => setTimeout(resolve, 0));
      active--;
      return Response.json({ code: 'reset' });
    });
    const responses = await Promise.all([
      fixture.invoke('account-use-reset', { redeemRequestId }),
      fixture.invoke('account-use-reset', { redeemRequestId }),
    ]);
    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    expect(maximumActive).toBe(1);
    expect(transport.bodies.length).toBeGreaterThan(0);
    for (const body of transport.bodies) {
      expect(body).toEqual({ credit_id: 'soon-credit', redeem_request_id: redeemRequestId });
    }
  });

  it('does not consume after logout makes the selected credential unavailable', async () => {
    const fixture = await codexManagementFixture();
    const transport = codexManagementTransport(() => Response.json({ code: 'reset' }));
    await fixture.manager.logout(fixture.pair);
    const response = await fixture.invoke('account-use-reset', {
      redeemRequestId: '33d17ef4-b661-4b25-9552-5fa685fe5571',
    });
    expect(response.status).not.toBe(404);
    expect(transport.bodies).toHaveLength(0);
    expect(await response.text()).not.toContain('"outcome":"reset"');
  });
});

/** Exercises real Gateway selection and account admission with inference beyond the seam stubbed. */
function dispatchCodexManagement(
  fixture: Awaited<ReturnType<typeof codexManagementFixture>>,
  attempt: (providerId: string) => Promise<string>,
  backup = true
) {
  return dispatchLogicalModel({
    logicalModel: {
      id: 'codex-management-tier',
      displayName: 'Codex management tier',
      modelFamilyId: null,
      capabilities: [],
      autoFailover: true,
      contextManagement: { type: 'compaction', compactThreshold: 8000 },
      routes: (backup ? ['codex', 'backup'] : ['codex']).map((id) => ({
        id,
        providerProfileId: id,
        providerModel: 'gpt-5.1',
        available: true,
        unavailableReason: null,
      })),
    },
    signal: new AbortController().signal,
    providerSubscriptionAccountManager: fixture.manager,
    resolveGatewayProvider: (id, model) =>
      ({
        id,
        adapterId: 'openai-codex',
        subscriptionProviderId: id === 'codex' ? 'openai-codex' : undefined,
        accountSlotId: id === 'codex' ? fixture.pair.accountSlotId : undefined,
        models: [model],
        backend: 'pi-ai',
        apiKey: null,
        requiresApiKey: false,
        gatewayCapabilities: { chatCompletions: 'native', responses: 'native' },
      }) as ResolvedLLMProviderConfig,
    attempt: ({ provider }) => attempt(provider.id),
  });
}

/** Agreed manager pass; public settings admission runs before this new seam is invoked. */
type CodexExpiryManager = ProviderSubscriptionAccountManager & {
  checkExpiringCodexResets(signal: AbortSignal): Promise<void>;
};

describe('Codex account policy at Gateway and periodic boundaries', () => {
  it('keeps inference admission free of reconcile Audit while status remains audited', async () => {
    const fixture = await codexManagementFixture();
    codexManagementTransport(() => Response.json({ code: 'reset' }));
    const reconcileCount = () =>
      listServerAuditEvents(fixture.coreDb).filter(
        (event) =>
          event.action === 'provider_subscription.reconcile' &&
          event.resource ===
            `provider-subscription:${fixture.pair.subscriptionProviderId}:${fixture.pair.accountSlotId}`
      ).length;
    const beforeInference = reconcileCount();
    for (let attempt = 0; attempt < 3; attempt++) {
      expect(await fixture.manager.codexInferenceAllowed(fixture.pair)).toBe(false);
    }
    expect.soft(reconcileCount()).toBe(beforeInference);

    const beforeStatus = reconcileCount();
    expect(await fixture.manager.getStatus(fixture.pair)).toMatchObject({ status: 'logged_in' });
    expect(reconcileCount()).toBe(beforeStatus + 1);

    // Read current settings on each admission; a full quota observation does not cache authority.
    for (const codexUseCredits of [true, false]) {
      const response = await fixture.invoke('codex-settings', { settings: { codexUseCredits } });
      expect(response.status).toBe(200);
      const beforeNextInference = reconcileCount();
      expect(await fixture.manager.codexInferenceAllowed(fixture.pair)).toBe(codexUseCredits);
      expect.soft(reconcileCount()).toBe(beforeNextInference);
    }
  });

  it('defaults credits off for a fresh full window, but stale unavailable quota is not exhaustion proof', async () => {
    const fixture = await codexManagementFixture();
    const transport = codexManagementTransport(() => Response.json({ code: 'reset' }));
    const settings = await fixture.invoke('codex-settings', {
      settings: { codexAutoUseWeeklyReset: false },
    });
    expect(settings.status).toBe(200);
    expect((await fixture.invoke('account-quota')).status).toBe(200);
    const attempt = vi.fn(async (id: string) => id);
    expect(await dispatchCodexManagement(fixture, attempt)).toBe('backup');
    expect(attempt).toHaveBeenCalledExactlyOnceWith('backup');
    fixture.clock.use('2026-07-23T00:01:01.000Z');
    transport.fetchSpy.mockRejectedValue(new Error('Synthetic quota unavailable.'));
    attempt.mockClear();
    expect(await dispatchCodexManagement(fixture, attempt)).toBe('codex');
    expect(attempt).toHaveBeenCalledExactlyOnceWith('codex');
    expect(transport.bodies).toHaveLength(0);
  });

  it('keeps a fresh full observation when an overlapping cold-cache admission read fails', async () => {
    const fixture = await codexManagementFixture();
    const transport = codexManagementTransport(() => Response.json({ code: 'reset' }));
    transport.quota.rate_limit_reset_credits.available_count = 0;
    const firstStarted = deferredGate();
    const secondStarted = deferredGate();
    const requests: Array<{
      resolve: (response: Response) => void;
      reject: (error: Error) => void;
    }> = [];
    transport.fetchSpy.mockImplementation((input) => {
      expect(String(input)).toBe('https://chatgpt.com/backend-api/wham/usage');
      return new Promise<Response>((resolve, reject) => {
        requests.push({ resolve, reject });
        if (requests.length === 1) firstStarted.resolve();
        if (requests.length === 2) secondStarted.resolve();
      });
    });
    const first = fixture.manager.codexInferenceAllowed(fixture.pair);
    await firstStarted.promise;
    const second = fixture.manager.codexInferenceAllowed(fixture.pair);
    await secondStarted.promise;

    // A publishes a successful current-material reading before B's older in-flight read fails.
    requests[0]!.resolve(Response.json(transport.quota));
    expect(await first).toBe(false);
    expect(await fixture.manager.getCodexQuota(fixture.pair)).toMatchObject({
      observedAt: DEFAULT_TIME,
      quota: {
        availability: 'available',
        windows: [{ limitWindowSeconds: 604800, usedPercent: 100 }],
      },
    });
    expect(transport.fetchSpy).toHaveBeenCalledTimes(2);
    requests[1]!.reject(new TypeError('Synthetic overlapping usage read failure.'));
    expect(await second).toBe(false);
    expect(transport.fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('spends one weekly reset for settled quota and guards the same window on the next request', async () => {
    const fixture = await codexManagementFixture();
    const transport = codexManagementTransport(() => Response.json({ code: 'reset' }));
    const settings = await fixture.invoke('codex-settings', {
      settings: { codexUseCredits: true },
    });
    expect(settings.status).toBe(200);
    let tries = 0;
    const quotaFailure = () =>
      Object.assign(new Error('Synthetic quota.'), {
        failure: { kind: 'quota_exhausted', settled: true },
      });
    const attempt = vi.fn(async () => {
      if (++tries === 1) throw quotaFailure();
      return 'served-after-reset';
    });
    await expect(dispatchCodexManagement(fixture, attempt, false)).resolves.toBe(
      'served-after-reset'
    );
    expect(attempt).toHaveBeenCalledTimes(2);
    expect(transport.bodies).toHaveLength(1);
    await expect(
      dispatchCodexManagement(
        { ...fixture, manager: fixture.createManager() },
        async () => {
          throw quotaFailure();
        },
        false
      )
    ).rejects.toMatchObject({ cause: 'quota_exhausted' });
    expect(transport.bodies).toHaveLength(1);
  });

  it('does not spend a weekly reset for a full five-hour primary window', async () => {
    const fixture = await codexManagementFixture();
    const transport = codexManagementTransport(() => Response.json({ code: 'reset' }));
    transport.quota.rate_limit.primary_window.limit_window_seconds = 18000;
    const settings = await fixture.invoke('codex-settings', {
      settings: { codexUseCredits: true },
    });
    expect(settings.status).toBe(200);
    await expect(
      dispatchCodexManagement(
        fixture,
        async () => {
          throw Object.assign(new Error('Synthetic quota.'), {
            failure: { kind: 'quota_exhausted', settled: true },
          });
        },
        false
      )
    ).rejects.toMatchObject({ cause: 'quota_exhausted' });
    expect(transport.bodies).toHaveLength(0);
  });

  it('joins overlapping expiry passes and stops a cancelled pass before provider contact', async () => {
    const fixture = await codexManagementFixture();
    const transport = codexManagementTransport(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      return Response.json({ code: 'reset' });
    });
    const settings = await fixture.invoke('codex-settings', {
      settings: { codexAutoUseWeeklyReset: false },
    });
    expect(settings.status).toBe(200);
    const manager = fixture.manager as CodexExpiryManager;
    const signal = new AbortController().signal;
    await Promise.all([
      manager.checkExpiringCodexResets(signal),
      manager.checkExpiringCodexResets(signal),
    ]);
    expect(transport.bodies).toHaveLength(1);
    const calls = transport.fetchSpy.mock.calls.length;
    const controller = new AbortController();
    controller.abort();
    await manager.checkExpiringCodexResets(controller.signal).catch(() => undefined);
    expect(transport.fetchSpy).toHaveBeenCalledTimes(calls);
  });

  it('does not use expiring credits for disabled accounts, unused windows or distant expiry', async () => {
    const fixture = await codexManagementFixture();
    const transport = codexManagementTransport(() => Response.json({ code: 'reset' }));
    const manager = fixture.manager as CodexExpiryManager;
    const signal = new AbortController().signal;
    const disabled = await fixture.invoke('codex-settings', {
      settings: { codexAutoUseExpiringReset: false },
    });
    expect(disabled.status).toBe(200);
    await manager.checkExpiringCodexResets(signal);
    expect(transport.bodies).toHaveLength(0);
    const enabled = await fixture.invoke('codex-settings', {
      settings: { codexAutoUseExpiringReset: true },
    });
    expect(enabled.status).toBe(200);
    transport.quota.rate_limit.primary_window.used_percent = 0;
    await manager.checkExpiringCodexResets(signal);
    expect(transport.bodies).toHaveLength(0);
    transport.quota.rate_limit.primary_window.used_percent = 25;
    transport.available.splice(0, transport.available.length, {
      id: 'distant-credit',
      reset_type: 'weekly',
      status: 'available',
      expires_at: '2026-07-23T00:31:00.000Z',
    });
    await manager.checkExpiringCodexResets(signal);
    expect(transport.bodies).toHaveLength(0);
  });
});

describe('Codex review regressions', () => {
  it('R5 does not republish a predecessor full-window observation after a confirmed reset', async () => {
    const fixture = await codexManagementFixture();
    let currentZeroReads = 0;
    const transport = codexManagementTransport(() => {
      transport.quota.rate_limit.primary_window.used_percent = 0;
      transport.quota.rate_limit.allowed = true;
      transport.quota.rate_limit.limit_reached = false;
      return Response.json({ code: 'reset', windows_reset: true });
    });
    const predecessor = structuredClone(transport.quota);
    const readStarted = deferredGate();
    let releasePredecessor!: (response: Response) => void;
    let usageReads = 0;
    const originalFetch = transport.fetchSpy.getMockImplementation()!;
    transport.fetchSpy.mockImplementation((input, init) => {
      if (String(input) === 'https://chatgpt.com/backend-api/wham/usage') {
        if (++usageReads === 1) {
          return new Promise<Response>((resolve) => {
            releasePredecessor = resolve;
            readStarted.resolve();
          });
        }
        if (transport.quota.rate_limit.primary_window.used_percent === 0) currentZeroReads++;
      }
      return originalFetch(input, init);
    });
    const pending = fixture.manager.getCodexQuota(fixture.pair, undefined, true);
    await readStarted.promise;
    const reset = await fixture.manager.useCodexReset(
      fixture.pair,
      '3638acdd-3c8d-491c-a354-199f319e46c6'
    );
    expect(reset).toMatchObject({ outcome: 'reset', windowsReset: true });
    expect(transport.bodies).toHaveLength(1);

    // The older response can settle, but it cannot undo the completed reset's invalidation.
    releasePredecessor(Response.json(predecessor));
    await pending;
    expect(await fixture.manager.codexInferenceAllowed(fixture.pair)).toBe(true);
    expect(currentZeroReads).toBeGreaterThan(0);
  });

  it('R1 binds weekly recovery to the failed material inside reset admission', async () => {
    const fixture = await codexManagementFixture();
    const transport = codexManagementTransport(() => Response.json({ code: 'reset' }));
    await fixture.manager.updateCodexSettings(fixture.pair, { codexUseCredits: true });
    const handle = await fixture.manager.getPairHandle(fixture.pair);
    const failedVersion = await handle.getCredentialVersion();
    const original = fixture.manager.tryWeeklyCodexReset.bind(fixture.manager);
    const recovery = vi
      .spyOn(fixture.manager, 'tryWeeklyCodexReset')
      .mockImplementation(async (...args) => {
        // Rotate after the Gateway's currentness check but before the real reset fence.
        await handle.credentials.modify('openai-codex', async () =>
          oauthCredential('replacement-at-reset-admission')
        );
        expect(await handle.getCredentialVersion()).not.toBe(failedVersion);
        return original(...args);
      });
    let attempts = 0;
    await expect(
      dispatchCodexManagement(
        fixture,
        async () => {
          if (++attempts === 1) {
            throw Object.assign(new Error('Synthetic settled quota.'), {
              failure: { kind: 'quota_exhausted', settled: true },
            });
          }
          return 'unexpected-retry';
        },
        false
      )
    ).rejects.toMatchObject({ cause: 'quota_exhausted' });
    expect(recovery).toHaveBeenCalledTimes(1);
    expect(attempts).toBe(1);
    expect(transport.bodies).toHaveLength(0);
  });

  it('R2 keeps an unknown axb reset independent from the literal a_b slot', async () => {
    const fixture = await codexManagementFixture();
    const firstPair = accountPair('axb');
    const secondPair = accountPair('a_b');
    await createStoredPair(
      fixture,
      firstPair,
      allocateEntityId('vault'),
      oauthCredential('wildcard-first')
    );
    await createStoredPair(
      fixture,
      secondPair,
      allocateEntityId('vault'),
      oauthCredential('wildcard-second')
    );
    let posts = 0;
    const transport = codexManagementTransport(() => {
      if (++posts === 1) throw new TypeError('Synthetic unknown reset.');
      return Response.json({ code: 'reset' });
    });
    const first = await fixture.invoke('account-use-reset', {
      ...firstPair,
      redeemRequestId: '15f801c1-e10e-49eb-a340-b98ec960c66a',
    });
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ ...firstPair, outcome: 'unknown' });
    const second = await fixture.invoke('account-use-reset', {
      ...secondPair,
      redeemRequestId: '81ce64fd-50f3-4c42-93b1-2a9128da23bb',
    });
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({ ...secondPair, outcome: 'reset' });
    expect(transport.bodies).toHaveLength(2);
    const accounts = transport.fetchSpy.mock.calls
      .filter(([url]) => String(url).endsWith('/consume'))
      .map(([, init]) => new Headers(init?.headers).get('chatgpt-account-id'));
    expect(accounts).toEqual(['account-wildcard-first', 'account-wildcard-second']);
  });

  it('R3 retains Codex recovery when an ordinary backup also exhausts quota', async () => {
    const fixture = await codexManagementFixture();
    const transport = codexManagementTransport(() => Response.json({ code: 'reset' }));
    await fixture.manager.updateCodexSettings(fixture.pair, { codexUseCredits: true });
    const attempts: string[] = [];
    await expect(
      dispatchCodexManagement(fixture, async (id) => {
        attempts.push(id);
        if (id === 'codex' && transport.bodies.length > 0) return 'served-after-reset';
        throw Object.assign(new Error('Synthetic settled quota.'), {
          failure: { kind: 'quota_exhausted', settled: true },
        });
      })
    ).resolves.toBe('served-after-reset');
    expect(attempts).toEqual(['codex', 'backup', 'codex']);
    expect(transport.bodies).toHaveLength(1);
  });

  it('R4 isolates an invalid account record from a healthy account expiry pass', async () => {
    const fixture = await codexManagementFixture();
    const corruptPair = accountPair('a_corrupt');
    await createStoredPair(
      fixture,
      corruptPair,
      allocateEntityId('vault'),
      oauthCredential('expiry-corrupt')
    );
    writeFileSync(accountPath(fixture.dataRoot, corruptPair), '{}');
    const transport = codexManagementTransport(() => Response.json({ code: 'reset' }));
    // Public inventory must retain its existing all-or-nothing validity rule.
    await expect(fixture.manager.listAccounts('openai-codex')).rejects.toMatchObject(
      PERSISTENCE_ERROR
    );
    await expect(
      fixture.manager.checkExpiringCodexResets(new AbortController().signal)
    ).resolves.toBeUndefined();
    expect(transport.bodies).toHaveLength(1);
    const accounts = transport.fetchSpy.mock.calls
      .filter(([url]) => String(url).endsWith('/consume'))
      .map(([, init]) => new Headers(init?.headers).get('chatgpt-account-id'));
    expect(accounts).toEqual(['account-management-canary']);
  });
});

describe('native subscription credential attribution', () => {
  it('keeps the asynchronous login caller, attributes logout to its caller and leaves later background rotation unattributed', async () => {
    const fixture = createFixture();
    const pair = accountPair('audit_login');
    const context = (id: string): AdmittedOperationContext => ({
      kind: 'public',
      actor: { kind: 'local', userId: id },
      actorRef: { kind: 'user', id },
      scope: { kind: 'server' },
    });
    const first = context(allocateEntityId('usr'));
    const second = context(allocateEntityId('usr'));
    const operations = createProviderSubscriptionOperationImplementations({
      accountManager: fixture.manager,
      boundProviderIds: () => [],
    });
    await operations['provider-subscription.account-create'](pair, first);
    const handle = await fixture.manager.getPairHandle(pair);
    const oauth = requireProviderOAuth(handle, pair);
    const release = deferredGate();
    fixture.queueReferenceIds(allocateEntityId('vault'));
    vi.spyOn(oauth, 'login').mockImplementation(async (interaction: AuthInteraction) => {
      interaction.notify({
        type: 'device_code',
        userCode: 'AUDIT-LOGIN',
        verificationUri: 'https://login.example.test/audit',
      });
      await release.promise;
      return oauthCredential('audit-login');
    });
    await operations['provider-subscription.login-start']({ ...pair, mode: 'device_code' }, first);
    await operations['provider-subscription.account-status'](pair, second);
    // Device-code acceptance precedes persistence; observe the real background store completion.
    const modify = handle.credentials.modify.bind(handle.credentials);
    const loginStore = Promise.withResolvers<Awaited<ReturnType<typeof modify>>>();
    void loginStore.promise.catch(() => undefined);
    const publication = vi.spyOn(handle.credentials, 'modify').mockImplementation((...args) => {
      try {
        const result = modify(...args);
        loginStore.resolve(result);
        return result;
      } catch (error) {
        loginStore.reject(error);
        throw error;
      }
    });
    release.resolve();
    try {
      await loginStore.promise;
    } finally {
      publication.mockRestore();
    }
    const actorFor = (action: string) =>
      fixture.coreDb.sqlite
        .prepare('SELECT actor_json FROM audit_events WHERE action = ? ORDER BY rowid DESC LIMIT 1')
        .get(action);
    await expect
      .poll(() => actorFor('provider_subscription.credential.store'))
      .toEqual({ actor_json: JSON.stringify(first.actorRef) });
    await handle.credentials.modify(pair.subscriptionProviderId, async () =>
      oauthCredential('background')
    );
    expect(actorFor('provider_subscription.credential.rotate')).toEqual({ actor_json: null });
    await operations['provider-subscription.account-logout'](pair, second);
    expect(actorFor('provider_subscription.credential.revoke')).toEqual({
      actor_json: JSON.stringify(second.actorRef),
    });
  });
});

/** COORD 07:06Z: personal acquisition cannot select, replace or rewrite a Gateway account. */
it('preserves the real Gateway account, binding and material through human Login acquisition', async () => {
  const fixture = createFixture();
  ensureLocalUser(fixture.coreDb);
  const pair = accountPair('harness-acquisition-is-separate');
  const referenceId = testEntityId('vault', 'harness-acquisition-gateway-unchanged');
  const credential = oauthCredential('gateway-unchanged');
  const handle = await createStoredPair(fixture, pair, referenceId, credential);
  const before = authoritySnapshot(fixture);
  const inputRefresh = 'synthetic-human-acquisition-refresh';
  const freshRefresh = 'synthetic-human-successor-refresh';
  const freshAccess = [
    Buffer.from('{}').toString('base64'),
    Buffer.from(
      JSON.stringify({
        'https://api.openai.com/auth': { chatgpt_account_id: 'synthetic-human-trusted-account' },
      })
    ).toString('base64'),
    'synthetic-signature',
  ].join('.');
  const http = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    expect(request.url).toBe('https://auth.openai.com/oauth/token');
    expect(request.method).toBe('POST');
    const form = new URLSearchParams(await request.text());
    expect(form.get('grant_type')).toBe('refresh_token');
    expect(form.get('refresh_token')).toBe(inputRefresh);
    return Response.json({
      access_token: freshAccess,
      refresh_token: freshRefresh,
      expires_in: 3600,
    });
  });
  const app = createApp({
    coreDb: fixture.coreDb,
    dataRoot: fixture.dataRoot,
    providerSubscriptionAccountManager: fixture.manager,
    vaultUnlockState: fixture.vaultState,
  });
  const authJsonBase64 = Buffer.from(
    JSON.stringify({
      tokens: {
        access_token: freshAccess,
        refresh_token: inputRefresh,
        account_id: 'synthetic-human-trusted-account',
      },
    })
  ).toString('base64');
  const response = await app.request(
    ...operationRequest(
      'vault.bootstrap-codex-auth',
      {},
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ authJsonBase64 }),
      }
    )
  );
  expect(response.status).toBe(200);
  const result = await response.json();
  expect(result).toEqual({
    referenceId: expect.any(String),
    provider: 'codex',
    status: 'active',
    currentVersion: 1,
    quarantined: false,
    observations: null,
  });
  expect(result.referenceId).not.toBe(referenceId);
  expect(http).toHaveBeenCalledOnce();
  const after = authoritySnapshot(fixture);
  expect(after.accountTree).toEqual(before.accountTree);
  expect(after.coreReferences.filter((row) => row.reference_id === referenceId)).toEqual(
    before.coreReferences
  );
  expect(after.vaultInventory.filter((row) => row.referenceId === referenceId)).toEqual(
    before.vaultInventory
  );
  await expect(handle.credentials.read(pair.subscriptionProviderId)).resolves.toEqual(credential);
  for (const privateValue of [
    authJsonBase64,
    inputRefresh,
    freshRefresh,
    freshAccess,
    'synthetic-human-trusted-account',
  ])
    expect(JSON.stringify(result)).not.toContain(privateValue);
});

/**
 * U4 witnesses W5 and W6 for #1049 L303 (contracts L0 and D1).
 *
 * The first provider login must publish the account binding only in its last account write, after
 * the exact Core reference and the encrypted Vault v1 exist. Authorized logout and delete must exit
 * incomplete login residue that earlier crash prefixes left as retained data. A stop is modeled as
 * an error after one real durable commit, followed by a fresh manager generation over the same data
 * root. Each case uses the public App routes, the public manager methods and the pair handle.
 */
describe('U4 provider login publication and incomplete login exit (#1049 L303)', () => {
  /** Settled public result; a rejection keeps only its stable error code. */
  type Settled<T> = { readonly value: T } | { readonly error: string };

  /**
   * Settles one public operation without throwing, so a refusal is visible in the oracle diff.
   *
   * @param operation Public operation promise.
   * @returns Value, or the stable error code (or text) of the rejection.
   */
  const settle = <T>(operation: Promise<T>): Promise<Settled<T>> =>
    operation.then(
      (value) => ({ value }),
      (error: unknown) => ({
        error:
          error instanceof Error && 'code' in error
            ? String((error as { code: unknown }).code)
            : String(error),
      })
    );

  /**
   * Creates the public App route seam over one manager generation.
   *
   * @param fixture Real provider-subscription fixture.
   * @param manager Manager generation that the routes use.
   * @returns App with the provider-subscription operations.
   */
  const appFor = (
    fixture: ProviderSubscriptionFixture,
    manager: ProviderSubscriptionAccountManager
  ) =>
    createApp({
      coreDb: fixture.coreDb,
      dataRoot: fixture.dataRoot,
      providerSubscriptionAccountManager: manager,
    });

  /**
   * Replaces the dynamic Vault backend with real delegation and selected stop hooks.
   *
   * @param fixture Real provider-subscription fixture.
   * @param hooks Hook factory that receives the real backend.
   */
  const interceptBackend = (
    fixture: ProviderSubscriptionFixture,
    hooks: (
      real: VaultBackend
    ) => Partial<Pick<VaultBackend, 'listReferences' | 'revoke' | 'store'>>
  ): void => {
    const real = fixture.vaultState.backend();
    fixture.replaceBackend({
      assertResolutionCurrent: (input) => real.assertResolutionCurrent(input),
      health: () => real.health(),
      kind: real.kind,
      listReferences: (input) => real.listReferences(input),
      resolve: (input) => real.resolve(input),
      revoke: (input) => real.revoke(input),
      rotate: (input) => real.rotate(input),
      store: (input) => real.store(input),
      ...hooks(real),
    });
  };

  /**
   * Starts one public device-code login. The stock provider returns one credential.
   *
   * @param app Public App route seam.
   * @param manager Manager generation behind the App.
   * @param pair Provider-slot pair.
   * @param credential Credential that the stock provider returns.
   * @param beforeReturn Runs after device-code acceptance and before the credential returns.
   * @returns Promise settled when the manager credential store write settles.
   */
  const startPublicLogin = async (
    app: ReturnType<typeof createApp>,
    manager: ProviderSubscriptionAccountManager,
    pair: ProviderSubscriptionAccountPair,
    credential: OAuthCredential,
    beforeReturn: () => void = () => undefined
  ): Promise<void> => {
    const handle = await manager.getPairHandle(pair);
    const modify = handle.credentials.modify.bind(handle.credentials);
    const settled = Promise.withResolvers<void>();
    // Passive observation of the real login store; the result and errors stay unchanged.
    vi.spyOn(handle.credentials, 'modify').mockImplementation((...args) => {
      const result = modify(...args);
      void result.then(
        () => settled.resolve(),
        () => settled.resolve()
      );
      return result;
    });
    vi.spyOn(requireProviderOAuth(handle, pair), 'login').mockImplementation(
      async (interaction: AuthInteraction) => {
        interaction.notify({
          type: 'device_code',
          userCode: 'U4-LOGIN',
          verificationUri: 'https://login.example.test/u4',
        });
        beforeReturn();
        return credential;
      }
    );
    const response = await app.request(
      ...operationRequest('provider-subscription.login-start', { ...pair, mode: 'device_code' })
    );
    expect(response.status).toBe(200);
    await settled.promise;
  };

  /**
   * Reads what a fresh manager generation publishes and resolves for one pair.
   *
   * @param fixture Real provider-subscription fixture.
   * @param pair Provider-slot pair.
   * @param referenceId Reference id of the interrupted login.
   * @param credential Credential of the interrupted login.
   * @returns Binding, inference, Gateway, Core, Vault and VaultUse projection.
   */
  const observeReopened = async (
    fixture: ProviderSubscriptionFixture,
    pair: ProviderSubscriptionAccountPair,
    referenceId: string,
    credential: OAuthCredential
  ) => {
    const reopened = fixture.createManager();
    const account = readAccountJson(fixture.dataRoot, pair);
    const gatewayAvailable = reopened.gatewayUnavailableReason(pair) === null;
    const auth = await settle(
      reopened.getPairHandle(pair).then((handle) => handle.resolveInferenceAuth())
    );
    const core = getVaultReference(fixture.coreDb, referenceId);
    return {
      binding: account.vaultReferenceId ?? null,
      status: account.status,
      gatewayAvailable,
      // A reopened account with no published binding resolves to no value; that is a refusal, not a crash.
      presentsCredential:
        'value' in auth &&
        auth.value !== undefined &&
        JSON.stringify(auth.value).includes(credential.access),
      resolvedMaterial: listVaultUseRecords(fixture.coreDb).some(
        (use) => use.vaultReferenceId === referenceId && use.outcome === 'succeeded'
      ),
      vault: fixture
        .backend()
        .listReferences()
        .filter((entry) => entry.referenceId === referenceId)
        .map((entry) => ({ currentVersion: entry.currentVersion, revoked: entry.revoked })),
      core: core && { currentVersion: core.currentVersion, status: core.status },
    };
  };

  // W5 (L0, D1). Deciding point: the reopened state after a stop at each real login commit.
  // Base order writes the binding first, so a stop after that write or after Core insert leaves
  // bound/zero, and a stop after Vault store leaves usable material before publication.
  it.each(['binding-account-write', 'core-insert', 'vault-store'] as const)(
    'W5 keeps a login stopped after its %s commit unpublished until the last account write',
    async (boundary) => {
      const fixture = createFixture();
      ensureLocalUser(fixture.coreDb);
      const pair = accountPair('w5_login');
      const referenceId = allocateEntityId('vault');
      const credential = oauthCredential(`w5-${boundary}`);
      const app = appFor(fixture, fixture.manager);
      expect(
        (await app.request(...operationRequest('provider-subscription.account-create', pair)))
          .status
      ).toBe(200);
      fixture.queueReferenceIds(referenceId);
      const path = accountPath(fixture.dataRoot, pair);
      let armed = false;
      let injected = false;
      const stop = (): Error => {
        injected = true;
        armed = false;
        return new Error('Injected process stop after a real commit.');
      };
      if (boundary === 'core-insert') {
        // Stop at the first Vault access after the exact Core row commits and before v1 exists.
        interceptBackend(fixture, (real) => {
          const gate = (): void => {
            if (
              armed &&
              getVaultReference(fixture.coreDb, referenceId) !== null &&
              !real.listReferences().some((entry) => entry.referenceId === referenceId)
            )
              throw stop();
          };
          return {
            listReferences: (input) => {
              gate();
              return real.listReferences(input);
            },
            store: (input) => {
              gate();
              return real.store(input);
            },
          };
        });
      } else if (boundary === 'vault-store') {
        // Stop after the real encrypted v1 commit.
        interceptBackend(fixture, (real) => ({
          store: (input) => {
            const entry = real.store(input);
            if (armed && input.referenceId === referenceId) throw stop();
            return entry;
          },
        }));
      } else {
        // Stop after the rename that first makes this reference visible in account.json.
        durability.fail = (candidate, isDirectory) => {
          if (!armed || !isDirectory || candidate !== dirname(path)) return false;
          if (!durability.events.some((event) => event.op === 'rename' && event.path === path))
            return false;
          if (readAccountJson(fixture.dataRoot, pair).vaultReferenceId !== referenceId)
            return false;
          stop();
          return true;
        };
      }
      try {
        await startPublicLogin(app, fixture.manager, pair, credential, () => {
          durability.events.length = 0;
          armed = true;
        });
      } finally {
        armed = false;
        durability.fail = undefined;
        fixture.replaceBackend();
      }

      const observed = {
        injected,
        ...(await observeReopened(fixture, pair, referenceId, credential)),
      };
      if (boundary === 'binding-account-write') {
        // The binding write is the last commit: the same R and v1 are complete and usable.
        expect(observed).toEqual({
          injected: true,
          binding: referenceId,
          status: 'logged_in',
          gatewayAvailable: true,
          presentsCredential: true,
          resolvedMaterial: true,
          vault: [{ currentVersion: 1, revoked: false }],
          core: { currentVersion: 1, status: 'active' },
        });
      } else {
        // Core insert and Vault store precede publication: unbound and not usable for inference.
        expect(observed).toMatchObject({
          injected: true,
          binding: null,
          status: 'logged_out',
          gatewayAvailable: false,
          presentsCredential: false,
          resolvedMaterial: false,
        });
      }
    }
  );

  // W6 (L0, D1). Deciding points: a healthy sibling A stays usable beside B's residue, and the
  // public logout or delete of B exits each residue. Base A credential list classifies B and fails;
  // base logout and delete of B refuse every residue before any cleanup.
  it.each(
    (
      [
        'bound-zero-without-core',
        'bound-zero-with-core',
        'unbound-v1',
        'unbound-v1-tombstone-restart',
      ] as const
    ).flatMap((residue) => (['logout', 'delete'] as const).map((route) => ({ residue, route })))
  )(
    'W6 lets public $route exit a $residue login residue while a healthy sibling keeps working',
    async ({ residue, route }) => {
      const notified: string[] = [];
      const fixture: ProviderSubscriptionFixture = createFixture(async (referenceId) => {
        notified.push(referenceId);
        // The manager notifies only after its own Core revoke; the Core cascade owns receipt staleness.
        expect(getVaultReference(fixture.coreDb, referenceId)?.status).toBe('revoked');
      });
      ensureLocalUser(fixture.coreDb);
      const healthy = accountPair('healthy_a');
      const residuePair = accountPair('residue_b');
      const residueReference = allocateEntityId('vault');
      const healthyCredential = oauthCredential('w6-healthy');
      const residueCredential = oauthCredential('w6-unpublished');
      const freshCredential = oauthCredential('w6-fresh');
      const bound = residue.startsWith('bound-zero');
      const coreBefore = residue !== 'bound-zero-without-core';
      const suffix = `w6_${route}_${residue.replaceAll('-', '_')}`;
      const healthyHandle = await createStoredPair(
        fixture,
        healthy,
        allocateEntityId('vault'),
        healthyCredential
      );
      await fixture.manager.createAccount(residuePair);
      // Retained crash prefixes: old order leaves bound/zero with or without Core R; new order
      // leaves an unbound account with Core R and encrypted v1 before the publication write.
      if (bound)
        writeAccountJson(
          fixture.dataRoot,
          residuePair,
          validAccountRecord(residuePair, { vaultReferenceId: residueReference })
        );
      if (coreBefore) {
        await createExactCoreReference(fixture, residueReference);
        await createReferenceCascade(fixture, residueReference, suffix);
      }
      if (!bound)
        fixture.backend().store({
          material: JSON.stringify(residueCredential),
          metadata: { ownerScope: 'server', providerSubscriptionAccount: residuePair },
          referenceId: residueReference,
        });
      const app = appFor(fixture, fixture.manager);

      // Before cleanup, A authenticates, infers and logs out through its own pair only.
      const healthyInference = await settle(healthyHandle.resolveInferenceAuth());
      expect({
        credentialList: await settle(healthyHandle.credentials.list()),
        authenticates: JSON.stringify(
          await settle(healthyHandle.models.getAuth('openai-codex'))
        ).includes(healthyCredential.access),
        infers:
          'value' in healthyInference &&
          healthyInference.value?.presented !== undefined &&
          JSON.stringify(healthyInference.value).includes(healthyCredential.access),
        gatewayAvailable: fixture.manager.gatewayUnavailableReason(healthy) === null,
      }).toEqual({
        credentialList: { value: [{ providerId: 'openai-codex', type: 'oauth' }] },
        authenticates: true,
        infers: true,
        gatewayAvailable: true,
      });
      // Aggregate list and reconcile neither publish nor repair B.
      const readResidue = () => ({
        account: readAccountJson(fixture.dataRoot, residuePair),
        core: getVaultReference(fixture.coreDb, residueReference),
        vault: fixture
          .backend()
          .listReferences()
          .filter((entry) => entry.referenceId === residueReference),
      });
      const residueBefore = readResidue();
      const listed = await settle(fixture.manager.listAccounts('openai-codex'));
      await settle(fixture.manager.reconcileAll());
      expect(readResidue()).toEqual(residueBefore);
      if ('value' in listed)
        expect(
          listed.value.find((account) => account.accountSlotId === residuePair.accountSlotId)
            ?.status
        ).not.toBe('logged_in');
      const healthyLogout = await app.request(
        ...operationRequest('provider-subscription.account-logout', healthy)
      );
      expect(healthyLogout.status).toBe(200);
      expect(await healthyLogout.json()).toMatchObject({ status: 'logged_out' });

      // Public cleanup of B. The restart variant stops after the Vault tombstone commit.
      const routeId =
        route === 'logout'
          ? 'provider-subscription.account-logout'
          : 'provider-subscription.account-delete';
      let manager = fixture.manager;
      let cleanupApp = app;
      if (residue === 'unbound-v1-tombstone-restart') {
        let stopped = false;
        interceptBackend(fixture, (real) => ({
          revoke: (input) => {
            const entry = real.revoke(input);
            if (!stopped && input.referenceId === residueReference) {
              stopped = true;
              throw new Error('Injected process stop after the Vault tombstone.');
            }
            return entry;
          },
        }));
        const interrupted = await Promise.resolve(
          cleanupApp.request(...operationRequest(routeId, residuePair))
        ).finally(() => fixture.replaceBackend());
        expect({
          failed: interrupted.status >= 400,
          tombstone: fixture
            .backend()
            .listReferences()
            .filter((entry) => entry.referenceId === residueReference)
            .map((entry) => entry.revoked),
        }).toEqual({ failed: true, tombstone: [true] });
        manager = fixture.createManager();
        cleanupApp = appFor(fixture, manager);
      }
      const cleaned = await cleanupApp.request(...operationRequest(routeId, residuePair));
      const cleanedBody =
        cleaned.status === 204 ? null : ((await cleaned.json()) as Record<string, unknown>);
      expect({ status: cleaned.status, code: cleanedBody?.code }).toEqual({
        status: route === 'logout' ? 200 : 204,
        code: undefined,
      });

      // B's old R is unusable, Core R is revoked only if it existed, and v1 was never resolved.
      const reopened = fixture.createManager();
      const residueAccount = existsSync(accountPath(fixture.dataRoot, residuePair))
        ? readAccountJson(fixture.dataRoot, residuePair)
        : null;
      expect({
        account: residueAccount && {
          binding: residueAccount.vaultReferenceId ?? null,
          status: residueAccount.status,
        },
        gateway: reopened.gatewayUnavailableReason(residuePair),
        core: getVaultReference(fixture.coreDb, residueReference)?.status ?? null,
        vault: fixture
          .backend()
          .listReferences()
          .filter((entry) => entry.referenceId === residueReference)
          .map((entry) => ({ currentVersion: entry.currentVersion, revoked: entry.revoked })),
        cascade: coreBefore ? readCascadeStatuses(fixture, suffix) : null,
        notified: notified.includes(residueReference),
        residueUses: listVaultUseRecords(fixture.coreDb).filter(
          (use) => use.vaultReferenceId === residueReference
        ).length,
      }).toEqual({
        account: route === 'logout' ? { binding: null, status: 'logged_out' } : null,
        gateway:
          route === 'logout' ? 'subscription_account_logged_out' : 'subscription_account_absent',
        core: coreBefore ? 'revoked' : null,
        vault: bound ? [] : [{ currentVersion: 1, revoked: true }],
        cascade: coreBefore
          ? { grant: 'revoked', plan: 'revoked', receipt: 'stale-session' }
          : null,
        // Card v2 item 4: only a published binding has a runtime binding to invalidate.
        notified: bound && coreBefore,
        residueUses: 0,
      });

      // A fresh R logs B in again through the public routes.
      if (route === 'delete')
        expect(
          (
            await cleanupApp.request(
              ...operationRequest('provider-subscription.account-create', residuePair)
            )
          ).status
        ).toBe(200);
      const freshReference = allocateEntityId('vault');
      fixture.queueReferenceIds(freshReference);
      await startPublicLogin(cleanupApp, manager, residuePair, freshCredential);
      const reloggedHandle = await manager.getPairHandle(residuePair);
      const relogged = await settle(reloggedHandle.resolveInferenceAuth());
      const reloggedAccount = readAccountJson(fixture.dataRoot, residuePair);
      const freshCore = getVaultReference(fixture.coreDb, freshReference);
      expect({
        binding: reloggedAccount.vaultReferenceId,
        status: reloggedAccount.status,
        presentsFresh: JSON.stringify(relogged).includes(freshCredential.access),
        presentsUnpublished: JSON.stringify(relogged).includes(residueCredential.access),
        freshCore: freshCore && {
          currentVersion: freshCore.currentVersion,
          status: freshCore.status,
        },
        oldCore: getVaultReference(fixture.coreDb, residueReference)?.status ?? null,
        residueUses: listVaultUseRecords(fixture.coreDb).filter(
          (use) => use.vaultReferenceId === residueReference
        ).length,
      }).toEqual({
        binding: freshReference,
        status: 'logged_in',
        presentsFresh: true,
        presentsUnpublished: false,
        freshCore: { currentVersion: 1, status: 'active' },
        oldCore: coreBefore ? 'revoked' : null,
        residueUses: 0,
      });

      // The existing contract stays: a live orphan without an account refuses a pair list.
      const orphanReference = allocateEntityId('vault');
      await createExactCoreReference(fixture, orphanReference);
      fixture.backend().store({
        material: JSON.stringify(oauthCredential('w6-orphan')),
        metadata: { ownerScope: 'server', providerSubscriptionAccount: accountPair('orphan_c') },
        referenceId: orphanReference,
      });
      await expectAccountError(() => reloggedHandle.credentials.list(), PERSISTENCE_ERROR);
    }
  );
});
