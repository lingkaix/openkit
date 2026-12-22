import { readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type {
  ActivateWorkerEnvironmentRequest,
  ActivateWorkerEnvironmentResponse,
  WorkerEnvironmentAccepted,
  WorkerEnvironmentAffectedStorage,
  WorkerEnvironmentAuthoredCandidateArtifact,
  WorkerEnvironmentCandidateRef,
  WorkerEnvironmentResolvedCandidateArtifact,
} from '@openkit/app-api-schemas';
import {
  ArtifactIdSchema,
  type ArtifactVersionRecord,
  compareCodeUnits,
  deriveEntityId,
  type Item,
  isSealedTurnTerminal,
  RequestIdSchema,
  ThreadIdSchema,
  TurnIdSchema,
  UserIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { z } from 'zod';
import { artifactReference, createArtifact } from '../artifact-storage-operations.js';
import { artifactReferenceItemId } from '../lib/artifact-reference-id.js';
import type { HistoryReader, HistoryWriter } from '../runtime/history-events.js';
import { putItems } from '../runtime/history-items.js';
import {
  decodeItemBody,
  listTurnItems,
  listUnfinishedTurnRows,
  readActiveTurnRow,
  readThreadRow,
  readTurnRow,
} from '../runtime/history-records.js';
import { createTurn, endTurn, endTurnEffects, isEndedTurn } from '../runtime/history-turns.js';
import {
  contentDigestOf,
  currentArtifactVersion,
  readArtifactVersion,
} from '../storage/artifacts/artifact-version-records.js';
import { contentMount } from '../storage/content-body.js';
import { commandInputHash } from '../storage/control-store-input.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  defineOwnerStorageOperations,
  type EarlierRequest,
  type StorageAuthorityDecision,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
  storageIdempotencyKey,
} from '../storage/core-write-operation-table.js';
import { resolveDataRootPath } from '../storage/fs-layout.js';
import type { LifecycleEffect } from '../storage/lifecycle-commit-p03.js';
import {
  authorizeWorkspaceCaller,
  CORE_CALLER,
  mayReadThreadRecord,
  parseStorageCaller,
  type StorageCaller,
} from '../storage/storage-caller.js';
import type { ApprovedStorageRefusalCode } from '../storage/storage-refusals.js';
import { workspaceTarget } from '../storage/workspace-target.js';

type Artifact = ArtifactVersionRecord['artifact'];

/** Stored candidate pair returned off-Main before Main-thread API projection. */
export interface StoredWorkerEnvironmentCandidatePair {
  readonly authoredBody: string;
  readonly authoredCandidate: WorkerEnvironmentCandidateRef;
  readonly resolvedBody: string;
  readonly resolvedCandidate: WorkerEnvironmentCandidateRef;
  readonly resolvedCreatedAt: string;
  readonly threadId: string;
  readonly workspaceId: string;
}

/** Resumable facts for an in-progress direct preparation Turn. */
export interface PendingWorkerEnvironmentPreparation {
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly userId: string;
  readonly requestId: string;
  readonly authoredCandidate: WorkerEnvironmentCandidateRef;
  readonly authoredBodyJson: string;
  readonly hasResolvedArtifact: boolean;
}

/** Raw observation returned by `history.worker-env.read-preparation`. */
export type RawObservedWorkerEnvironmentPreparation =
  | {
      readonly state: 'pending';
      readonly resume: PendingWorkerEnvironmentPreparation;
    }
  | {
      readonly state: 'resolved';
      readonly requestId: string;
      readonly pair: StoredWorkerEnvironmentCandidatePair;
    }
  | {
      readonly state: 'failed';
    }
  | {
      readonly state: 'recovery-required';
      readonly authoredCandidate: WorkerEnvironmentCandidateRef;
    };

const directorySchema = z.string().refine(isAbsolute);
const sha256DigestSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const candidateRefSchema = z.strictObject({
  artifactId: ArtifactIdSchema,
  artifactVersion: z.literal(1),
  contentDigest: sha256DigestSchema,
});

/** Deterministic authored Artifact identity bound to the direct command lineage. */
export function workerEnvAuthoredArtifactId(
  workspaceId: string,
  threadId: string,
  requestId: string
): string {
  return deriveEntityId('ar', ['worker_environment_authored', workspaceId, threadId, requestId]);
}

/** Deterministic resolved Artifact identity bound only to its immutable authored candidate. */
export function workerEnvResolvedArtifactId(authored: WorkerEnvironmentCandidateRef): string {
  return deriveEntityId('ar', [
    'worker_environment_resolved',
    authored.artifactId,
    authored.artifactVersion,
    authored.contentDigest,
  ]);
}

/** Deterministic direct administration Turn identity for one preparation request. */
export function workerEnvPreparationTurnId(
  userId: string,
  threadId: string,
  requestId: string
): string {
  return deriveEntityId('tu', ['worker_environment', userId, threadId, requestId]);
}

/** Deterministic status Item identity for one preparation Turn. */
export function workerEnvPreparationStatusItemId(turnId: string): string {
  return deriveEntityId('it', ['worker_environment_prepare', turnId]);
}

/** Derives deterministic request-owned private activation Turn and status Item ids. */
export function workerEnvActivationTurnIdentity(
  userId: string,
  workspaceId: string,
  threadId: string,
  requestId: string
): { readonly itemId: string; readonly turnId: string } {
  const name = ['worker_environment_activation', userId, workspaceId, threadId, requestId];
  return {
    itemId: deriveEntityId('it', name),
    turnId: deriveEntityId('tu', name),
  };
}

/** Returns the deterministic result Artifact id for one private activation Turn. */
export function workerEnvActivationArtifactIdFromTurn(turnId: string): string {
  return deriveEntityId('ar', ['worker_environment_activation', turnId]);
}

/** Stable status content that proves the exact request owned an existing partial Turn. */
export function workerEnvActivationStatusSummary(
  request: ActivateWorkerEnvironmentRequest
): string {
  return `Worker environment activation request ${commandInputHash(request)}.`;
}

/** Sorts association revision facts deterministically by storageRef. */
export function canonicalWorkerEnvAffectedStorage(
  values: readonly WorkerEnvironmentAffectedStorage[]
): WorkerEnvironmentAffectedStorage[] {
  return values
    .map(({ expectedRevision, storageRef }) => ({ expectedRevision, storageRef }))
    .sort((left, right) => compareCodeUnits(left.storageRef, right.storageRef));
}

/** Compares baseline facts copied from authored candidate into resolved candidate. */
export function sameWorkerEnvCandidateBaseline(
  authored: WorkerEnvironmentAuthoredCandidateArtifact,
  resolved: WorkerEnvironmentResolvedCandidateArtifact
): boolean {
  return (
    JSON.stringify({
      affectedStorage: resolved.affectedStorage,
      configuration: resolved.configuration,
      replaceNow: resolved.replaceNow,
      target: resolved.target,
    }) ===
    JSON.stringify({
      affectedStorage: authored.affectedStorage,
      configuration: authored.configuration,
      replaceNow: authored.replaceNow,
      target: authored.target,
    })
  );
}

/** Converts one stored immutable Artifact to its bounded public candidate identity. */
export function workerEnvCandidateRef(artifact: Artifact): WorkerEnvironmentCandidateRef {
  return { artifactId: artifact.id, artifactVersion: 1, contentDigest: artifact.contentDigest };
}

function refuseWorkerEnv(
  code: ApprovedStorageRefusalCode,
  check: string,
  stage: 'validate' | 'authorize' | 'load' | 'execute' = 'execute',
  options?: ErrorOptions
): never {
  throw new StorageOperationRefusalError(code, { owner: 'Execution', check, stage }, options);
}

function parseInput<T>(schema: z.ZodType<T>, payload: unknown, check: string): T {
  const parsed = schema.safeParse(payload);
  if (!parsed.success) refuseWorkerEnv('invalid_request', check, 'validate');
  return parsed.data;
}

function readCoreUserRow(
  coreTx: StorageReadTx | undefined,
  userId: string
): { readonly status: string; readonly personalWorkspaceId: string | null } | null {
  if (!coreTx) refuseWorkerEnv('recovery_required', 'core-view-missing', 'authorize');
  return (
    coreTx.get<{ readonly status: string; readonly personalWorkspaceId: string | null }>(
      'SELECT status, personal_workspace_id AS personalWorkspaceId FROM users WHERE id = ?',
      userId
    ) ?? null
  );
}

function authorizePersonalAdmin(
  ctx: StorageReadContext,
  workspaceId: string,
  caller: StorageCaller
): StorageAuthorityDecision<Extract<StorageCaller, { readonly kind: 'user' }>> {
  if (caller.kind !== 'user' || !caller.isDeploymentAdministrator) {
    return { allowed: false, refusal: 'deployment_admin_required' };
  }
  const user = readCoreUserRow(ctx.coreTx, caller.userId);
  if (!user || user.status !== 'active') {
    return { allowed: false, refusal: 'deployment_admin_required' };
  }
  if (user.personalWorkspaceId !== workspaceId) {
    return { allowed: false, refusal: 'not_found' };
  }
  const membership = authorizeWorkspaceCaller(ctx, workspaceId, caller);
  if (!membership.allowed) return membership;
  return { allowed: true, grant: caller };
}

function authorizeCorePersonalUser(
  ctx: StorageReadContext,
  workspaceId: string,
  userId: string,
  caller: StorageCaller
): StorageAuthorityDecision<StorageCaller> {
  if (caller.kind !== 'core') return { allowed: false, refusal: 'forbidden' };
  const user = readCoreUserRow(ctx.coreTx, userId);
  if (!user || user.status !== 'active' || user.personalWorkspaceId !== workspaceId) {
    return { allowed: false, refusal: 'recovery_required' };
  }
  return { allowed: true, grant: CORE_CALLER };
}

function requireAdminThread(
  tx: StorageReadTx,
  workspaceId: string,
  threadId: string,
  caller: StorageCaller
) {
  const owner = { kind: 'workspace' as const, workspaceId };
  const row = readThreadRow(tx, owner, threadId);
  if (
    !row ||
    row.thread.entryPath !== 'administration' ||
    !mayReadThreadRecord(row.thread, caller)
  ) {
    refuseWorkerEnv('not_found', 'administration-thread', 'load');
  }
  return row;
}

function parseJsonObject(body: string, check: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch (error) {
    refuseWorkerEnv('candidate_conflict', check, 'load', { cause: error });
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    refuseWorkerEnv('candidate_conflict', check, 'load');
  }
  return value as Record<string, unknown>;
}

function requireCandidateArtifactInTx(
  tx: StorageReadTx,
  request: { readonly workspaceId: string; readonly workspaceRoot: string },
  ref: WorkerEnvironmentCandidateRef,
  check: string
): Artifact & { readonly origin: Extract<Artifact['origin'], { readonly kind: 'turn-output' }> } {
  const version = readArtifactVersion(
    { tx, workspaceId: request.workspaceId, workspaceRoot: request.workspaceRoot },
    ref.artifactId,
    1
  );
  if (!version) refuseWorkerEnv('not_found', check, 'load');
  const { artifact } = version;
  if (
    artifact.version !== ref.artifactVersion ||
    artifact.contentDigest !== ref.contentDigest ||
    artifact.status !== 'ready' ||
    artifact.kind !== 'report' ||
    artifact.content.format !== 'json' ||
    artifact.contentDigest !== contentDigestOf(artifact.content.body) ||
    artifact.origin.kind !== 'turn-output'
  ) {
    refuseWorkerEnv('candidate_conflict', check, 'load');
  }
  return artifact as Artifact & {
    readonly origin: Extract<Artifact['origin'], { readonly kind: 'turn-output' }>;
  };
}

function readCandidatePairInTx(
  tx: StorageReadTx,
  request: {
    readonly workspaceId: string;
    readonly workspaceRoot: string;
    readonly caller: StorageCaller;
  },
  resolvedRef: WorkerEnvironmentCandidateRef
): StoredWorkerEnvironmentCandidatePair {
  const resolvedArtifact = requireCandidateArtifactInTx(tx, request, resolvedRef, 'resolved-ref');
  requireAdminThread(tx, request.workspaceId, resolvedArtifact.origin.threadId, request.caller);
  const resolvedJson = parseJsonObject(resolvedArtifact.content.body, 'resolved-body');
  const authoredRefParsed = candidateRefSchema.safeParse(resolvedJson.authoredCandidate);
  if (!authoredRefParsed.success) {
    refuseWorkerEnv('candidate_conflict', 'resolved-authored-ref', 'load');
  }
  if (resolvedArtifact.id !== workerEnvResolvedArtifactId(authoredRefParsed.data)) {
    refuseWorkerEnv('candidate_conflict', 'resolved-id-mismatch', 'load');
  }
  const authoredArtifact = requireCandidateArtifactInTx(
    tx,
    request,
    authoredRefParsed.data,
    'authored-ref'
  );
  requireAdminThread(tx, request.workspaceId, authoredArtifact.origin.threadId, request.caller);
  parseJsonObject(authoredArtifact.content.body, 'authored-body');
  return {
    authoredBody: authoredArtifact.content.body,
    authoredCandidate: workerEnvCandidateRef(authoredArtifact),
    resolvedBody: resolvedArtifact.content.body,
    resolvedCandidate: workerEnvCandidateRef(resolvedArtifact),
    resolvedCreatedAt: resolvedArtifact.createdAt,
    threadId: resolvedArtifact.origin.threadId,
    workspaceId: request.workspaceId,
  };
}

interface StoredReceiptRow {
  readonly inputHash: string;
  readonly responseKind: string;
  readonly responseId: string;
  readonly expiresAt: string | null;
}

function readIdempotencyReceipt(
  tx: StorageReadTx,
  commandName: string,
  requestId: string,
  scope: Readonly<Record<string, unknown>>
): StoredReceiptRow | null {
  const requestKey = storageIdempotencyKey(commandName, requestId, scope);
  return (
    tx.get<StoredReceiptRow>(
      `SELECT input_hash AS inputHash, response_kind AS responseKind,
              response_id AS responseId, expires_at AS expiresAt
       FROM idempotency_requests
       WHERE request_key = ?`,
      requestKey
    ) ?? null
  );
}

function isReceiptLive(row: StoredReceiptRow, nowMs: number): boolean {
  if (row.expiresAt === null) return true;
  const expiresMs = Date.parse(row.expiresAt);
  return Number.isFinite(expiresMs) && expiresMs > nowMs;
}

function readAllTurnItems(
  tx: StorageReadTx,
  owner: { readonly kind: 'workspace'; readonly workspaceId: string },
  contentRoot: string,
  turnId: string
): Item[] {
  const result: Item[] = [];
  let after = 0;
  for (;;) {
    const page = listTurnItems(tx, owner, turnId, after);
    for (const entry of page.items) {
      if ('value' in entry) {
        result.push(entry.value);
      } else {
        const ref = entry.file.content.reference;
        if ('representation' in ref) continue;
        const body = readFileSync(join(contentRoot, ref.locator.path), 'utf8');
        result.push(decodeItemBody(owner, body, entry.file));
      }
    }
    if (page.next === null) break;
    after = page.next;
  }
  return result;
}

function findDirectPreparationSource(
  tx: StorageReadTx,
  request: {
    readonly workspaceId: string;
    readonly workspaceRoot: string;
    readonly contentRoot: string;
  },
  turnRow: NonNullable<ReturnType<typeof readTurnRow>>
): {
  readonly requestId: string;
  readonly authoredArtifact: Artifact & {
    readonly origin: Extract<Artifact['origin'], { readonly kind: 'turn-output' }>;
  };
  readonly items: readonly Item[];
} | null {
  const { turn } = turnRow;
  if (turn.triggerActor.kind !== 'user' || turn.agentId !== null) return null;
  const owner = { kind: 'workspace' as const, workspaceId: request.workspaceId };
  const items = readAllTurnItems(tx, owner, request.contentRoot, turn.id);
  for (const item of items) {
    if (item.type !== 'artifact-reference' || item.artifactVersion !== 1) continue;
    const requestId = item.lastMutationRequestId;
    if (!requestId) continue;
    if (
      turn.id !== workerEnvPreparationTurnId(turn.triggerActor.id, turn.threadId, requestId) ||
      item.artifactId !== workerEnvAuthoredArtifactId(request.workspaceId, turn.threadId, requestId)
    ) {
      continue;
    }
    const version = readArtifactVersion(
      { tx, workspaceId: request.workspaceId, workspaceRoot: request.workspaceRoot },
      item.artifactId,
      1
    );
    if (
      !version ||
      version.artifact.origin.kind !== 'turn-output' ||
      version.artifact.content.format !== 'json' ||
      version.artifact.contentDigest !== contentDigestOf(version.artifact.content.body)
    ) {
      refuseWorkerEnv('candidate_conflict', 'authored-missing', 'load');
    }
    const authoredArtifact = version.artifact as Artifact & {
      readonly origin: Extract<Artifact['origin'], { readonly kind: 'turn-output' }>;
    };
    if (
      authoredArtifact.origin.requestId !== requestId ||
      authoredArtifact.origin.turnId !== turn.id ||
      authoredArtifact.origin.threadId !== turn.threadId
    ) {
      refuseWorkerEnv('candidate_conflict', 'authored-lineage', 'load');
    }
    parseJsonObject(authoredArtifact.content.body, 'authored-body');
    return { requestId, authoredArtifact, items };
  }
  return null;
}

function readActivationResultJsonInTx(
  tx: StorageReadTx,
  request: {
    readonly workspaceId: string;
    readonly workspaceRoot: string;
    readonly threadId: string;
    readonly userId: string;
    readonly requestId: string;
  },
  artifactId: string
): string {
  const identity = workerEnvActivationTurnIdentity(
    request.userId,
    request.workspaceId,
    request.threadId,
    request.requestId
  );
  if (artifactId !== workerEnvActivationArtifactIdFromTurn(identity.turnId)) {
    refuseWorkerEnv('recovery_required', 'activation-artifact-id', 'load');
  }
  const version = readArtifactVersion(
    { tx, workspaceId: request.workspaceId, workspaceRoot: request.workspaceRoot },
    artifactId,
    1
  );
  if (!version) refuseWorkerEnv('recovery_required', 'activation-artifact-missing', 'load');
  const { artifact } = version;
  if (
    artifact.version !== 1 ||
    artifact.kind !== 'report' ||
    artifact.status !== 'ready' ||
    artifact.content.format !== 'json' ||
    artifact.contentDigest !== contentDigestOf(artifact.content.body) ||
    artifact.lastMutationRequestId !== request.requestId ||
    artifact.origin.kind !== 'turn-output' ||
    artifact.workspaceId !== request.workspaceId ||
    artifact.threadId !== request.threadId ||
    artifact.turnId !== identity.turnId ||
    artifact.origin.threadId !== request.threadId ||
    artifact.origin.turnId !== identity.turnId ||
    artifact.origin.requestId !== request.requestId
  ) {
    refuseWorkerEnv('recovery_required', 'activation-artifact-lineage', 'load');
  }
  const turn = readTurnRow(
    tx,
    { kind: 'workspace', workspaceId: request.workspaceId },
    identity.turnId
  );
  if (!turn || turn.state !== 'Completed') {
    refuseWorkerEnv('recovery_required', 'activation-turn-incomplete', 'load');
  }
  parseJsonObject(artifact.content.body, 'activation-artifact-json');
  return artifact.content.body;
}

const CheckPrepareInputSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  caller: z.unknown().transform(parseStorageCaller),
  workspaceRoot: directorySchema,
  contentRoot: directorySchema,
  threadId: ThreadIdSchema,
  requestId: RequestIdSchema,
  semanticInput: z.record(z.string(), z.unknown()),
});
type CheckPrepareInput = z.output<typeof CheckPrepareInputSchema>;

const AcceptPrepareInputSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  caller: z.unknown().transform(parseStorageCaller),
  workspaceRoot: directorySchema,
  contentRoot: directorySchema,
  threadId: ThreadIdSchema,
  requestId: RequestIdSchema,
  targetAgentId: z.string().min(1),
  authoredBodyJson: z.string().min(2),
  semanticInput: z.record(z.string(), z.unknown()),
});
type AcceptPrepareInput = z.output<typeof AcceptPrepareInputSchema>;

const CompletePrepareInputSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  caller: z.unknown().transform(parseStorageCaller),
  workspaceRoot: directorySchema,
  contentRoot: directorySchema,
  userId: UserIdSchema,
  threadId: ThreadIdSchema,
  turnId: TurnIdSchema,
  requestId: RequestIdSchema,
  targetAgentId: z.string().min(1),
  authoredCandidate: candidateRefSchema,
  resolvedBodyJson: z.string().min(2),
});
type CompletePrepareInput = z.output<typeof CompletePrepareInputSchema>;

const FailPrepareInputSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  caller: z.unknown().transform(parseStorageCaller),
  workspaceRoot: directorySchema,
  contentRoot: directorySchema,
  userId: UserIdSchema,
  threadId: ThreadIdSchema,
  turnId: TurnIdSchema,
  authoredCandidate: candidateRefSchema,
  error: z.strictObject({
    code: z.enum(['recovery_required', 'worker_release_incompatible', 'effect_failed']),
    message: z.string().min(1),
  }),
});
type FailPrepareInput = z.output<typeof FailPrepareInputSchema>;

const ReadPreparationInputSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  caller: z.unknown().transform(parseStorageCaller),
  workspaceRoot: directorySchema,
  contentRoot: directorySchema,
  threadId: ThreadIdSchema,
  turnId: TurnIdSchema,
});
type ReadPreparationInput = z.output<typeof ReadPreparationInputSchema>;

const ListPendingPreparationsInputSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  caller: z.unknown().transform(parseStorageCaller),
  workspaceRoot: directorySchema,
  contentRoot: directorySchema,
});

const ReadCandidatePairInputSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  caller: z.unknown().transform(parseStorageCaller),
  workspaceRoot: directorySchema,
  resolvedCandidate: candidateRefSchema,
});

const ReadAuthoredForRecoveryInputSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  caller: z.unknown().transform(parseStorageCaller),
  workspaceRoot: directorySchema,
  contentRoot: directorySchema,
  administrationThreadId: ThreadIdSchema,
  requestId: RequestIdSchema,
  recoverFrom: candidateRefSchema,
  semanticInput: z.record(z.string(), z.unknown()),
});

const RecoverPrepareInputSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  caller: z.unknown().transform(parseStorageCaller),
  workspaceRoot: directorySchema,
  contentRoot: directorySchema,
  administrationThreadId: ThreadIdSchema,
  requestId: RequestIdSchema,
  targetAgentId: z.string().min(1),
  authoredCandidate: candidateRefSchema,
  authoredRequestId: RequestIdSchema,
  resolvedBodyJson: z.string().min(2),
  semanticInput: z.record(z.string(), z.unknown()),
});
type RecoverPrepareInput = z.output<typeof RecoverPrepareInputSchema>;

const CheckActivateInputSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  caller: z.unknown().transform(parseStorageCaller),
  workspaceRoot: directorySchema,
  contentRoot: directorySchema,
  threadId: ThreadIdSchema,
  requestId: RequestIdSchema,
  statusSummary: z.string().min(1),
  semanticInput: z.record(z.string(), z.unknown()),
});

const StartActivateInputSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  caller: z.unknown().transform(parseStorageCaller),
  workspaceRoot: directorySchema,
  contentRoot: directorySchema,
  threadId: ThreadIdSchema,
  requestId: RequestIdSchema,
  statusSummary: z.string().min(1),
});
type StartActivateInput = z.output<typeof StartActivateInputSchema>;

const FinishActivateInputSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  caller: z.unknown().transform(parseStorageCaller),
  workspaceRoot: directorySchema,
  contentRoot: directorySchema,
  threadId: ThreadIdSchema,
  requestId: RequestIdSchema,
  responseBodyJson: z.string().min(2),
  semanticInput: z.record(z.string(), z.unknown()),
});
type FinishActivateInput = z.output<typeof FinishActivateInputSchema>;

const ReadAudienceAndWorkInputSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  caller: z.unknown().transform(parseStorageCaller),
  threadIds: z.array(ThreadIdSchema).max(512),
  turnIds: z.array(TurnIdSchema).max(512),
});

const CheckPurgeReceiptInputSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  caller: z.unknown().transform(parseStorageCaller),
  storageRef: z.string().min(1),
  requestId: RequestIdSchema,
  semanticInput: z.record(z.string(), z.unknown()),
});

const RecordPurgeReceiptInputSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  caller: z.unknown().transform(parseStorageCaller),
  storageRef: z.string().min(1),
  requestId: RequestIdSchema,
  semanticInput: z.record(z.string(), z.unknown()),
});
type RecordPurgeReceiptInput = z.output<typeof RecordPurgeReceiptInputSchema>;

function classifyEarlierPrepare(
  tx: StorageReadTx,
  input: {
    readonly workspaceId: string;
    readonly workspaceRoot: string;
    readonly threadId: string;
    readonly requestId: string;
    readonly semanticInput: Readonly<Record<string, unknown>>;
  },
  userId: string
): EarlierRequest | undefined {
  const turnId = workerEnvPreparationTurnId(userId, input.threadId, input.requestId);
  const authoredId = workerEnvAuthoredArtifactId(
    input.workspaceId,
    input.threadId,
    input.requestId
  );
  const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
  const turn = readTurnRow(tx, owner, turnId);
  const authored = readArtifactVersion(
    { tx, workspaceId: input.workspaceId, workspaceRoot: input.workspaceRoot },
    authoredId,
    1
  );
  if (!turn && !authored) return undefined;
  if (
    !turn ||
    !authored ||
    authored.artifact.origin.kind !== 'turn-output' ||
    authored.artifact.origin.requestId !== input.requestId ||
    authored.artifact.origin.turnId !== turnId ||
    authored.artifact.origin.threadId !== input.threadId ||
    authored.artifact.content.format !== 'json'
  ) {
    refuseWorkerEnv('recovery_required', 'prepare-earlier-lineage', 'load');
  }
  const stored = parseJsonObject(authored.artifact.content.body, 'prepare-earlier-body');
  const storedComparison = sha256CanonicalJson({
    configuration: stored.configuration,
    declaration: stored.declaration,
    replaceNow: stored.replaceNow,
    target: stored.target,
  });
  const incomingComparison = sha256CanonicalJson({
    configuration: input.semanticInput.configuration,
    declaration: input.semanticInput.declaration,
    replaceNow: input.semanticInput.replaceNow,
    target: input.semanticInput.target,
  });
  return storedComparison === incomingComparison ? { repeats: authoredId } : 'key-used';
}

function classifyEarlierRecover(
  tx: StorageReadTx,
  input: {
    readonly workspaceId: string;
    readonly workspaceRoot: string;
    readonly contentRoot: string;
    readonly administrationThreadId: string;
    readonly requestId: string;
    readonly resolvedId: string;
  },
  userId: string
): EarlierRequest | undefined {
  const turnId = workerEnvPreparationTurnId(userId, input.administrationThreadId, input.requestId);
  const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
  const turn = readTurnRow(tx, owner, turnId);
  if (!turn) return undefined;
  if (turn.state !== 'Completed') {
    refuseWorkerEnv('recovery_required', 'recover-earlier-incomplete', 'load');
  }
  const items = readAllTurnItems(tx, owner, input.contentRoot, turnId);
  const ref = items.find(
    (item) => item.type === 'artifact-reference' && item.artifactVersion === 1
  );
  if (!ref || ref.type !== 'artifact-reference') {
    refuseWorkerEnv('recovery_required', 'recover-earlier-missing-ref', 'load');
  }
  if (ref.artifactId !== input.resolvedId) return 'key-used';
  const version = readArtifactVersion(
    { tx, workspaceId: input.workspaceId, workspaceRoot: input.workspaceRoot },
    input.resolvedId,
    1
  );
  if (!version) refuseWorkerEnv('recovery_required', 'recover-earlier-missing-artifact', 'load');
  return { repeats: input.resolvedId };
}

function acceptPrepareTurnId(input: AcceptPrepareInput): string {
  if (input.caller.kind !== 'user') {
    refuseWorkerEnv('deployment_admin_required', 'caller', 'authorize');
  }
  return workerEnvPreparationTurnId(input.caller.userId, input.threadId, input.requestId);
}

function acceptPrepareAuthoredId(input: AcceptPrepareInput): string {
  return workerEnvAuthoredArtifactId(input.workspaceId, input.threadId, input.requestId);
}

