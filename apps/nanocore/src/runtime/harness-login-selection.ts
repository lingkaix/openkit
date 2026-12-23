import { isDeepStrictEqual } from 'node:util';
import type {
  AgentEnvironmentCredentialDeclaration,
  AgentEnvironmentPackage,
} from '@openkit/config-schema';
import type { z } from 'zod';
import type { ResolvedAgentSetup } from '../agents/setup-resolver.js';
import { TurnStartValidationError } from '../operation-error.js';
import type { CoreDb, WorkspaceDb } from '../storage/db.js';
import { type NativeThreadLogin, nextNativeThreadLogin } from '../storage/native-thread-login.js';
import type { HarnessLoginContextSchema } from '../storage/vault-native-codecs.js';
import { readHarnessLoginThreadFromWorkerOffMain } from '../vault/vault-storage.js';
import type { requireAgentEnvironmentPackageSnapshot } from './aep-snapshot-ledger.js';
import type { readSchedulerRetirementSelectionContext } from './execution-attempt-records.js';
import type { ThreadNativeResumeSource } from './native-resume-selection.js';
import type { PrepareLaunchForTurnInput } from './types.js';
import type { getWorkerBackendSession } from './worker-backend-session-records.js';
import type { WorkerGovernanceNativeResume } from './worker-governance-backend.js';

/** Exact native predecessor correlation, never old Login permission or a refresh selector. */
export interface HarnessLoginReplacement {
  readonly context: z.infer<typeof HarnessLoginContextSchema>;
  readonly nativeResume: WorkerGovernanceNativeResume;
  readonly previousReceiptId: string;
  /** Complete canonical departure history frozen before governed access. */
  readonly clearedLogin: NativeThreadLogin;
}

/** Original redacted selection observation; descriptive only, never authority or retained AEP state. */
export interface HarnessLoginPreferenceSkip {
  readonly requirementId: string;
  readonly preferredGrantId: string;
  readonly selectedGrantId: string;
  readonly reason:
    | 'preferred_grant_revoked'
    | 'quarantined'
    | 'refresh-busy'
    | 'account-exhausted'
    | 'cooldown'
    | 'unavailable';
}

/** One transient proposal carried by prepare/commit/start; no selection state is persisted. */
export interface PreparedHarnessLoginSelection {
  /** Exact authored declaration checked again after canonical setup composition. */
  readonly authored: AgentEnvironmentCredentialDeclaration;
  /** One independently authorized grant; constraints are never combined across grants. */
  readonly grantId: string;
  readonly referenceId: string;
  readonly materialGeneration: number;
  /** Original affinity read before any predecessor retirement. */
  readonly threadLogin: NativeThreadLogin | null;
  /** Exact Thread revision in the admitted Workspace database generation. */
  readonly thread: HarnessLoginThreadRead;
  /** Workspace ACK read-back from this preparation's own predecessor close. */
  readonly departure?: HarnessLoginDeparture & { readonly launchId: string };
  readonly predecessorGrantId: string | null;
  /** Captured from this composition only; later configuration and quota cannot reconstruct it. */
  readonly preferenceSkip?: HarnessLoginPreferenceSkip;
}

/** Canonical affinity and compare token in one selected Workspace generation. */
export interface HarnessLoginThreadRead {
  readonly workspaceId: string;
  readonly threadId: string;
  readonly databasePath: string;
  readonly revision: number;
  readonly login: NativeThreadLogin | null;
}

/** Exact acknowledged successor of the prepared Thread read. */
export interface HarnessLoginDeparture {
  readonly preLogin: NativeThreadLogin;
  readonly postLogin: NativeThreadLogin;
  readonly postRevision: number;
}

/** Canonical read set only; native publication repeats physical release and current authority. */
export interface HarnessLoginReplacementRead {
  readonly threadRevision: number;
  readonly session: ThreadNativeResumeSource;
  readonly successor: {
    readonly id: string;
    readonly runId: string;
    readonly retainedStorage:
      | { readonly storageRef: string; readonly attachmentGeneration?: number | undefined }
      | undefined;
  };
  readonly packages: readonly ReturnType<typeof requireAgentEnvironmentPackageSnapshot>[];
  readonly predecessor: {
    readonly launchId: string;
    readonly packageSnapshotId: string;
    readonly declarationId: string;
    readonly planId: string;
    readonly receiptId: string;
    readonly referenceId: string;
    readonly attemptId: string;
    readonly nativeResume: WorkerGovernanceNativeResume;
  };
}

/** A fixed refusal never exposes private inventory or silently retries another candidate. */
function unavailable(): TurnStartValidationError {
  return new TurnStartValidationError(
    'harness_login_unavailable',
    'No current authorized Login selection is available.',
    409
  );
}

/** Fails closed without opening synchronous SQLite on Main for unmigrated sync entry points. */
function retiredSyncMainRead(): never {
  throw new TurnStartValidationError(
    'harness_login_unavailable',
    'Harness Login selection requires off-Main storage reads.',
    503
  );
}

/** Reads canonical private affinity off Main through the storage worker without touching Main SQLite. */
export async function readHarnessLoginThreadOffMain(
  dataRoot: string,
  workspaceId: string,
  threadId: string
): Promise<HarnessLoginThreadRead> {
  const row = await readHarnessLoginThreadFromWorkerOffMain(dataRoot, workspaceId, threadId);
  if (!row) throw unavailable();
  return row;
}

/** Retired synchronous Main reader; fails closed without opening SQLite on Main. */
export function readHarnessLoginThread(
  _db: WorkspaceDb,
  _threadId: string
): HarnessLoginThreadRead {
  return retiredSyncMainRead();
}