/** Sealed History-owned Workspace storage operations for Worker environments. */
export const workerEnvironmentHistoryStorageOperations = defineOwnerStorageOperations('History', {
  checkPrepare: {
    kind: 'read',
    op: 'history.worker-env.check-prepare',
    families: ['workspace'],
    readsCore: true,
    validateInput: (payload: unknown): CheckPrepareInput =>
      parseInput(CheckPrepareInputSchema, payload, 'check-prepare-input'),
    bindSubject: (input: CheckPrepareInput) => `workspace:${input.workspaceId}`,
    authorize: (ctx, input: CheckPrepareInput) =>
      authorizePersonalAdmin(ctx, input.workspaceId, input.caller),
    validateOutput: (value: unknown) =>
      value as
        | { readonly status: 'replayed'; readonly accepted: WorkerEnvironmentAccepted }
        | { readonly status: 'ready' },
    handler: (ctx, input: CheckPrepareInput, grant) => {
      const caller = grant as Extract<StorageCaller, { readonly kind: 'user' }>;
      requireAdminThread(ctx.tx, input.workspaceId, input.threadId, caller);
      const scope = {
        actorId: caller.userId,
        workspaceId: input.workspaceId,
        threadId: input.threadId,
      };
      const receipt = readIdempotencyReceipt(
        ctx.tx,
        'worker_environment.prepare',
        input.requestId,
        scope
      );
      if (receipt && isReceiptLive(receipt, Date.now())) {
        if (receipt.inputHash !== sha256CanonicalJson(input.semanticInput)) {
          refuseWorkerEnv('idempotency_key_conflict', 'prepare-replay-input', 'load');
        }
        if (receipt.responseKind !== 'artifact') {
          refuseWorkerEnv('recovery_required', 'prepare-replay-kind', 'load');
        }
        const turnId = workerEnvPreparationTurnId(caller.userId, input.threadId, input.requestId);
        const expectedAuthoredId = workerEnvAuthoredArtifactId(
          input.workspaceId,
          input.threadId,
          input.requestId
        );
        if (receipt.responseId !== expectedAuthoredId) {
          refuseWorkerEnv('recovery_required', 'prepare-replay-artifact-id', 'load');
        }
        const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
        const turn = readTurnRow(ctx.tx, owner, turnId);
        const authored = readArtifactVersion(
          { tx: ctx.tx, workspaceId: input.workspaceId, workspaceRoot: input.workspaceRoot },
          expectedAuthoredId,
          1
        );
        if (
          !turn ||
          !authored ||
          authored.artifact.origin.kind !== 'turn-output' ||
          authored.artifact.origin.requestId !== input.requestId ||
          authored.artifact.origin.turnId !== turnId ||
          authored.artifact.origin.threadId !== input.threadId
        ) {
          refuseWorkerEnv('recovery_required', 'prepare-replay-lineage', 'load');
        }
        return {
          status: 'replayed' as const,
          accepted: { workspaceId: input.workspaceId, turnId },
        };
      }
      const earlier = classifyEarlierPrepare(ctx.tx, input, caller.userId);
      if (earlier === 'key-used') {
        refuseWorkerEnv('idempotency_key_conflict', 'prepare-earlier-conflict', 'load');
      }
      if (earlier) {
        const turnId = workerEnvPreparationTurnId(caller.userId, input.threadId, input.requestId);
        return {
          status: 'replayed' as const,
          accepted: { workspaceId: input.workspaceId, turnId },
        };
      }
      return { status: 'ready' as const };
    },
  },

  acceptPrepare: {
    kind: 'write',
    op: 'history.worker-env.accept-prepare',
    families: ['workspace'],
    readsCore: true,
    lifecycleObjects: ['Turn', 'Item'],
    validateInput: (payload: unknown): AcceptPrepareInput =>
      parseInput(AcceptPrepareInputSchema, payload, 'accept-prepare-input'),
    bindSubject: (input: AcceptPrepareInput) => `workspace:${input.workspaceId}`,
    authorize: (ctx, input: AcceptPrepareInput) =>
      authorizePersonalAdmin(ctx, input.workspaceId, input.caller),
    effects: (_ctx, input: AcceptPrepareInput): LifecycleEffect[] => {
      const turnId = acceptPrepareTurnId(input);
      const authoredId = acceptPrepareAuthoredId(input);
      return [
        { object: 'Turn', subjectKey: { id: turnId }, endsIn: ['Running'] },
        {
          object: 'Item',
          subjectKey: { id: workerEnvPreparationStatusItemId(turnId) },
          endsIn: ['Complete'],
        },
        {
          object: 'Item',
          subjectKey: { id: artifactReferenceItemId(authoredId, turnId) },
          endsIn: ['Complete'],
        },
      ];
    },
    validateOutput: (value: unknown) =>
      value as WorkerEnvironmentAccepted & { readonly authoredArtifactId: string },
    answer: {
      requested: (_ctx, input: AcceptPrepareInput) => acceptPrepareAuthoredId(input),
      key: (value: WorkerEnvironmentAccepted & { readonly authoredArtifactId: string }) =>
        value.authoredArtifactId,
      project: (
        tx: StorageReadTx,
        input: AcceptPrepareInput
      ): WorkerEnvironmentAccepted & { readonly authoredArtifactId: string } => {
        const turnId = acceptPrepareTurnId(input);
        const authoredId = acceptPrepareAuthoredId(input);
        requireAdminThread(tx, input.workspaceId, input.threadId, input.caller);
        const turn = readTurnRow(tx, { kind: 'workspace', workspaceId: input.workspaceId }, turnId);
        const authored = readArtifactVersion(
          { tx, workspaceId: input.workspaceId, workspaceRoot: input.workspaceRoot },
          authoredId,
          1
        );
        if (!turn || !authored || authored.artifact.origin.kind !== 'turn-output') {
          refuseWorkerEnv('recovery_required', 'accept-prepare-project', 'execute');
        }
        return { workspaceId: input.workspaceId, turnId, authoredArtifactId: authoredId };
      },
    },
    receipt: {
      mode: 'required',
      commandName: 'worker_environment.prepare',
      keyFromInput: (input: AcceptPrepareInput) => {
        if (input.caller.kind !== 'user') {
          refuseWorkerEnv('deployment_admin_required', 'accept-prepare-receipt', 'authorize');
        }
        return {
          requestId: input.requestId,
          scope: {
            actorId: input.caller.userId,
            workspaceId: input.workspaceId,
            threadId: input.threadId,
          },
          semanticInput: input.semanticInput,
          responseKind: 'artifact',
          responseId: acceptPrepareAuthoredId(input),
        };
      },
      authorizeReplay: (ctx, input: AcceptPrepareInput) =>
        authorizePersonalAdmin(ctx, input.workspaceId, input.caller),
      checkPriorEffectOnMiss: (tx, input: AcceptPrepareInput) => {
        if (input.caller.kind !== 'user') return undefined;
        return classifyEarlierPrepare(tx, input, input.caller.userId);
      },
    },
    handler: (ctx, input: AcceptPrepareInput, grant): void => {
      const caller = grant as Extract<StorageCaller, { readonly kind: 'user' }>;
      const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
      const threadRow = requireAdminThread(ctx.tx, input.workspaceId, input.threadId, caller);
      const turnId = acceptPrepareTurnId(input);
      const authoredId = acceptPrepareAuthoredId(input);
      const writer: HistoryWriter = {
        tx: ctx.tx,
        owner,
        contentRoot: input.contentRoot,
        requestId: input.requestId,
        now: ctx.now,
      };
      const actor = { kind: 'user' as const, id: caller.userId };
      createTurn(writer, threadRow, {
        turn: {
          id: turnId,
          owner,
          threadId: input.threadId,
          triggerActor: actor,
          triggerSource: { kind: 'user-input', summary: null },
          error: null,
          agentId: null,
          agentProfileId: null,
          configVersion: null,
          startedAt: ctx.now,
          completedAt: null,
          durationMs: null,
        },
        preview: 'Prepare Worker environment',
        start: true,
        captureCoverage: null,
      });
      const authoredArtifact = createArtifact(
        ctx.tx,
        { workspaceId: input.workspaceId, caller, workspaceRoot: input.workspaceRoot },
        {
          artifactId: authoredId,
          kind: 'report',
          title: `Authored environment for ${input.targetAgentId}`,
          content: { format: 'json', body: input.authoredBodyJson },
          contentDigest: contentDigestOf(input.authoredBodyJson),
          origin: {
            kind: 'turn-output',
            threadId: input.threadId,
            turnId,
            requestId: input.requestId,
          },
          producer: actor,
        },
        ctx.now
      );
      const statusItem: Item = {
        id: workerEnvPreparationStatusItemId(turnId),
        owner,
        threadId: input.threadId,
        turnId,
        type: 'status',
        status: 'completed',
        level: 'info',
        title: 'Preparing Worker environment',
        summary: 'Worker environment preparation request received.',
        createdAt: ctx.now,
        completedAt: ctx.now,
      };
      const referenceItem = artifactReference(authoredArtifact, {
        owner,
        threadId: input.threadId,
        turnId,
        at: ctx.now,
      });
      putItems(writer, turnId, [statusItem, referenceItem]);
    },
  },

  completePrepare: {
    kind: 'write',
    op: 'history.worker-env.complete-prepare',
    families: ['workspace'],
    readsCore: true,
    lifecycleObjects: ['Turn', 'Item'],
    validateInput: (payload: unknown): CompletePrepareInput =>
      parseInput(CompletePrepareInputSchema, payload, 'complete-prepare-input'),
    bindSubject: (input: CompletePrepareInput) => `workspace:${input.workspaceId}`,
    authorize: (ctx, input: CompletePrepareInput) =>
      authorizeCorePersonalUser(ctx, input.workspaceId, input.userId, input.caller),
    effects: (ctx, input: CompletePrepareInput): LifecycleEffect[] => {
      const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
      const row = readTurnRow(ctx.tx, owner, input.turnId);
      if (!row) return [];
      const resolvedId = workerEnvResolvedArtifactId(input.authoredCandidate);
      if (isEndedTurn(row.state)) {
        return [
          { object: 'Turn', subjectKey: { id: input.turnId }, endsIn: [row.state], optional: true },
        ];
      }
      return [
        { object: 'Turn', subjectKey: { id: input.turnId }, endsIn: ['Completed'] },
        {
          object: 'Item',
          subjectKey: { id: artifactReferenceItemId(resolvedId, input.turnId) },
          endsIn: ['Complete'],
        },
      ];
    },
    validateOutput: (value: unknown) =>
      value as {
        readonly resolvedCandidate: WorkerEnvironmentCandidateRef;
        readonly resolvedCreatedAt: string;
        readonly resolvedBodyJson: string;
      },
    answer: {
      requested: (_ctx, input: CompletePrepareInput) =>
        workerEnvResolvedArtifactId(input.authoredCandidate),
      key: (value: { readonly resolvedCandidate: WorkerEnvironmentCandidateRef }) =>
        value.resolvedCandidate.artifactId,
      project: (tx: StorageReadTx, input: CompletePrepareInput) => {
        const resolvedId = workerEnvResolvedArtifactId(input.authoredCandidate);
        const resolvedVersion = readArtifactVersion(
          { tx, workspaceId: input.workspaceId, workspaceRoot: input.workspaceRoot },
          resolvedId,
          1
        );
        if (!resolvedVersion || resolvedVersion.artifact.content.format !== 'json') {
          refuseWorkerEnv('recovery_required', 'complete-prepare-project', 'execute');
        }
        return {
          resolvedCandidate: workerEnvCandidateRef(resolvedVersion.artifact),
          resolvedCreatedAt: resolvedVersion.artifact.createdAt,
          resolvedBodyJson: resolvedVersion.artifact.content.body,
        };
      },
    },
    receipt: { mode: 'none' },
    handler: (ctx, input: CompletePrepareInput): void => {
      const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
      const row = readTurnRow(ctx.tx, owner, input.turnId);
      if (
        !row ||
        row.turn.threadId !== input.threadId ||
        row.turn.triggerActor.kind !== 'user' ||
        row.turn.triggerActor.id !== input.userId ||
        row.turn.agentId !== null
      ) {
        refuseWorkerEnv('recovery_required', 'complete-prepare-turn', 'execute');
      }
      const resolvedId = workerEnvResolvedArtifactId(input.authoredCandidate);
      const existing = readArtifactVersion(
        { tx: ctx.tx, workspaceId: input.workspaceId, workspaceRoot: input.workspaceRoot },
        resolvedId,
        1
      );
      if (row.state === 'Completed') {
        if (!existing) refuseWorkerEnv('recovery_required', 'complete-prepare-replay', 'execute');
        return;
      }
      if (row.state !== 'Running') {
        refuseWorkerEnv('conflict', 'complete-prepare-not-running', 'execute');
      }
      const resolvedArtifact =
        existing?.artifact ??
        createArtifact(
          ctx.tx,
          {
            workspaceId: input.workspaceId,
            caller: CORE_CALLER,
            workspaceRoot: input.workspaceRoot,
          },
          {
            artifactId: resolvedId,
            kind: 'report',
            title: `Resolved environment for ${input.targetAgentId}`,
            content: { format: 'json', body: input.resolvedBodyJson },
            contentDigest: contentDigestOf(input.resolvedBodyJson),
            origin: {
              kind: 'turn-output',
              threadId: input.threadId,
              turnId: input.turnId,
              requestId: input.requestId,
            },
            producer: { kind: 'user', id: input.userId },
          },
          ctx.now
        );
      const writer: HistoryWriter = {
        tx: ctx.tx,
        owner,
        contentRoot: input.contentRoot,
        requestId: input.requestId,
        now: ctx.now,
      };
      const referenceItem = artifactReference(resolvedArtifact, {
        owner,
        threadId: input.threadId,
        turnId: input.turnId,
        at: resolvedArtifact.createdAt,
      });
      endTurn(writer, input.turnId, {
        outcome: 'completed',
        completedAt: resolvedArtifact.createdAt,
        items: [referenceItem],
      });
    },
  },

  failPrepare: {
    kind: 'write',
    op: 'history.worker-env.fail-prepare',
    families: ['workspace'],
    lifecycleObjects: ['Turn', 'Item'],
    validateInput: (payload: unknown): FailPrepareInput =>
      parseInput(FailPrepareInputSchema, payload, 'fail-prepare-input'),
    bindSubject: (input: FailPrepareInput) => `workspace:${input.workspaceId}`,
    authorize: (_ctx, input: FailPrepareInput): StorageAuthorityDecision<StorageCaller> =>
      input.caller.kind === 'core'
        ? { allowed: true, grant: CORE_CALLER }
        : { allowed: false, refusal: 'forbidden' },
    effects: (ctx, input: FailPrepareInput): LifecycleEffect[] => {
      const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
      const row = readTurnRow(ctx.tx, owner, input.turnId);
      if (!row || isEndedTurn(row.state)) {
        return row
          ? [
              {
                object: 'Turn',
                subjectKey: { id: input.turnId },
                endsIn: [row.state],
                optional: true,
              },
            ]
          : [];
      }
      const resolvedId = workerEnvResolvedArtifactId(input.authoredCandidate);
      const existing = readArtifactVersion(
        { tx: ctx.tx, workspaceId: input.workspaceId, workspaceRoot: input.workspaceRoot },
        resolvedId,
        1
      );
      if (existing) {
        return [
          { object: 'Turn', subjectKey: { id: input.turnId }, endsIn: ['Completed'] },
          {
            object: 'Item',
            subjectKey: { id: artifactReferenceItemId(resolvedId, input.turnId) },
            endsIn: ['Complete'],
          },
        ];
      }
      const reader: HistoryReader = { tx: ctx.tx, owner, contentRoot: input.contentRoot };
      return endTurnEffects(reader, input.turnId, { outcome: 'failed', error: input.error });
    },
    validateOutput: (value: unknown) =>
      value as { readonly turnId: string; readonly status: string },
    answer: {
      requested: (_ctx, input: FailPrepareInput) => input.turnId,
      key: (value: { readonly turnId: string }) => value.turnId,
      project: (tx: StorageReadTx, input: FailPrepareInput) => {
        const row = readTurnRow(
          tx,
          { kind: 'workspace', workspaceId: input.workspaceId },
          input.turnId
        );
        return { turnId: input.turnId, status: row?.turn.status ?? 'missing' };
      },
    },
    receipt: { mode: 'none' },
    handler: (ctx, input: FailPrepareInput): void => {
      const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
      const row = readTurnRow(ctx.tx, owner, input.turnId);
      if (!row || row.state !== 'Running') return;
      const writer: HistoryWriter = {
        tx: ctx.tx,
        owner,
        contentRoot: input.contentRoot,
        requestId: null,
        now: ctx.now,
      };
      const resolvedId = workerEnvResolvedArtifactId(input.authoredCandidate);
      const existing = readArtifactVersion(
        { tx: ctx.tx, workspaceId: input.workspaceId, workspaceRoot: input.workspaceRoot },
        resolvedId,
        1
      );
      if (existing) {
        const referenceItem = artifactReference(existing.artifact, {
          owner,
          threadId: input.threadId,
          turnId: input.turnId,
          at: existing.artifact.createdAt,
        });
        endTurn(writer, input.turnId, {
          outcome: 'completed',
          completedAt: existing.artifact.createdAt,
          items: [referenceItem],
        });
        return;
      }
      endTurn(writer, input.turnId, {
        outcome: 'failed',
        completedAt: ctx.now,
        error: input.error,
      });
    },
  },

  readPreparation: {
    kind: 'read',
    op: 'history.worker-env.read-preparation',
    families: ['workspace'],
    readsCore: true,
    validateInput: (payload: unknown): ReadPreparationInput =>
      parseInput(ReadPreparationInputSchema, payload, 'read-preparation-input'),
    bindSubject: (input: ReadPreparationInput) => `workspace:${input.workspaceId}`,
    authorize: (ctx, input: ReadPreparationInput) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    validateOutput: (value: unknown) => value as RawObservedWorkerEnvironmentPreparation | null,
    handler: (ctx, input: ReadPreparationInput): RawObservedWorkerEnvironmentPreparation | null => {
      const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
      const turnRow = readTurnRow(ctx.tx, owner, input.turnId);
      if (!turnRow || turnRow.turn.threadId !== input.threadId) return null;
      const source = findDirectPreparationSource(ctx.tx, input, turnRow);
      if (!source) return null;
      const adminDecision = authorizePersonalAdmin(ctx, input.workspaceId, input.caller);
      if (!adminDecision.allowed) {
        refuseWorkerEnv(adminDecision.refusal, 'read-preparation-admin', 'authorize');
      }
      const caller = adminDecision.grant;
      if (turnRow.turn.triggerActor.id !== caller.userId) {
        refuseWorkerEnv('not_found', 'read-preparation-owner', 'authorize');
      }
      requireAdminThread(ctx.tx, input.workspaceId, input.threadId, caller);
      const authoredRef = workerEnvCandidateRef(source.authoredArtifact);
      const resolvedId = workerEnvResolvedArtifactId(authoredRef);
      const hasResolvedArtifact = source.items.some(
        (item) =>
          item.type === 'artifact-reference' &&
          item.artifactId === resolvedId &&
          item.artifactVersion === 1
      );
      if (!isSealedTurnTerminal(turnRow.turn.status)) {
        return {
          state: 'pending',
          resume: {
            workspaceId: input.workspaceId,
            threadId: input.threadId,
            turnId: input.turnId,
            userId: caller.userId,
            requestId: source.requestId,
            authoredCandidate: authoredRef,
            authoredBodyJson:
              source.authoredArtifact.content.format === 'json'
                ? source.authoredArtifact.content.body
                : '',
            hasResolvedArtifact,
          },
        };
      }
      if (turnRow.turn.status === 'completed' && hasResolvedArtifact) {
        const resolvedVersion = readArtifactVersion(
          { tx: ctx.tx, workspaceId: input.workspaceId, workspaceRoot: input.workspaceRoot },
          resolvedId,
          1
        );
        if (resolvedVersion && resolvedVersion.artifact.origin.kind === 'turn-output') {
          const { artifact: resolvedArtifact } = resolvedVersion;
          if (
            resolvedArtifact.origin.requestId !== source.requestId ||
            resolvedArtifact.origin.turnId !== turnRow.turn.id ||
            resolvedArtifact.origin.threadId !== turnRow.turn.threadId
          ) {
            refuseWorkerEnv('candidate_conflict', 'read-preparation-resolved-origin', 'load');
          }
          const pair = readCandidatePairInTx(
            ctx.tx,
            { workspaceId: input.workspaceId, workspaceRoot: input.workspaceRoot, caller },
            workerEnvCandidateRef(resolvedArtifact)
          );
          return { state: 'resolved', requestId: source.requestId, pair };
        }
      }
      if (turnRow.turn.status === 'failed' && turnRow.turn.error?.code !== 'recovery_required') {
        return { state: 'failed' };
      }
      return { state: 'recovery-required', authoredCandidate: authoredRef };
    },
  },

  listPendingPreparations: {
    kind: 'read',
    op: 'history.worker-env.list-pending-preparations',
    families: ['workspace'],
    readsCore: true,
    validateInput: (payload: unknown) =>
      parseInput(ListPendingPreparationsInputSchema, payload, 'list-pending-input'),
    bindSubject: (input: z.output<typeof ListPendingPreparationsInputSchema>) =>
      `workspace:${input.workspaceId}`,
    authorize: (_ctx, input): StorageAuthorityDecision<StorageCaller> =>
      input.caller.kind === 'core'
        ? { allowed: true, grant: CORE_CALLER }
        : { allowed: false, refusal: 'forbidden' },
    validateOutput: (value: unknown) => value as PendingWorkerEnvironmentPreparation[],
    handler: (ctx, input): PendingWorkerEnvironmentPreparation[] => {
      const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
      const unfinished = listUnfinishedTurnRows(ctx.tx, owner);
      const result: PendingWorkerEnvironmentPreparation[] = [];
      for (const turnRow of unfinished) {
        if (turnRow.state !== 'Running') continue;
        let source: ReturnType<typeof findDirectPreparationSource>;
        try {
          source = findDirectPreparationSource(ctx.tx, input, turnRow);
        } catch {
          continue;
        }
        if (!source) continue;
        if (turnRow.turn.triggerActor.kind !== 'user') continue;
        const userId = turnRow.turn.triggerActor.id;
        const user = readCoreUserRow(ctx.coreTx, userId);
        if (!user || user.personalWorkspaceId !== input.workspaceId) continue;
        const authoredRef = workerEnvCandidateRef(source.authoredArtifact);
        const resolvedId = workerEnvResolvedArtifactId(authoredRef);
        const hasResolvedArtifact =
          source.items.some(
            (item) =>
              item.type === 'artifact-reference' &&
              item.artifactId === resolvedId &&
              item.artifactVersion === 1
          ) || currentArtifactVersion(ctx.tx, resolvedId) !== null;
        result.push({
          workspaceId: input.workspaceId,
          threadId: turnRow.turn.threadId,
          turnId: turnRow.turn.id,
          userId,
          requestId: source.requestId,
          authoredCandidate: authoredRef,
          authoredBodyJson:
            source.authoredArtifact.content.format === 'json'
              ? source.authoredArtifact.content.body
              : '',
          hasResolvedArtifact,
        });
      }
      return result;
    },
  },

  readCandidatePair: {
    kind: 'read',
    op: 'history.worker-env.read-candidate-pair',
    families: ['workspace'],
    readsCore: true,
    validateInput: (payload: unknown) =>
      parseInput(ReadCandidatePairInputSchema, payload, 'read-candidate-pair-input'),
    bindSubject: (input: z.output<typeof ReadCandidatePairInputSchema>) =>
      `workspace:${input.workspaceId}`,
    authorize: (ctx, input) => authorizePersonalAdmin(ctx, input.workspaceId, input.caller),
    validateOutput: (value: unknown) => value as StoredWorkerEnvironmentCandidatePair,
    handler: (ctx, input, grant): StoredWorkerEnvironmentCandidatePair =>
      readCandidatePairInTx(
        ctx.tx,
        {
          workspaceId: input.workspaceId,
          workspaceRoot: input.workspaceRoot,
          caller: grant as StorageCaller,
        },
        input.resolvedCandidate
      ),
  },

  readAuthoredForRecovery: {
    kind: 'read',
    op: 'history.worker-env.read-authored-for-recovery',
    families: ['workspace'],
    readsCore: true,
    validateInput: (payload: unknown) =>
      parseInput(ReadAuthoredForRecoveryInputSchema, payload, 'read-authored-recovery-input'),
    bindSubject: (input: z.output<typeof ReadAuthoredForRecoveryInputSchema>) =>
      `workspace:${input.workspaceId}`,
    authorize: (ctx, input) => authorizePersonalAdmin(ctx, input.workspaceId, input.caller),
    validateOutput: (value: unknown) =>
      value as
        | { readonly status: 'replayed'; readonly pair: StoredWorkerEnvironmentCandidatePair }
        | {
            readonly status: 'existing-resolved';
            readonly pair: StoredWorkerEnvironmentCandidatePair;
          }
        | {
            readonly status: 'ready';
            readonly authoredBodyJson: string;
            readonly authoredCandidate: WorkerEnvironmentCandidateRef;
            readonly authoredRequestId: string;
            readonly sourceWasDirect: boolean;
          },
    handler: (ctx, input, grant) => {
      const caller = grant as Extract<StorageCaller, { readonly kind: 'user' }>;
      requireAdminThread(ctx.tx, input.workspaceId, input.administrationThreadId, caller);
      const scope = {
        actorId: caller.userId,
        workspaceId: input.workspaceId,
        threadId: input.administrationThreadId,
      };
      const receipt = readIdempotencyReceipt(
        ctx.tx,
        'worker_environment.recover',
        input.requestId,
        scope
      );
      if (receipt && isReceiptLive(receipt, Date.now())) {
        const expectedHash = sha256CanonicalJson(input.semanticInput);
        if (receipt.inputHash !== expectedHash) {
          refuseWorkerEnv('idempotency_key_conflict', 'recover-replay-input', 'load');
        }
        const resolvedVersion = readArtifactVersion(
          { tx: ctx.tx, workspaceId: input.workspaceId, workspaceRoot: input.workspaceRoot },
          receipt.responseId,
          1
        );
        if (!resolvedVersion) {
          refuseWorkerEnv('recovery_required', 'recover-replay-missing', 'load');
        }
        const pair = readCandidatePairInTx(
          ctx.tx,
          { workspaceId: input.workspaceId, workspaceRoot: input.workspaceRoot, caller },
          workerEnvCandidateRef(resolvedVersion.artifact)
        );
        return { status: 'replayed' as const, pair };
      }
      const earlierRecover = classifyEarlierRecover(
        ctx.tx,
        {
          workspaceId: input.workspaceId,
          workspaceRoot: input.workspaceRoot,
          contentRoot: input.contentRoot,
          administrationThreadId: input.administrationThreadId,
          requestId: input.requestId,
          resolvedId: workerEnvResolvedArtifactId(input.recoverFrom),
        },
        caller.userId
      );
      if (earlierRecover === 'key-used') {
        refuseWorkerEnv('idempotency_key_conflict', 'recover-earlier-conflict', 'load');
      }
      if (earlierRecover) {
        const resolvedVersion = readArtifactVersion(
          { tx: ctx.tx, workspaceId: input.workspaceId, workspaceRoot: input.workspaceRoot },
          earlierRecover.repeats,
          1
        );
        if (!resolvedVersion) {
          refuseWorkerEnv('recovery_required', 'recover-earlier-missing', 'load');
        }
        const pair = readCandidatePairInTx(
          ctx.tx,
          { workspaceId: input.workspaceId, workspaceRoot: input.workspaceRoot, caller },
          workerEnvCandidateRef(resolvedVersion.artifact)
        );
        return { status: 'replayed' as const, pair };
      }
      const authoredArtifact = requireCandidateArtifactInTx(
        ctx.tx,
        input,
        input.recoverFrom,
        'recover-authored'
      );
      requireAdminThread(ctx.tx, input.workspaceId, authoredArtifact.origin.threadId, caller);
      if (authoredArtifact.origin.requestId === input.requestId) {
        refuseWorkerEnv('invalid_request', 'recover-same-request-id', 'load');
      }
      const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
      const sourceTurn = readTurnRow(ctx.tx, owner, authoredArtifact.origin.turnId);
      if (!sourceTurn || sourceTurn.turn.threadId !== authoredArtifact.origin.threadId) {
        refuseWorkerEnv('not_found', 'recover-source-turn', 'load');
      }
      if (!isSealedTurnTerminal(sourceTurn.turn.status)) {
        refuseWorkerEnv('thread_busy', 'recover-source-turn-active', 'load');
      }
      const resolvedId = workerEnvResolvedArtifactId(input.recoverFrom);
      const existingResolved = readArtifactVersion(
        { tx: ctx.tx, workspaceId: input.workspaceId, workspaceRoot: input.workspaceRoot },
        resolvedId,
        1
      );
      if (existingResolved) {
        const pair = readCandidatePairInTx(
          ctx.tx,
          { workspaceId: input.workspaceId, workspaceRoot: input.workspaceRoot, caller },
          workerEnvCandidateRef(existingResolved.artifact)
        );
        return { status: 'existing-resolved' as const, pair };
      }
      const directSource = findDirectPreparationSource(ctx.tx, input, sourceTurn);
      return {
        status: 'ready' as const,
        authoredBodyJson:
          authoredArtifact.content.format === 'json' ? authoredArtifact.content.body : '',
        authoredCandidate: workerEnvCandidateRef(authoredArtifact),
        authoredRequestId: authoredArtifact.origin.requestId,
        sourceWasDirect: directSource !== null,
      };
    },
  },

  recoverPrepare: {
    kind: 'write',
    op: 'history.worker-env.recover-prepare',
    families: ['workspace'],
    readsCore: true,
    lifecycleObjects: ['Turn', 'Item'],
    validateInput: (payload: unknown): RecoverPrepareInput =>
      parseInput(RecoverPrepareInputSchema, payload, 'recover-prepare-input'),
    bindSubject: (input: RecoverPrepareInput) => `workspace:${input.workspaceId}`,
    authorize: (ctx, input: RecoverPrepareInput) =>
      authorizePersonalAdmin(ctx, input.workspaceId, input.caller),
    effects: (_ctx, input: RecoverPrepareInput): LifecycleEffect[] => {
      if (input.caller.kind !== 'user') return [];
      const turnId = workerEnvPreparationTurnId(
        input.caller.userId,
        input.administrationThreadId,
        input.requestId
      );
      const resolvedId = workerEnvResolvedArtifactId(input.authoredCandidate);
      return [
        { object: 'Turn', subjectKey: { id: turnId }, endsIn: ['Completed'] },
        {
          object: 'Item',
          subjectKey: { id: workerEnvPreparationStatusItemId(turnId) },
          endsIn: ['Complete'],
        },
        {
          object: 'Item',
          subjectKey: { id: artifactReferenceItemId(resolvedId, turnId) },
          endsIn: ['Complete'],
        },
      ];
    },
    validateOutput: (value: unknown) => value as StoredWorkerEnvironmentCandidatePair,
    answer: {
      requested: (_ctx, input: RecoverPrepareInput) =>
        workerEnvResolvedArtifactId(input.authoredCandidate),
      key: (value: StoredWorkerEnvironmentCandidatePair) => value.resolvedCandidate.artifactId,
      project: (
        tx: StorageReadTx,
        input: RecoverPrepareInput
      ): StoredWorkerEnvironmentCandidatePair => {
        const resolvedId = workerEnvResolvedArtifactId(input.authoredCandidate);
        const resolvedVersion = readArtifactVersion(
          { tx, workspaceId: input.workspaceId, workspaceRoot: input.workspaceRoot },
          resolvedId,
          1
        );
        if (!resolvedVersion) {
          refuseWorkerEnv('recovery_required', 'recover-prepare-project', 'execute');
        }
        return readCandidatePairInTx(
          tx,
          {
            workspaceId: input.workspaceId,
            workspaceRoot: input.workspaceRoot,
            caller: input.caller,
          },
          workerEnvCandidateRef(resolvedVersion.artifact)
        );
      },
    },
    receipt: {
      mode: 'required',
      commandName: 'worker_environment.recover',
      keyFromInput: (input: RecoverPrepareInput) => {
        if (input.caller.kind !== 'user') {
          refuseWorkerEnv('deployment_admin_required', 'recover-prepare-receipt', 'authorize');
        }
        return {
          requestId: input.requestId,
          scope: {
            actorId: input.caller.userId,
            workspaceId: input.workspaceId,
            threadId: input.administrationThreadId,
          },
          semanticInput: input.semanticInput,
          responseKind: 'artifact',
          responseId: workerEnvResolvedArtifactId(input.authoredCandidate),
        };
      },
      authorizeReplay: (ctx, input: RecoverPrepareInput) =>
        authorizePersonalAdmin(ctx, input.workspaceId, input.caller),
      checkPriorEffectOnMiss: (tx, input: RecoverPrepareInput) => {
        if (input.caller.kind !== 'user') return undefined;
        return classifyEarlierRecover(
          tx,
          {
            workspaceId: input.workspaceId,
            workspaceRoot: input.workspaceRoot,
            contentRoot: input.contentRoot,
            administrationThreadId: input.administrationThreadId,
            requestId: input.requestId,
            resolvedId: workerEnvResolvedArtifactId(input.authoredCandidate),
          },
          input.caller.userId
        );
      },
    },
    handler: (ctx, input: RecoverPrepareInput, grant): void => {
      const caller = grant as Extract<StorageCaller, { readonly kind: 'user' }>;
      const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
      const threadRow = requireAdminThread(
        ctx.tx,
        input.workspaceId,
        input.administrationThreadId,
        caller
      );
      const turnId = workerEnvPreparationTurnId(
        caller.userId,
        input.administrationThreadId,
        input.requestId
      );
      const resolvedId = workerEnvResolvedArtifactId(input.authoredCandidate);
      const actor = { kind: 'user' as const, id: caller.userId };
      const writer: HistoryWriter = {
        tx: ctx.tx,
        owner,
        contentRoot: input.contentRoot,
        requestId: input.requestId,
        now: ctx.now,
      };
      createTurn(writer, threadRow, {
        turn: {
          id: turnId,
          owner,
          threadId: input.administrationThreadId,
          triggerActor: actor,
          triggerSource: { kind: 'user-input', summary: null },
          error: null,
          agentId: null,
          agentProfileId: null,
          configVersion: null,
          startedAt: ctx.now,
          completedAt: null,
          durationMs: null,
        },
        preview: 'Prepare Worker environment',
        start: true,
        captureCoverage: null,
      });
      const existing = readArtifactVersion(
        { tx: ctx.tx, workspaceId: input.workspaceId, workspaceRoot: input.workspaceRoot },
        resolvedId,
        1
      );
      const resolvedArtifact =
        existing?.artifact ??
        createArtifact(
          ctx.tx,
          { workspaceId: input.workspaceId, caller, workspaceRoot: input.workspaceRoot },
          {
            artifactId: resolvedId,
            kind: 'report',
            title: `Resolved environment for ${input.targetAgentId}`,
            content: { format: 'json', body: input.resolvedBodyJson },
            contentDigest: contentDigestOf(input.resolvedBodyJson),
            origin: {
              kind: 'turn-output',
              threadId: input.administrationThreadId,
              turnId,
              requestId: input.requestId,
            },
            producer: actor,
          },
          ctx.now
        );
      const statusItem: Item = {
        id: workerEnvPreparationStatusItemId(turnId),
        causationId: input.authoredRequestId,
        owner,
        threadId: input.administrationThreadId,
        turnId,
        type: 'status',
        status: 'completed',
        level: 'info',
        title: 'Preparing Worker environment',
        summary: 'Worker environment preparation request received.',
        createdAt: ctx.now,
        completedAt: ctx.now,
      };
      const referenceItem = artifactReference(resolvedArtifact, {
        owner,
        threadId: input.administrationThreadId,
        turnId,
        at: resolvedArtifact.createdAt,
      });
      endTurn(writer, turnId, {
        outcome: 'completed',
        completedAt: resolvedArtifact.createdAt,
        items: [statusItem, referenceItem],
      });
    },
  },

  checkActivate: {
    kind: 'read',
    op: 'history.worker-env.check-activate',
    families: ['workspace'],
    readsCore: true,
    validateInput: (payload: unknown) =>
      parseInput(CheckActivateInputSchema, payload, 'check-activate-input'),
    bindSubject: (input: z.output<typeof CheckActivateInputSchema>) =>
      `workspace:${input.workspaceId}`,
    authorize: (ctx, input) => authorizePersonalAdmin(ctx, input.workspaceId, input.caller),
    validateOutput: (value: unknown) =>
      value as
        | { readonly status: 'replayed'; readonly responseBodyJson: string }
        | { readonly status: 'ready' },
    handler: (ctx, input, grant) => {
      const caller = grant as Extract<StorageCaller, { readonly kind: 'user' }>;
      requireAdminThread(ctx.tx, input.workspaceId, input.threadId, caller);
      const scope = {
        actorId: caller.userId,
        workspaceId: input.workspaceId,
        threadId: input.threadId,
      };
      const receipt = readIdempotencyReceipt(
        ctx.tx,
        'worker_environment.activate',
        input.requestId,
        scope
      );
      if (receipt && isReceiptLive(receipt, Date.now())) {
        if (receipt.inputHash !== sha256CanonicalJson(input.semanticInput)) {
          refuseWorkerEnv('idempotency_key_conflict', 'activate-replay-input', 'load');
        }
        if (receipt.responseKind !== 'artifact') {
          refuseWorkerEnv('recovery_required', 'activate-replay-kind', 'load');
        }
        const responseBodyJson = readActivationResultJsonInTx(
          ctx.tx,
          {
            workspaceId: input.workspaceId,
            workspaceRoot: input.workspaceRoot,
            threadId: input.threadId,
            userId: caller.userId,
            requestId: input.requestId,
          },
          receipt.responseId
        );
        return { status: 'replayed' as const, responseBodyJson };
      }
      const identity = workerEnvActivationTurnIdentity(
        caller.userId,
        input.workspaceId,
        input.threadId,
        input.requestId
      );
      const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
      const existingTurn = readTurnRow(ctx.tx, owner, identity.turnId);
      if (existingTurn) {
        const items = readAllTurnItems(ctx.tx, owner, input.contentRoot, existingTurn.turn.id);
        const statusItem = items.find((item) => item.id === identity.itemId);
        if (statusItem?.type === 'status' && statusItem.summary !== input.statusSummary) {
          refuseWorkerEnv('idempotency_key_conflict', 'activate-partial-conflict', 'load');
        }
        const artifactId = workerEnvActivationArtifactIdFromTurn(identity.turnId);
        if (
          existingTurn.state === 'Completed' &&
          statusItem?.type === 'status' &&
          statusItem.summary === input.statusSummary &&
          currentArtifactVersion(ctx.tx, artifactId) !== null
        ) {
          const responseBodyJson = readActivationResultJsonInTx(
            ctx.tx,
            {
              workspaceId: input.workspaceId,
              workspaceRoot: input.workspaceRoot,
              threadId: input.threadId,
              userId: caller.userId,
              requestId: input.requestId,
            },
            artifactId
          );
          return { status: 'replayed' as const, responseBodyJson };
        }
        refuseWorkerEnv('recovery_required', 'activate-partial-without-receipt', 'load');
      }
      const activeTurn = readActiveTurnRow(ctx.tx, owner, input.threadId);
      if (activeTurn && activeTurn.turn.id !== identity.turnId) {
        refuseWorkerEnv('thread_busy', 'activate-thread-busy', 'load');
      }
      return { status: 'ready' as const };
    },
  },

  startActivate: {
    kind: 'write',
    op: 'history.worker-env.start-activate',
    families: ['workspace'],
    readsCore: true,
    lifecycleObjects: ['Turn', 'Item'],
    validateInput: (payload: unknown): StartActivateInput =>
      parseInput(StartActivateInputSchema, payload, 'start-activate-input'),
    bindSubject: (input: StartActivateInput) => `workspace:${input.workspaceId}`,
    authorize: (ctx, input: StartActivateInput) =>
      authorizePersonalAdmin(ctx, input.workspaceId, input.caller),
    effects: (_ctx, input: StartActivateInput): LifecycleEffect[] => {
      if (input.caller.kind !== 'user') return [];
      const identity = workerEnvActivationTurnIdentity(
        input.caller.userId,
        input.workspaceId,
        input.threadId,
        input.requestId
      );
      return [
        { object: 'Turn', subjectKey: { id: identity.turnId }, endsIn: ['Running'] },
        { object: 'Item', subjectKey: { id: identity.itemId }, endsIn: ['Complete'] },
      ];
    },
    validateOutput: (value: unknown) => value as { readonly turnId: string },
    answer: {
      requested: (_ctx, input: StartActivateInput) =>
        input.caller.kind === 'user'
          ? workerEnvActivationTurnIdentity(
              input.caller.userId,
              input.workspaceId,
              input.threadId,
              input.requestId
            ).turnId
          : '',
      key: (value: { readonly turnId: string }) => value.turnId,
      project: (_tx, input: StartActivateInput) => ({
        turnId: workerEnvActivationTurnIdentity(
          (input.caller as Extract<StorageCaller, { readonly kind: 'user' }>).userId,
          input.workspaceId,
          input.threadId,
          input.requestId
        ).turnId,
      }),
    },
    receipt: { mode: 'none' },
    handler: (ctx, input: StartActivateInput, grant): void => {
      const caller = grant as Extract<StorageCaller, { readonly kind: 'user' }>;
      const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
      const threadRow = requireAdminThread(ctx.tx, input.workspaceId, input.threadId, caller);
      const identity = workerEnvActivationTurnIdentity(
        caller.userId,
        input.workspaceId,
        input.threadId,
        input.requestId
      );
      if (readTurnRow(ctx.tx, owner, identity.turnId)) {
        refuseWorkerEnv('recovery_required', 'start-activate-partial', 'execute');
      }
      const activeTurn = readActiveTurnRow(ctx.tx, owner, input.threadId);
      if (activeTurn && activeTurn.turn.id !== identity.turnId) {
        refuseWorkerEnv('thread_busy', 'start-activate-thread-busy', 'execute');
      }
      const actor = { kind: 'user' as const, id: caller.userId };
      const writer: HistoryWriter = {
        tx: ctx.tx,
        owner,
        contentRoot: input.contentRoot,
        requestId: input.requestId,
        now: ctx.now,
      };
      createTurn(writer, threadRow, {
        turn: {
          id: identity.turnId,
          owner,
          threadId: input.threadId,
          triggerActor: actor,
          triggerSource: { kind: 'user-input', summary: null },
          error: null,
          agentId: null,
          agentProfileId: null,
          configVersion: null,
          startedAt: ctx.now,
          completedAt: null,
          durationMs: null,
        },
        preview: 'Activate Worker environment',
        start: true,
        captureCoverage: null,
      });
      putItems(writer, identity.turnId, [
        {
          id: identity.itemId,
          owner,
          threadId: input.threadId,
          turnId: identity.turnId,
          type: 'status',
          status: 'completed',
          level: 'info',
          title: 'Activating Worker environment',
          summary: input.statusSummary,
          createdAt: ctx.now,
          completedAt: ctx.now,
        },
      ]);
    },
  },

  finishActivate: {
    kind: 'write',
    op: 'history.worker-env.finish-activate',
    families: ['workspace'],
    readsCore: true,
    lifecycleObjects: ['Turn', 'Item'],
    validateInput: (payload: unknown): FinishActivateInput =>
      parseInput(FinishActivateInputSchema, payload, 'finish-activate-input'),
    bindSubject: (input: FinishActivateInput) => `workspace:${input.workspaceId}`,
    authorize: (ctx, input: FinishActivateInput) =>
      authorizePersonalAdmin(ctx, input.workspaceId, input.caller),
    effects: (_ctx, input: FinishActivateInput): LifecycleEffect[] => {
      if (input.caller.kind !== 'user') return [];
      const identity = workerEnvActivationTurnIdentity(
        input.caller.userId,
        input.workspaceId,
        input.threadId,
        input.requestId
      );
      const artifactId = workerEnvActivationArtifactIdFromTurn(identity.turnId);
      return [
        { object: 'Turn', subjectKey: { id: identity.turnId }, endsIn: ['Completed'] },
        {
          object: 'Item',
          subjectKey: { id: artifactReferenceItemId(artifactId, identity.turnId) },
          endsIn: ['Complete'],
        },
      ];
    },
    validateOutput: (value: unknown) =>
      value as {
        readonly artifactId: string;
        readonly requestId: string;
        readonly responseBodyJson: string;
      },
    answer: {
      requested: (_ctx, input: FinishActivateInput) => {
        if (input.caller.kind !== 'user') return '';
        const identity = workerEnvActivationTurnIdentity(
          input.caller.userId,
          input.workspaceId,
          input.threadId,
          input.requestId
        );
        return workerEnvActivationArtifactIdFromTurn(identity.turnId);
      },
      key: (value: { readonly artifactId: string }) => value.artifactId,
      project: (tx: StorageReadTx, input: FinishActivateInput) => {
        const caller = input.caller as Extract<StorageCaller, { readonly kind: 'user' }>;
        const identity = workerEnvActivationTurnIdentity(
          caller.userId,
          input.workspaceId,
          input.threadId,
          input.requestId
        );
        const artifactId = workerEnvActivationArtifactIdFromTurn(identity.turnId);
        const responseBodyJson = readActivationResultJsonInTx(
          tx,
          {
            workspaceId: input.workspaceId,
            workspaceRoot: input.workspaceRoot,
            threadId: input.threadId,
            userId: caller.userId,
            requestId: input.requestId,
          },
          artifactId
        );
        return { artifactId, requestId: input.requestId, responseBodyJson };
      },
    },
    receipt: {
      mode: 'required',
      commandName: 'worker_environment.activate',
      keyFromInput: (input: FinishActivateInput) => {
        if (input.caller.kind !== 'user') {
          refuseWorkerEnv('deployment_admin_required', 'finish-activate-receipt', 'authorize');
        }
        const identity = workerEnvActivationTurnIdentity(
          input.caller.userId,
          input.workspaceId,
          input.threadId,
          input.requestId
        );
        return {
          requestId: input.requestId,
          scope: {
            actorId: input.caller.userId,
            workspaceId: input.workspaceId,
            threadId: input.threadId,
          },
          semanticInput: input.semanticInput,
          responseKind: 'artifact',
          responseId: workerEnvActivationArtifactIdFromTurn(identity.turnId),
        };
      },
      authorizeReplay: (ctx, input: FinishActivateInput) =>
        authorizePersonalAdmin(ctx, input.workspaceId, input.caller),
      checkPriorEffectOnMiss: (tx, input: FinishActivateInput) => {
        if (input.caller.kind !== 'user') return undefined;
        const identity = workerEnvActivationTurnIdentity(
          input.caller.userId,
          input.workspaceId,
          input.threadId,
          input.requestId
        );
        const artifactId = workerEnvActivationArtifactIdFromTurn(identity.turnId);
        if (currentArtifactVersion(tx, artifactId) === null) return undefined;
        const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
        const turn = readTurnRow(tx, owner, identity.turnId);
        if (!turn || turn.state !== 'Completed') {
          refuseWorkerEnv('recovery_required', 'finish-activate-prior-artifact', 'execute');
        }
        const items = readAllTurnItems(tx, owner, input.contentRoot, identity.turnId);
        const statusItem = items.find((item) => item.id === identity.itemId);
        const expectedSummary = `Worker environment activation request ${commandInputHash(input.semanticInput)}.`;
        if (statusItem?.type === 'status' && statusItem.summary !== expectedSummary) {
          return 'key-used';
        }
        if (statusItem?.type !== 'status') {
          refuseWorkerEnv('recovery_required', 'finish-activate-prior-summary', 'execute');
        }
        readActivationResultJsonInTx(
          tx,
          {
            workspaceId: input.workspaceId,
            workspaceRoot: input.workspaceRoot,
            threadId: input.threadId,
            userId: input.caller.userId,
            requestId: input.requestId,
          },
          artifactId
        );
        return { repeats: artifactId };
      },
    },
    handler: (ctx, input: FinishActivateInput, grant): void => {
      const caller = grant as Extract<StorageCaller, { readonly kind: 'user' }>;
      const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
      const identity = workerEnvActivationTurnIdentity(
        caller.userId,
        input.workspaceId,
        input.threadId,
        input.requestId
      );
      const artifactId = workerEnvActivationArtifactIdFromTurn(identity.turnId);
      const artifact = createArtifact(
        ctx.tx,
        { workspaceId: input.workspaceId, caller, workspaceRoot: input.workspaceRoot },
        {
          artifactId,
          kind: 'report',
          title: 'Worker environment activation result',
          content: { format: 'json', body: input.responseBodyJson },
          contentDigest: contentDigestOf(input.responseBodyJson),
          origin: {
            kind: 'turn-output',
            threadId: input.threadId,
            turnId: identity.turnId,
            requestId: input.requestId,
          },
          producer: { kind: 'user', id: caller.userId },
        },
        ctx.now
      );
      const writer: HistoryWriter = {
        tx: ctx.tx,
        owner,
        contentRoot: input.contentRoot,
        requestId: input.requestId,
        now: ctx.now,
      };
      const referenceItem = artifactReference(artifact, {
        owner,
        threadId: input.threadId,
        turnId: identity.turnId,
        at: artifact.createdAt,
      });
      endTurn(writer, identity.turnId, {
        outcome: 'completed',
        completedAt: artifact.createdAt,
        items: [referenceItem],
      });
    },
  },

  readAudienceAndWork: {
    kind: 'read',
    op: 'history.worker-env.read-audience-and-work',
    families: ['workspace'],
    readsCore: true,
    validateInput: (payload: unknown) =>
      parseInput(ReadAudienceAndWorkInputSchema, payload, 'read-audience-input'),
    bindSubject: (input: z.output<typeof ReadAudienceAndWorkInputSchema>) =>
      `workspace:${input.workspaceId}`,
    authorize: (ctx, input) => authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    validateOutput: (value: unknown) =>
      value as { readonly visibleThreadIds: string[]; readonly hasNonterminalTurn: boolean },
    handler: (ctx, input) => {
      const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
      const visibleThreadIds: string[] = [];
      for (const threadId of new Set(input.threadIds)) {
        const row = readThreadRow(ctx.tx, owner, threadId);
        if (row && mayReadThreadRecord(row.thread, input.caller)) {
          visibleThreadIds.push(threadId);
        }
      }
      let hasNonterminalTurn = false;
      for (const turnId of new Set(input.turnIds)) {
        const row = readTurnRow(ctx.tx, owner, turnId);
        if (!row || !isSealedTurnTerminal(row.turn.status)) {
          hasNonterminalTurn = true;
          break;
        }
      }
      return { visibleThreadIds, hasNonterminalTurn };
    },
  },

  checkPurgeReceipt: {
    kind: 'read',
    op: 'history.worker-env.check-purge-receipt',
    families: ['workspace'],
    validateInput: (payload: unknown) =>
      parseInput(CheckPurgeReceiptInputSchema, payload, 'check-purge-receipt-input'),
    bindSubject: (input: z.output<typeof CheckPurgeReceiptInputSchema>) =>
      `workspace:${input.workspaceId}`,
    authorize: (ctx, input) => authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    validateOutput: (value: unknown) => value as { readonly storageRef: string } | null,
    handler: (ctx, input) => {
      if (input.caller.kind !== 'user') return null;
      const scope = {
        actorId: input.caller.userId,
        storageRef: input.storageRef,
        workspaceId: input.workspaceId,
      };
      const receipt = readIdempotencyReceipt(
        ctx.tx,
        'worker_environment.purge',
        input.requestId,
        scope
      );
      if (!receipt || !isReceiptLive(receipt, Date.now())) return null;
      if (receipt.inputHash !== sha256CanonicalJson(input.semanticInput)) {
        refuseWorkerEnv('idempotency_key_conflict', 'purge-replay-input', 'load');
      }
      if (receipt.responseKind !== 'worker_environment') {
        refuseWorkerEnv('recovery_required', 'purge-replay-kind', 'load');
      }
      return { storageRef: receipt.responseId };
    },
  },

  recordPurgeReceipt: {
    kind: 'write',
    op: 'history.worker-env.record-purge-receipt',
    families: ['workspace'],
    validateInput: (payload: unknown): RecordPurgeReceiptInput =>
      parseInput(RecordPurgeReceiptInputSchema, payload, 'record-purge-receipt-input'),
    bindSubject: (input: RecordPurgeReceiptInput) => `workspace:${input.workspaceId}`,
    authorize: (ctx, input: RecordPurgeReceiptInput) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    validateOutput: (value: unknown) => value as { readonly storageRef: string },
    answer: {
      requested: (_ctx, input: RecordPurgeReceiptInput) => input.storageRef,
      key: (value: { readonly storageRef: string }) => value.storageRef,
      project: (_tx, input: RecordPurgeReceiptInput) => ({ storageRef: input.storageRef }),
    },
    receipt: {
      mode: 'required',
      commandName: 'worker_environment.purge',
      keyFromInput: (input: RecordPurgeReceiptInput) => {
        if (input.caller.kind !== 'user') {
          refuseWorkerEnv('deployment_admin_required', 'record-purge-receipt', 'authorize');
        }
        return {
          requestId: input.requestId,
          scope: {
            actorId: input.caller.userId,
            storageRef: input.storageRef,
            workspaceId: input.workspaceId,
          },
          semanticInput: input.semanticInput,
          responseKind: 'worker_environment',
          responseId: input.storageRef,
        };
      },
      authorizeReplay: (ctx, input: RecordPurgeReceiptInput) =>
        authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
      checkPriorEffectOnMiss: () => {},
    },
    handler: (): void => {},
  },
});