/** Recognizes only the immediate postimage of the acknowledged original close. */
export function readHarnessLoginDeparture(
  before: HarnessLoginThreadRead,
  after: HarnessLoginThreadRead,
  completedAt: string
): HarnessLoginDeparture | undefined {
  const preLogin = before.login;
  if (!preLogin?.referenceId) return undefined;
  const postLogin = nextNativeThreadLogin(preLogin, null, completedAt);
  const postRevision = before.revision + 1;
  if (!isDeepStrictEqual(after, { ...before, revision: postRevision, login: postLogin }))
    return undefined;
  return { preLogin, postLogin, postRevision };
}

/** Compares the original or acknowledged close revision without accepting arbitrary affinity drift. */
export function assertPreparedHarnessLoginThread(
  current: HarnessLoginThreadRead,
  selection: PreparedHarnessLoginSelection
): void {
  const expected = selection.departure
    ? {
        ...selection.thread,
        revision: selection.departure.postRevision,
        login: selection.departure.postLogin,
      }
    : selection.thread;
  if (!isDeepStrictEqual(current, expected)) throw unavailable();
}

/**
 * Pure check returns undefined when an Agent declares no Codex Login credential;
 * synchronous Main DB selection is retired and fails closed with 503.
 */
export function prepareHarnessLoginSelection(
  _coreDb: CoreDb,
  input: PrepareLaunchForTurnInput,
  _predecessor: AgentEnvironmentPackage | null,
  _refreshBusy: (referenceId: string) => boolean,
  _now: string
): PreparedHarnessLoginSelection | undefined {
  const declarations =
    input.agentSetup.manifest.sandbox?.credentialDeclarations.filter(
      (value) => value.visibility === 'runtime-token' && value.consumer === 'codex-login'
    ) ?? [];
  if (declarations.length === 0) return undefined;
  return retiredSyncMainRead();
}

/** Retired synchronous revalidation; fails closed without opening SQLite on Main. */
export function assertPreparedHarnessLoginSelection(
  _coreDb: CoreDb,
  _input: PrepareLaunchForTurnInput,
  _selection: PreparedHarnessLoginSelection,
  _launchId: string,
  _refreshBusy: (referenceId: string) => boolean,
  _now: string
): void {
  retiredSyncMainRead();
}

/** Substitutes only the exact authored requirement in a freshly composed setup. */
export function applyPreparedHarnessLoginSelection(
  setup: ResolvedAgentSetup,
  selection: PreparedHarnessLoginSelection
): ResolvedAgentSetup {
  const sandbox = setup.manifest.sandbox;
  const matches =
    sandbox?.credentialDeclarations.filter((value) => value.id === selection.authored.id) ?? [];
  if (!sandbox || matches.length !== 1 || !isDeepStrictEqual(matches[0], selection.authored))
    throw unavailable();
  return {
    ...setup,
    manifest: {
      ...setup.manifest,
      sandbox: {
        ...sandbox,
        credentialDeclarations: sandbox.credentialDeclarations.map((value) =>
          value.id === selection.authored.id ? { ...value, vaultGrantId: selection.grantId } : value
        ),
      },
    },
  };
}

/** Retired synchronous predecessor read; fails closed without opening SQLite on Main. */
export function readHarnessLoginPredecessor(
  _coreDb: CoreDb,
  _db: WorkspaceDb,
  _pkg: AgentEnvironmentPackage,
  _nativeResume: WorkerGovernanceNativeResume,
  _previousReceiptId: string | undefined,
  _native: Parameters<typeof getWorkerBackendSession>[0]
): HarnessLoginReplacementRead {
  return retiredSyncMainRead();
}

/** Retired synchronous replacement check; fails closed without opening SQLite on Main. */
export function assertHarnessLoginReplacement(
  _coreDb: CoreDb,
  _db: WorkspaceDb,
  _pkg: AgentEnvironmentPackage,
  _replacement: HarnessLoginReplacement,
  _native: Parameters<typeof getWorkerBackendSession>[0]
): HarnessLoginReplacementRead {
  return retiredSyncMainRead();
}

/** Retired synchronous replacement verification; fails closed without opening SQLite on Main. */
export function assertPreparedHarnessLoginReplacement(
  _coreDb: CoreDb,
  _db: WorkspaceDb,
  _pkg: AgentEnvironmentPackage,
  _replacement: HarnessLoginReplacement,
  _prepared: HarnessLoginReplacementRead
): void {
  retiredSyncMainRead();
}

/** Retired synchronous retirement check; fails closed without opening SQLite on Main. */
export function assertCurrentSchedulerRetirementSelection(
  _coreDb: CoreDb,
  _input: {
    readonly attemptId: string;
    readonly stage: 'seal' | 'carriage';
    readonly expectedBackendId?: string;
    readonly expectedPackageSnapshotId?: string;
    readonly expectedWorkspaceId?: string;
    readonly expectedScope?: {
      readonly workspaceId: string;
      readonly threadId: string;
      readonly turnId: string;
      readonly launchId?: string;
    };
    readonly warmHandoff?: boolean;
    readonly selectedStorageRevision?: (storageRef: string) => number | undefined;
    readonly residentStorage?: { readonly workspaceId: string; readonly storageRef: string };
    readonly actualWorkSlotRef?: (slot: {
      readonly workspaceId: string;
      readonly threadId: string;
      readonly responsibleUserId: string;
      readonly storageRef?: string;
      readonly reuseWorkSlotRef?: string;
    }) => string;
    readonly residentCapabilityIds?: readonly string[];
    readonly whenPresent?: true;
  }
): ReturnType<typeof readSchedulerRetirementSelectionContext>['selection'] {
  return retiredSyncMainRead();
}