const ops = workerEnvironmentHistoryStorageOperations.ops;

function workspacePaths(dataRoot: string, workspaceId: string) {
  return {
    workspaceRoot: resolveDataRootPath(dataRoot, 'workspaces', workspaceId),
    contentRoot: contentMount(dataRoot, { kind: 'workspace', workspaceId }).root,
  };
}

// ---------------------------------------------------------------------------
// Main-thread off-Main helpers
// ---------------------------------------------------------------------------

export async function checkWorkerEnvironmentPrepareOffMain(
  dataRoot: string,
  input: {
    readonly workspaceId: string;
    readonly caller: StorageCaller;
    readonly threadId: string;
    readonly requestId: string;
    readonly semanticInput: Readonly<Record<string, unknown>>;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<
  | { readonly status: 'replayed'; readonly accepted: WorkerEnvironmentAccepted }
  | { readonly status: 'ready' }
> {
  const target = await workspaceTarget(dataRoot, input.workspaceId, {
    access: 'read',
    signal: input.signal,
  });
  const paths = workspacePaths(dataRoot, input.workspaceId);
  return getCoreStorageClient(dataRoot).read(
    target,
    ops.checkPrepare,
    {
      workspaceId: input.workspaceId,
      caller: input.caller,
      ...paths,
      threadId: input.threadId,
      requestId: input.requestId,
      semanticInput: input.semanticInput,
    },
    { signal: input.signal }
  );
}

export async function acceptWorkerEnvironmentPrepareOffMain(
  dataRoot: string,
  input: {
    readonly workspaceId: string;
    readonly caller: StorageCaller;
    readonly threadId: string;
    readonly requestId: string;
    readonly authoredBody: WorkerEnvironmentAuthoredCandidateArtifact;
    readonly semanticInput: Readonly<Record<string, unknown>>;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<
  WorkerEnvironmentAccepted & { readonly authoredArtifactId: string; readonly replayed: boolean }
> {
  const target = await workspaceTarget(dataRoot, input.workspaceId, {
    access: 'write',
    signal: input.signal,
  });
  const paths = workspacePaths(dataRoot, input.workspaceId);
  const { value, replayed } = await getCoreStorageClient(dataRoot).write(
    target,
    ops.acceptPrepare,
    {
      workspaceId: input.workspaceId,
      caller: input.caller,
      ...paths,
      threadId: input.threadId,
      requestId: input.requestId,
      targetAgentId: input.authoredBody.target.agentId,
      authoredBodyJson: JSON.stringify(input.authoredBody),
      semanticInput: input.semanticInput,
    },
    { signal: input.signal }
  );
  return { ...value, replayed };
}

export async function completeWorkerEnvironmentPrepareOffMain(
  dataRoot: string,
  input: {
    readonly workspaceId: string;
    readonly userId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly requestId: string;
    readonly authoredCandidate: WorkerEnvironmentCandidateRef;
    readonly resolvedBody: WorkerEnvironmentResolvedCandidateArtifact;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<{
  readonly resolvedCandidate: WorkerEnvironmentCandidateRef;
  readonly resolvedCreatedAt: string;
  readonly resolvedBodyJson: string;
}> {
  const target = await workspaceTarget(dataRoot, input.workspaceId, {
    access: 'write',
    signal: input.signal,
  });
  const paths = workspacePaths(dataRoot, input.workspaceId);
  const { value } = await getCoreStorageClient(dataRoot).write(
    target,
    ops.completePrepare,
    {
      workspaceId: input.workspaceId,
      caller: CORE_CALLER,
      ...paths,
      userId: input.userId,
      threadId: input.threadId,
      turnId: input.turnId,
      requestId: input.requestId,
      targetAgentId: input.resolvedBody.target.agentId,
      authoredCandidate: input.authoredCandidate,
      resolvedBodyJson: JSON.stringify(input.resolvedBody),
    },
    { signal: input.signal }
  );
  return value;
}

export async function failWorkerEnvironmentPrepareOffMain(
  dataRoot: string,
  input: {
    readonly workspaceId: string;
    readonly userId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly authoredCandidate: WorkerEnvironmentCandidateRef;
    readonly error: {
      readonly code: 'recovery_required' | 'worker_release_incompatible' | 'effect_failed';
      readonly message: string;
    };
    readonly signal?: AbortSignal | undefined;
  }
): Promise<void> {
  const target = await workspaceTarget(dataRoot, input.workspaceId, {
    access: 'write',
    signal: input.signal,
  });
  const paths = workspacePaths(dataRoot, input.workspaceId);
  await getCoreStorageClient(dataRoot).write(
    target,
    ops.failPrepare,
    {
      workspaceId: input.workspaceId,
      caller: CORE_CALLER,
      ...paths,
      userId: input.userId,
      threadId: input.threadId,
      turnId: input.turnId,
      authoredCandidate: input.authoredCandidate,
      error: input.error,
    },
    { signal: input.signal }
  );
}

export async function readWorkerEnvironmentPreparationOffMain(
  dataRoot: string,
  input: {
    readonly workspaceId: string;
    readonly caller: StorageCaller;
    readonly threadId: string;
    readonly turnId: string;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<RawObservedWorkerEnvironmentPreparation | null> {
  const target = await workspaceTarget(dataRoot, input.workspaceId, {
    access: 'read',
    signal: input.signal,
  });
  const paths = workspacePaths(dataRoot, input.workspaceId);
  return getCoreStorageClient(dataRoot).read(
    target,
    ops.readPreparation,
    {
      workspaceId: input.workspaceId,
      caller: input.caller,
      ...paths,
      threadId: input.threadId,
      turnId: input.turnId,
    },
    { signal: input.signal }
  );
}

export async function listPendingWorkerEnvironmentPreparationsOffMain(
  dataRoot: string,
  workspaceId: string,
  signal?: AbortSignal
): Promise<PendingWorkerEnvironmentPreparation[]> {
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'read', signal });
  const paths = workspacePaths(dataRoot, workspaceId);
  return getCoreStorageClient(dataRoot).read(
    target,
    ops.listPendingPreparations,
    { workspaceId, caller: CORE_CALLER, ...paths },
    { signal }
  );
}

export async function readWorkerEnvironmentCandidatePairOffMain(
  dataRoot: string,
  input: {
    readonly workspaceId: string;
    readonly caller: StorageCaller;
    readonly resolvedCandidate: WorkerEnvironmentCandidateRef;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<StoredWorkerEnvironmentCandidatePair> {
  const target = await workspaceTarget(dataRoot, input.workspaceId, {
    access: 'read',
    signal: input.signal,
  });
  return getCoreStorageClient(dataRoot).read(
    target,
    ops.readCandidatePair,
    {
      workspaceId: input.workspaceId,
      caller: input.caller,
      workspaceRoot: resolveDataRootPath(dataRoot, 'workspaces', input.workspaceId),
      resolvedCandidate: input.resolvedCandidate,
    },
    { signal: input.signal }
  );
}

export async function readWorkerEnvironmentAuthoredForRecoveryOffMain(
  dataRoot: string,
  input: {
    readonly workspaceId: string;
    readonly caller: StorageCaller;
    readonly administrationThreadId: string;
    readonly requestId: string;
    readonly recoverFrom: WorkerEnvironmentCandidateRef;
    readonly semanticInput: Readonly<Record<string, unknown>>;
    readonly signal?: AbortSignal | undefined;
  }
) {
  const target = await workspaceTarget(dataRoot, input.workspaceId, {
    access: 'read',
    signal: input.signal,
  });
  const paths = workspacePaths(dataRoot, input.workspaceId);
  return getCoreStorageClient(dataRoot).read(
    target,
    ops.readAuthoredForRecovery,
    {
      workspaceId: input.workspaceId,
      caller: input.caller,
      ...paths,
      administrationThreadId: input.administrationThreadId,
      requestId: input.requestId,
      recoverFrom: input.recoverFrom,
      semanticInput: input.semanticInput,
    },
    { signal: input.signal }
  );
}

export async function recoverWorkerEnvironmentPrepareOffMain(
  dataRoot: string,
  input: {
    readonly workspaceId: string;
    readonly caller: StorageCaller;
    readonly administrationThreadId: string;
    readonly requestId: string;
    readonly authoredCandidate: WorkerEnvironmentCandidateRef;
    readonly authoredRequestId: string;
    readonly resolvedBody: WorkerEnvironmentResolvedCandidateArtifact;
    readonly semanticInput: Readonly<Record<string, unknown>>;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<StoredWorkerEnvironmentCandidatePair> {
  const target = await workspaceTarget(dataRoot, input.workspaceId, {
    access: 'write',
    signal: input.signal,
  });
  const paths = workspacePaths(dataRoot, input.workspaceId);
  const { value } = await getCoreStorageClient(dataRoot).write(
    target,
    ops.recoverPrepare,
    {
      workspaceId: input.workspaceId,
      caller: input.caller,
      ...paths,
      administrationThreadId: input.administrationThreadId,
      requestId: input.requestId,
      targetAgentId: input.resolvedBody.target.agentId,
      authoredCandidate: input.authoredCandidate,
      authoredRequestId: input.authoredRequestId,
      resolvedBodyJson: JSON.stringify(input.resolvedBody),
      semanticInput: input.semanticInput,
    },
    { signal: input.signal }
  );
  return value;
}

export async function checkWorkerEnvironmentActivateOffMain(
  dataRoot: string,
  input: {
    readonly workspaceId: string;
    readonly caller: StorageCaller;
    readonly threadId: string;
    readonly request: ActivateWorkerEnvironmentRequest;
    readonly signal?: AbortSignal | undefined;
  }
) {
  const target = await workspaceTarget(dataRoot, input.workspaceId, {
    access: 'read',
    signal: input.signal,
  });
  const paths = workspacePaths(dataRoot, input.workspaceId);
  return getCoreStorageClient(dataRoot).read(
    target,
    ops.checkActivate,
    {
      workspaceId: input.workspaceId,
      caller: input.caller,
      ...paths,
      threadId: input.threadId,
      requestId: input.request.requestId,
      statusSummary: workerEnvActivationStatusSummary(input.request),
      semanticInput: input.request as unknown as Readonly<Record<string, unknown>>,
    },
    { signal: input.signal }
  );
}

export async function startWorkerEnvironmentActivateOffMain(
  dataRoot: string,
  input: {
    readonly workspaceId: string;
    readonly caller: StorageCaller;
    readonly threadId: string;
    readonly request: ActivateWorkerEnvironmentRequest;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<{ readonly turnId: string }> {
  const target = await workspaceTarget(dataRoot, input.workspaceId, {
    access: 'write',
    signal: input.signal,
  });
  const paths = workspacePaths(dataRoot, input.workspaceId);
  const { value } = await getCoreStorageClient(dataRoot).write(
    target,
    ops.startActivate,
    {
      workspaceId: input.workspaceId,
      caller: input.caller,
      ...paths,
      threadId: input.threadId,
      requestId: input.request.requestId,
      statusSummary: workerEnvActivationStatusSummary(input.request),
    },
    { signal: input.signal }
  );
  return value;
}

export async function finishWorkerEnvironmentActivateOffMain(
  dataRoot: string,
  input: {
    readonly workspaceId: string;
    readonly caller: StorageCaller;
    readonly threadId: string;
    readonly request: ActivateWorkerEnvironmentRequest;
    readonly response: ActivateWorkerEnvironmentResponse;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<{ readonly requestId: string; readonly responseBodyJson: string }> {
  const target = await workspaceTarget(dataRoot, input.workspaceId, {
    access: 'write',
    signal: input.signal,
  });
  const paths = workspacePaths(dataRoot, input.workspaceId);
  const { value } = await getCoreStorageClient(dataRoot).write(
    target,
    ops.finishActivate,
    {
      workspaceId: input.workspaceId,
      caller: input.caller,
      ...paths,
      threadId: input.threadId,
      requestId: input.request.requestId,
      responseBodyJson: JSON.stringify(input.response),
      semanticInput: input.request as unknown as Readonly<Record<string, unknown>>,
    },
    { signal: input.signal }
  );
  return value;
}

export async function readWorkerEnvironmentAudienceAndWorkOffMain(
  dataRoot: string,
  input: {
    readonly workspaceId: string;
    readonly caller: StorageCaller;
    readonly threadIds: readonly string[];
    readonly turnIds: readonly string[];
    readonly signal?: AbortSignal | undefined;
  }
): Promise<{ readonly visibleThreadIds: string[]; readonly hasNonterminalTurn: boolean }> {
  const target = await workspaceTarget(dataRoot, input.workspaceId, {
    access: 'read',
    signal: input.signal,
  });
  return getCoreStorageClient(dataRoot).read(
    target,
    ops.readAudienceAndWork,
    {
      workspaceId: input.workspaceId,
      caller: input.caller,
      threadIds: [...input.threadIds],
      turnIds: [...input.turnIds],
    },
    { signal: input.signal }
  );
}

export async function checkWorkerEnvironmentPurgeReceiptOffMain(
  dataRoot: string,
  input: {
    readonly workspaceId: string;
    readonly caller: StorageCaller;
    readonly storageRef: string;
    readonly requestId: string;
    readonly semanticInput: Readonly<Record<string, unknown>>;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<{ readonly storageRef: string } | null> {
  const target = await workspaceTarget(dataRoot, input.workspaceId, {
    access: 'read',
    signal: input.signal,
  });
  return getCoreStorageClient(dataRoot).read(
    target,
    ops.checkPurgeReceipt,
    {
      workspaceId: input.workspaceId,
      caller: input.caller,
      storageRef: input.storageRef,
      requestId: input.requestId,
      semanticInput: input.semanticInput,
    },
    { signal: input.signal }
  );
}

export async function recordWorkerEnvironmentPurgeReceiptOffMain(
  dataRoot: string,
  input: {
    readonly workspaceId: string;
    readonly caller: StorageCaller;
    readonly storageRef: string;
    readonly requestId: string;
    readonly semanticInput: Readonly<Record<string, unknown>>;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<{ readonly storageRef: string }> {
  const target = await workspaceTarget(dataRoot, input.workspaceId, {
    access: 'write',
    signal: input.signal,
  });
  const { value } = await getCoreStorageClient(dataRoot).write(
    target,
    ops.recordPurgeReceipt,
    {
      workspaceId: input.workspaceId,
      caller: input.caller,
      storageRef: input.storageRef,
      requestId: input.requestId,
      semanticInput: input.semanticInput,
    },
    { signal: input.signal }
  );
  return value;
}
