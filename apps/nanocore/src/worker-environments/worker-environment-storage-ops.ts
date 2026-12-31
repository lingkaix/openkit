import { readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type {
  ActivateWorkerEnvironmentRequest,
  ActivateWorkerEnvironmentResponse,
  WorkerEnvironmentAccepted,
  WorkerEnvironmentAffectedStorage,
  WorkerEnvironmentAuthoredCandidateArtifact,
  WorkerEnvironmentCandidateRef,
  WorkerEnvironmentResolvedCandidateArtifact,
} from '@openkit/app-api-schemas';
import { ExistingConfigReadSetSchema } from '@openkit/config-schema/config-identity';
import {
  AccessTokenIdSchema,
  ActorRefSchema,
  ArtifactIdSchema,
  type ArtifactVersionRecord,
  AuditAuthenticationSchema,
  type AuditEvent,
  AuditEventIdSchema,
  AuthenticationSessionIdSchema,
  allocateEntityId,
  buildPolicyEvaluatedRules,
  compareCodeUnits,
  deriveEntityId,
  type Item,
  isSealedTurnTerminal,
  PolicyEvaluatedRulesV1Schema,
  RequestIdSchema,
  readRetainedV1,
  ThreadIdSchema,
  type Turn,
  TurnIdSchema,
  UserIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { z } from 'zod';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { artifactReferenceItemId } from '../history/artifact-reference-id.js';
import { artifactReference, createArtifact } from '../history/artifact-storage-operations.js';
import {
  contentDigestOf,
  currentArtifactVersion,
  readArtifactVersion,
} from '../history/artifact-version-records.js';
import type { HistoryReader, HistoryWriter } from '../history/history-events.js';
import { putItems } from '../history/history-items.js';
import {
  decodeItemBody,
  listTurnItems,
  listUnfinishedTurnRows,
  readActiveTurnRow,
  readThreadRow,
  readTurnRow,
  type TurnRow,
} from '../history/history-records.js';
import { createTurn, endTurn, endTurnEffects, isEndedTurn } from '../history/history-turns.js';
import { readNanoHostDesiredObject } from '../hosts/nanohost-desired-objects-native.js';
import { recordProductPermissionDecisionInTx } from '../policy/permission-decisions.js';
import { recordWorkerImageSelectionInTx } from '../runtime/execution-turn-storage-ops.js';
import { SchedulerCredentialRefSchema } from '../runtime/scheduler-records.js';
import { contentMount } from '../storage/content-body.js';
import { commandInputHash } from '../storage/control-store-input.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  ANSWERS_NO_RECORD,
  DEFAULT_IDEMPOTENCY_TTL_MS,
  defineOwnerStorageOperations,
  type EarlierRequest,
  findKeptFacts,
  readKeptFacts,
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
import { coreTarget, nanohostTarget, workspaceTarget } from '../storage/workspace-target.js';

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

/** Permitted non-secret initiating credential reference retained for direct preparation. */
export const PreparationCredentialRefSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('local') }),
  z.strictObject({ kind: z.literal('session'), id: AuthenticationSessionIdSchema }),
  z.strictObject({ kind: z.literal('token'), id: AccessTokenIdSchema }),
]);
export type PreparationCredentialRef = z.infer<typeof PreparationCredentialRefSchema>;

/** The only fact that the receipt of a direct preparation keeps. Null means local mode (A-PRT-116). */
const PreparationReceiptFactsSchema = z.strictObject({
  credentialRef: SchedulerCredentialRefSchema.nullable(),
});

/** What one deletion request decided, and the state in which it left the environment. */
export const PurgeResultSchema = z.strictObject({
  outcome: z.enum(['purged', 'retained', 'unknown']),
  state: z.enum(['purge-pending', 'purged', 'unknown']),
  revision: z.number().int().positive(),
  updatedAt: z.string().min(1),
});
export type PurgeResult = z.infer<typeof PurgeResultSchema>;
/** What the receipt of a deletion keeps, because a later settlement changes the environment. */
const PurgeReceiptFactsSchema = z.strictObject({ purgeResult: PurgeResultSchema });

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
  /** Original initiating credential reference; null when durable acceptance proof is missing. */
  readonly originalAuth: PreparationCredentialRef | null;
}

/**
 * Raw observation returned by `history.worker-env.read-preparation`. `turn` is the Turn as the same
 * transaction read it, so the two never contradict each other.
 */
export type RawObservedWorkerEnvironmentPreparation = { readonly turn: Turn } & (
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
    }
);

const directorySchema = z.string().refine(isAbsolute);
const sha256DigestSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/);
function assertCurrentCandidateBodyJson(
  bodyJson: string,
  expectedKind: 'worker-environment-authored-candidate' | 'worker-environment-resolved-candidate',
  expectedTargetAgentId: string,
  check: string
): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyJson);
  } catch (cause) {
    refuseWorkerEnv('invalid_request', check, 'validate', { cause });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    refuseWorkerEnv('invalid_request', check, 'validate');
  }
  const candidate = parsed as Record<string, unknown>;
  if (
    candidate.kind !== expectedKind ||
    candidate.schemaVersion !== 1 ||
    !ExistingConfigReadSetSchema.safeParse(candidate.configuration).success
  ) {
    refuseWorkerEnv('invalid_request', check, 'validate');
  }
  const target = candidate.target as Record<string, unknown> | undefined;
  if (
    !target ||
    typeof target !== 'object' ||
    target.kind !== 'agent' ||
    target.agentId !== expectedTargetAgentId
  ) {
    refuseWorkerEnv('invalid_request', check, 'validate');
  }
}

const currentActivationResponseConfigurationSchema = z
  .object({
    revision: sha256DigestSchema,
  })
  .strict()
  .nullable();

/** An activation result identifies the committed revision or an unknown outcome. */
function assertCurrentActivationResponseBodyJson(bodyJson: string, check: string): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyJson);
  } catch (cause) {
    refuseWorkerEnv('invalid_request', check, 'validate', { cause });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    refuseWorkerEnv('invalid_request', check, 'validate');
  }
  const response = parsed as Record<string, unknown>;
  if (!currentActivationResponseConfigurationSchema.safeParse(response.configuration).success) {
    refuseWorkerEnv('invalid_request', check, 'validate');
  }
}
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

type JsonTurnOutputArtifact = Artifact & {
  readonly origin: Extract<Artifact['origin'], { readonly kind: 'turn-output' }>;
  readonly content: { readonly format: 'json'; readonly body: string };
};

function requireCandidateArtifactInTx(
  tx: StorageReadTx,
  request: { readonly workspaceId: string; readonly workspaceRoot: string },
  ref: WorkerEnvironmentCandidateRef,
  check: string
): JsonTurnOutputArtifact {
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
  return artifact as JsonTurnOutputArtifact;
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
  readonly requestKey: string;
  readonly inputHash: string;
  readonly responseKind: string;
  readonly responseId: string;
  readonly createdAt: string;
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
      `SELECT request_key AS requestKey, input_hash AS inputHash, response_kind AS responseKind,
              response_id AS responseId, created_at AS createdAt, expires_at AS expiresAt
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

/** The Host object of the image of one direct preparation. */
export function preparationImageObjectId(workspaceId: string, requestId: string): string {
  return commandInputHash({
    command: 'worker_environment.prepare',
    workspaceId,
    requestId,
  }).slice('sha256:'.length);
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
  readonly authoredArtifact: JsonTurnOutputArtifact;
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
    const authoredArtifact = version.artifact as JsonTurnOutputArtifact;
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

function samePreparationCredentialRef(
  left: PreparationCredentialRef,
  right: PreparationCredentialRef
): boolean {
  if (left.kind !== right.kind) return false;
  return left.kind === 'local' || (right.kind !== 'local' && left.id === right.id);
}

function readDirectPreparationAcceptanceInTx(
  tx: StorageReadTx,
  input: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly userId: string;
    readonly requestId: string;
    readonly authoredArtifactId: string;
    readonly authoredBodyJson: string;
  }
): { readonly originalAuth: PreparationCredentialRef; readonly receipt: StoredReceiptRow } | null {
  const scope = {
    actorId: input.userId,
    workspaceId: input.workspaceId,
    threadId: input.threadId,
  };
  const receipt = readIdempotencyReceipt(tx, 'worker_environment.prepare', input.requestId, scope);
  if (
    !receipt ||
    receipt.responseKind !== 'artifact' ||
    receipt.responseId !== input.authoredArtifactId
  ) {
    return null;
  }
  let body: Record<string, unknown>;
  try {
    body = parseJsonObject(input.authoredBodyJson, 'prepare-authored-body');
  } catch {
    return null;
  }
  const parsedConfiguration = ExistingConfigReadSetSchema.safeParse(body.configuration);
  if (!parsedConfiguration.success || body.declaration === undefined || body.target === undefined) {
    return null;
  }
  const canonicalRequest = {
    administrationThreadId: input.threadId,
    configuration: parsedConfiguration.data,
    declaration: body.declaration,
    mode: 'prepare',
    replaceNow: body.replaceNow ?? null,
    requestId: input.requestId,
    target: body.target,
  };
  if (receipt.inputHash !== sha256CanonicalJson(canonicalRequest)) {
    return null;
  }
  // A receipt without its facts is as good as none. The caller decides what that means for its work.
  const facts = findKeptFacts(PreparationReceiptFactsSchema, tx, receipt.requestKey);
  return facts && { originalAuth: facts.credentialRef ?? { kind: 'local' }, receipt };
}

const StoredPurgeDecisionSchema = z.strictObject({
  inputHash: z.string().regex(/^[0-9a-f]{64}$/),
  purgeResult: PurgeResultSchema,
  storageRef: z.string().min(1),
});

function hasTypedPurgeAuditColumns(tx: StorageReadTx): boolean {
  return (
    tx.get(`SELECT 1 FROM pragma_table_info('audit_events') WHERE name = 'purge_input_hash'`) !==
    undefined
  );
}

function readPriorPurgeDecisionInTx(
  tx: StorageReadTx,
  input: {
    readonly workspaceId: string;
    readonly actorId: string;
    readonly storageRef: string;
    readonly requestId: string;
  }
): (z.infer<typeof StoredPurgeDecisionSchema> & { readonly decidedAt: string }) | null {
  const hasTyped = hasTypedPurgeAuditColumns(tx);
  const rows = tx.all<{
    readonly version: number;
    readonly decidedAt: string;
    readonly actorJson: string | null;
    readonly resource: string | null;
    readonly summary: string;
    readonly purgeInputHash?: string | null;
    readonly purgeOutcome?: string | null;
    readonly purgeState?: string | null;
    readonly purgeRevision?: number | null;
    readonly purgeDecidedAt?: string | null;
  }>(
    hasTyped
      ? `SELECT schema_version AS version, created_at AS decidedAt, actor_json AS actorJson, resource,
                summary, purge_input_hash AS purgeInputHash, purge_outcome AS purgeOutcome,
                purge_state AS purgeState, purge_revision AS purgeRevision,
                purge_decided_at AS purgeDecidedAt
         FROM audit_events
         WHERE workspace_id = ?
           AND action = 'worker_environment.purge.recorded'
           AND request_id = ?
           AND resource = ?
         ORDER BY created_at ASC, audit_event_id ASC`
      : `SELECT schema_version AS version, created_at AS decidedAt, actor_json AS actorJson, resource,
                summary
         FROM audit_events
         WHERE workspace_id = ?
           AND action = 'worker_environment.purge.recorded'
           AND request_id = ?
           AND resource = ?
         ORDER BY created_at ASC, audit_event_id ASC`,
    input.workspaceId,
    input.requestId,
    input.storageRef
  );
  let matched: (z.infer<typeof StoredPurgeDecisionSchema> & { readonly decidedAt: string }) | null =
    null;
  for (const row of rows) {
    if (row.version !== 1) refuseWorkerEnv('recovery_required', 'purge-prior-version', 'load');
    if (!row.actorJson) {
      refuseWorkerEnv('recovery_required', 'purge-prior-actor', 'load');
    }
    let rawActor: unknown;
    try {
      rawActor = JSON.parse(row.actorJson);
    } catch {
      refuseWorkerEnv('recovery_required', 'purge-prior-actor', 'load');
    }
    const parsedActor = ActorRefSchema.safeParse(rawActor);
    if (!parsedActor.success) {
      refuseWorkerEnv('recovery_required', 'purge-prior-actor', 'load');
    }
    if (parsedActor.data.kind !== 'user' || parsedActor.data.id !== input.actorId) {
      continue;
    }
    let candidate: z.infer<typeof StoredPurgeDecisionSchema> & { readonly decidedAt: string };
    if (hasTyped && row.purgeInputHash !== null && row.purgeInputHash !== undefined) {
      const parsedTyped = StoredPurgeDecisionSchema.safeParse({
        inputHash: row.purgeInputHash,
        storageRef: row.resource,
        purgeResult: {
          outcome: row.purgeOutcome,
          state: row.purgeState,
          revision: row.purgeRevision,
          updatedAt: row.purgeDecidedAt,
        },
      });
      if (!parsedTyped.success || parsedTyped.data.storageRef !== input.storageRef) {
        refuseWorkerEnv('recovery_required', 'purge-prior-typed-shape', 'load');
      }
      candidate = { ...parsedTyped.data, decidedAt: row.decidedAt };
    } else {
      let summary: unknown;
      try {
        summary = JSON.parse(row.summary);
      } catch {
        refuseWorkerEnv('recovery_required', 'purge-prior-summary-json', 'load');
      }
      const parsed = StoredPurgeDecisionSchema.safeParse(summary);
      if (!parsed.success || parsed.data.storageRef !== input.storageRef) {
        refuseWorkerEnv('recovery_required', 'purge-prior-summary-shape', 'load');
      }
      candidate = { ...parsed.data, decidedAt: row.decidedAt };
    }
    if (!matched) {
      matched = candidate;
      continue;
    }
    if (
      matched.inputHash !== candidate.inputHash ||
      !isDeepStrictEqual(matched.purgeResult, candidate.purgeResult)
    ) {
      refuseWorkerEnv('recovery_required', 'purge-prior-contradicts', 'load');
    }
  }
  return matched;
}

/**
 * Verifies a present purge receipt's lifetime interval before classifying it as live or expired
 * (`A-PRT-109`, mirroring `core-write-operation-table.ts` receipt interval checks).
 */
function classifyPurgeReceiptInTx(receipt: StoredReceiptRow, nowMs: number): 'live' | 'expired' {
  if (receipt.expiresAt === null) {
    refuseWorkerEnv('recovery_required', 'purge-receipt-expiry-missing', 'load');
  }
  const createdAtMs = Date.parse(receipt.createdAt);
  const expiresAtMs = Date.parse(receipt.expiresAt);
  if (
    !Number.isFinite(createdAtMs) ||
    !Number.isFinite(expiresAtMs) ||
    expiresAtMs - createdAtMs !== DEFAULT_IDEMPOTENCY_TTL_MS
  ) {
    refuseWorkerEnv('recovery_required', 'purge-receipt-expiry-invalid', 'load');
  }
  return expiresAtMs > nowMs ? 'live' : 'expired';
}

/**
 * What an earlier request with this key decided, or null when there was none.
 *
 * The receipt and the recorded decision commit together, and only the receipt ends, after its time.
 * Present receipts always have their lifetime interval verified first; an orphan present receipt
 * (live or expired), premature receipt loss, live contradiction, or incomplete/contradictory
 * durable proof refuses with `recovery_required`. Once a valid receipt has reached or passed
 * expiry (`A-PRT-109`), the intact durable decision governs equally whether the receipt is
 * retained or pruned.
 */
function readPurgeDecisionInTx(
  tx: StorageReadTx,
  input: {
    readonly workspaceId: string;
    readonly actorId: string;
    readonly storageRef: string;
    readonly requestId: string;
  },
  now: number
) {
  const { actorId, storageRef, workspaceId, requestId } = input;
  const scope = { actorId, storageRef, workspaceId };
  const receipt = readIdempotencyReceipt(tx, 'worker_environment.purge', requestId, scope);
  const receiptState = receipt ? classifyPurgeReceiptInTx(receipt, now) : null;
  const decision = readPriorPurgeDecisionInTx(tx, input);
  if (!receipt && !decision) return null;
  if (!decision) {
    return refuseWorkerEnv('recovery_required', 'purge-evidence-missing', 'load');
  }
  const decidedAtMs = Date.parse(decision.decidedAt);
  if (!Number.isFinite(decidedAtMs)) {
    return refuseWorkerEnv('recovery_required', 'purge-prior-decided-at', 'load');
  }
  const hasReceiptEnded = decidedAtMs + DEFAULT_IDEMPOTENCY_TTL_MS <= now;
  if (receipt && receiptState === 'live') {
    if (
      receipt.responseKind !== 'worker_environment' ||
      receipt.responseId !== decision.storageRef ||
      receipt.inputHash !== decision.inputHash ||
      !isDeepStrictEqual(
        readKeptFacts(PurgeReceiptFactsSchema, tx, receipt.requestKey, 'History').purgeResult,
        decision.purgeResult
      )
    ) {
      return refuseWorkerEnv('recovery_required', 'purge-evidence-contradicts', 'load');
    }
    return decision;
  }
  if (!hasReceiptEnded) {
    return refuseWorkerEnv('recovery_required', 'purge-evidence-missing', 'load');
  }
  return decision;
}

const INTERRUPTED_ACTIVATION_ERROR = {
  code: 'worker_environment_activation_interrupted',
  message:
    'Core restarted during Worker environment activation; configuration and replacement outcome is unknown.',
} as const;

function findInterruptedActivationTurnsInTx(
  tx: StorageReadTx,
  owner: { readonly kind: 'workspace'; readonly workspaceId: string },
  contentRoot: string
): TurnRow[] {
  const unfinished = listUnfinishedTurnRows(tx, owner);
  const interrupted: TurnRow[] = [];
  for (const row of unfinished) {
    if (row.state !== 'Running') continue;
    if (row.turn.agentId !== null || row.turn.triggerActor.kind !== 'user') continue;
    const threadRow = readThreadRow(tx, owner, row.turn.threadId);
    if (!threadRow || threadRow.thread.entryPath !== 'administration') continue;
    const items = readAllTurnItems(tx, owner, contentRoot, row.turn.id);
    if (items.some((item) => item.type === 'artifact-reference')) continue;
    const hasActivationStatus = items.some(
      (item) =>
        item.type === 'status' &&
        item.title === 'Activating Worker environment' &&
        typeof item.summary === 'string' &&
        item.summary.startsWith('Worker environment activation request sha256:')
    );
    if (!hasActivationStatus) continue;
    interrupted.push(row);
  }
  return interrupted;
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
  credentialRef: PreparationCredentialRefSchema,
  semanticInput: z.record(z.string(), z.unknown()),
});
type AcceptPrepareInput = z.output<typeof AcceptPrepareInputSchema>;

const VerifyPendingPrepareInputSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  caller: z.unknown().transform(parseStorageCaller),
  workspaceRoot: directorySchema,
  contentRoot: directorySchema,
  userId: UserIdSchema,
  threadId: ThreadIdSchema,
  turnId: TurnIdSchema,
  requestId: RequestIdSchema,
  authoredCandidate: candidateRefSchema,
  originalAuth: PreparationCredentialRefSchema,
});
type VerifyPendingPrepareInput = z.output<typeof VerifyPendingPrepareInputSchema>;

const CloseInterruptedActivationsInputSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  caller: z.unknown().transform(parseStorageCaller),
  contentRoot: directorySchema,
});
type CloseInterruptedActivationsInput = z.output<typeof CloseInterruptedActivationsInputSchema>;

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
    code: z.enum([
      'recovery_required',
      'worker_release_incompatible',
      'effect_failed',
      'worker_preparation_failed',
    ]),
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

const PreparationReceiptScopeSchema = z.object({ actorId: z.string(), threadId: z.string() });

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
  authentication: AuditAuthenticationSchema.optional(),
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
  authentication: AuditAuthenticationSchema.optional(),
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
  purgeResult: PurgeResultSchema,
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
): EarlierRequest {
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
  if (!turn && !authored) return 'never-happened';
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
  const storedConfig = ExistingConfigReadSetSchema.safeParse(stored.configuration);
  const incomingConfig = ExistingConfigReadSetSchema.safeParse(input.semanticInput.configuration);
  if (!storedConfig.success || !incomingConfig.success) {
    refuseWorkerEnv('recovery_required', 'prepare-earlier-config-shape', 'load');
  }
  const storedComparison = sha256CanonicalJson({
    configuration: storedConfig.data,
    declaration: stored.declaration,
    replaceNow: stored.replaceNow,
    target: stored.target,
  });
  const incomingComparison = sha256CanonicalJson({
    configuration: incomingConfig.data,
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
): EarlierRequest {
  const turnId = workerEnvPreparationTurnId(userId, input.administrationThreadId, input.requestId);
  const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
  const turn = readTurnRow(tx, owner, turnId);
  if (!turn) return 'never-happened';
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

const selectionSchema = z.strictObject({ agentId: z.string().min(1), digest: sha256DigestSchema });
type Selection = z.infer<typeof selectionSchema>;
const requestedPermission = z.strictObject({
  responsibleUserId: UserIdSchema,
  statementId: z.string().min(1),
  statementDigest: sha256DigestSchema,
  policyRevision: sha256DigestSchema,
});
const selectionAttemptSchema = selectionSchema
  .extend({
    auditEventId: AuditEventIdSchema,
    previous: sha256DigestSchema,
    outcome: z.enum(['succeeded', 'failed', 'denied']),
    decision: z.discriminatedUnion('effect', [
      requestedPermission.extend({ effect: z.literal('allow'), reason: z.string().min(1) }),
      requestedPermission.extend({
        effect: z.literal('deny'),
        policyRevision: z.union([sha256DigestSchema, z.literal('unknown')]),
        evaluatedRules: PolicyEvaluatedRulesV1Schema.optional(),
        reason: z.enum(['no_permission', 'permission_expired', 'permission_author_inactive']),
      }),
    ]),
  })
  .refine(({ decision, outcome }) => (decision.effect === 'deny') === (outcome === 'denied'));
type SelectionAttempt = z.infer<typeof selectionAttemptSchema>;

function selectionKey({ agentId, digest }: Selection) {
  return `execution.worker_image_selected:${agentId}:${digest}` as const;
}

function selected(tx: StorageReadTx, input: Selection): boolean {
  const row = tx.get<{ schemaVersion: unknown }>(
    'SELECT schema_version AS schemaVersion FROM server_settings WHERE key = ?',
    selectionKey(input)
  );
  return row !== undefined && readRetainedV1(row, () => true);
}

/** The Core request supplies the repository. Host admission ties that request to this exact image. */
function acquisitionReferences(
  tx: StorageReadTx,
  core: StorageReadTx | undefined,
  digest: string
): string[] {
  if (!core) refuseWorkerEnv('recovery_required', 'worker-image-origin');
  const rows = tx.all<{
    schemaVersion: unknown;
    requestId: string;
    operation: string;
    authoredArtifactId: string;
    authoredArtifactVersion: number;
    authoredContentDigest: string;
    inputDigest: string;
  }>(
    `SELECT schema_version AS schemaVersion, request_id AS requestId, operation,
             authored_artifact_id AS authoredArtifactId, authored_artifact_version AS authoredArtifactVersion,
             authored_content_digest AS authoredContentDigest, input_digest AS inputDigest
      FROM worker_image_settlements WHERE image_digest = ? AND outcome = 'success' AND native_environment_json IS NOT NULL`,
    digest
  );
  const references = new Set<string>();
  for (const row of rows) {
    const { requestId, schemaVersion: _version, ...identity } = readRetainedV1(row, () => row);
    if (identity.operation !== 'image.acquire') return [];
    const targets = core.all<{ targetId: string }>(
      'SELECT target_id AS targetId FROM host_desired_objects WHERE object_id = ? LIMIT 2',
      requestId
    );
    if (targets.length !== 1) return [];
    const request = readNanoHostDesiredObject(core, targets[0]!.targetId, requestId);
    if (
      request?.kind !== 'image' ||
      request.spec.operation !== 'acquire' ||
      typeof request.spec.imageReference !== 'string' ||
      Object.entries(identity).some(([key, value]) => request.settlementMeta?.[key] !== value)
    )
      return [];
    references.add(request.spec.imageReference);
  }
  return [...references];
}

const coreMaintenance = {
  families: ['core'] as const,
  bindSubject: () => 'core',
  authorize: (): StorageAuthorityDecision<StorageCaller> => ({ allowed: true, grant: CORE_CALLER }),
};
const selectionInput = (payload: unknown) =>
  parseInput(selectionSchema, payload, 'worker-image-selection');

/** Sealed History operations for Worker environments and their selected images. */
export const workerEnvironmentHistoryStorageOperations = defineOwnerStorageOperations('History', {
  imageSources: {
    kind: 'read',
    op: 'history.worker-env.image-sources',
    families: ['nanohost'],
    readsCore: true,
    bindSubject: () => 'nanohost',
    authorize: coreMaintenance.authorize,
    validateInput: (payload: unknown) =>
      parseInput(sha256DigestSchema, payload, 'worker-image-origin'),
    validateOutput: (value: unknown) => z.array(z.string()).parse(value),
    handler: (ctx, digest: string) => acquisitionReferences(ctx.tx, ctx.coreTx, digest),
  },
  hasSelection: {
    ...coreMaintenance,
    kind: 'read',
    op: 'history.worker-env.has-selection',
    validateInput: selectionInput,
    validateOutput: (value: unknown) => z.boolean().parse(value),
    handler: (ctx, input: Selection) => selected(ctx.tx, input),
  },
  recordSelection: {
    ...coreMaintenance,
    kind: 'write',
    op: 'history.worker-env.record-selection',
    validateInput: selectionInput,
    validateOutput: () => undefined,
    answer: ANSWERS_NO_RECORD,
    receipt: { mode: 'none' },
    handler: (ctx, input: Selection) => {
      recordWorkerImageSelectionInTx(ctx.tx, selectionKey(input), ctx.now);
      if (!selected(ctx.readTx, input))
        refuseWorkerEnv('recovery_required', 'worker-image-selection');
    },
  },
  auditSelection: {
    ...coreMaintenance,
    kind: 'write',
    op: 'history.worker-env.audit-selection',
    validateInput: (payload: unknown) =>
      parseInput(selectionAttemptSchema, payload, 'worker-image-attempt'),
    validateOutput: () => undefined,
    answer: ANSWERS_NO_RECORD,
    receipt: { mode: 'none' },
    handler: (ctx, input: SelectionAttempt) => {
      const { agentId, previous, digest, decision, outcome, auditEventId } = input;
      const { responsibleUserId, statementId, statementDigest, policyRevision } = decision;
      const evaluatedRules =
        decision.effect === 'allow'
          ? buildPolicyEvaluatedRules([
              { document: 'server', statementId, digest: statementDigest, role: 'decided' },
            ])
          : decision.evaluatedRules;
      const requestedEvaluated = evaluatedRules?.entries.some(
        (rule) =>
          rule.document === 'server' &&
          rule.statementId === statementId &&
          rule.digest === statementDigest
      );
      const actor = {
        kind: 'system' as const,
        id: 'worker-environment-maintenance',
        responsibleUserId,
      };
      const decisionId = allocateEntityId('pd');
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          auditEventId,
          permissionDecisionId: decisionId,
          actor,
          agentId,
          category: 'system',
          action: 'worker_environment.maintenance.applied',
          resource: `agent:${agentId}`,
          outcome,
          summary: `Worker image selection from ${previous} to ${digest}: ${outcome}.`,
        })
      );
      recordProductPermissionDecisionInTx(ctx.tx, {
        ownerScope: 'server',
        workspaceId: null,
        decision: {
          decisionId,
          auditEventId,
          auditActor: actor,
          subjectSummary: actor,
          policyEngineVersion: 'nanocore-policy:v1',
          policySnapshotId: policyRevision,
          action: 'worker-environment.maintenance-apply',
          result: decision.effect,
          reasonCode: decision.reason,
          resourceSummary: { agentId, previous, digest },
          ...(evaluatedRules ? { evaluatedRules } : {}),
          contextSummary: requestedEvaluated
            ? {}
            : { requestedStatementId: statementId, requestedStatementDigest: statementDigest },
          enforcementPoint: 'worker-environment.maintenance-apply@decide',
          now: ctx.now,
        },
      });
    },
  },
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
        | {
            readonly status: 'replayed';
            readonly accepted: WorkerEnvironmentAccepted;
            readonly pending?: PendingWorkerEnvironmentPreparation | undefined;
          }
        | { readonly status: 'ready' },
    handler: (ctx, input: CheckPrepareInput, grant) => {
      const caller = grant as Extract<StorageCaller, { readonly kind: 'user' }>;
      requireAdminThread(ctx.tx, input.workspaceId, input.threadId, caller);
      const scope = {
        actorId: caller.userId,
        workspaceId: input.workspaceId,
        threadId: input.threadId,
      };
      const turnId = workerEnvPreparationTurnId(caller.userId, input.threadId, input.requestId);
      const expectedAuthoredId = workerEnvAuthoredArtifactId(
        input.workspaceId,
        input.threadId,
        input.requestId
      );
      const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
      const turn = readTurnRow(ctx.tx, owner, turnId);
      const nonterminal = Boolean(turn && !isSealedTurnTerminal(turn.turn.status));
      const receipt = readIdempotencyReceipt(
        ctx.tx,
        'worker_environment.prepare',
        input.requestId,
        scope
      );
      // Nonterminal retention exception: an in-progress preparation keeps its original receipt active past expiry.
      if (receipt && (isReceiptLive(receipt, Date.now()) || nonterminal)) {
        if (receipt.inputHash !== sha256CanonicalJson(input.semanticInput)) {
          refuseWorkerEnv('idempotency_key_conflict', 'prepare-replay-input', 'load');
        }
        if (receipt.responseKind !== 'artifact') {
          refuseWorkerEnv('recovery_required', 'prepare-replay-kind', 'load');
        }
        if (receipt.responseId !== expectedAuthoredId) {
          refuseWorkerEnv('recovery_required', 'prepare-replay-artifact-id', 'load');
        }
        const authored = readArtifactVersion(
          { tx: ctx.tx, workspaceId: input.workspaceId, workspaceRoot: input.workspaceRoot },
          expectedAuthoredId,
          1
        );
        if (
          !turn ||
          !authored ||
          authored.artifact.origin.kind !== 'turn-output' ||
          authored.artifact.content.format !== 'json' ||
          authored.artifact.origin.requestId !== input.requestId ||
          authored.artifact.origin.turnId !== turnId ||
          authored.artifact.origin.threadId !== input.threadId
        ) {
          refuseWorkerEnv('recovery_required', 'prepare-replay-lineage', 'load');
        }
        if (nonterminal) {
          const acceptance = readDirectPreparationAcceptanceInTx(ctx.tx, {
            workspaceId: input.workspaceId,
            threadId: input.threadId,
            turnId,
            userId: caller.userId,
            requestId: input.requestId,
            authoredArtifactId: expectedAuthoredId,
            authoredBodyJson: authored.artifact.content.body,
          });
          if (!acceptance) {
            refuseWorkerEnv('recovery_required', 'prepare-replay-acceptance', 'load');
          }
          const authoredRef = workerEnvCandidateRef(authored.artifact);
          const resolvedId = workerEnvResolvedArtifactId(authoredRef);
          const hasResolvedArtifact = currentArtifactVersion(ctx.tx, resolvedId) !== null;
          return {
            status: 'replayed' as const,
            accepted: { workspaceId: input.workspaceId, turnId },
            pending: {
              workspaceId: input.workspaceId,
              threadId: input.threadId,
              turnId,
              userId: caller.userId,
              requestId: input.requestId,
              authoredCandidate: authoredRef,
              authoredBodyJson: authored.artifact.content.body,
              hasResolvedArtifact,
              originalAuth: acceptance.originalAuth,
            },
          };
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
      if (typeof earlier === 'object') {
        if (nonterminal) {
          refuseWorkerEnv('recovery_required', 'prepare-nonterminal-missing-receipt', 'load');
        }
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
    validateInput: (payload: unknown): AcceptPrepareInput => {
      const parsed = parseInput(AcceptPrepareInputSchema, payload, 'accept-prepare-input');
      assertCurrentCandidateBodyJson(
        parsed.authoredBodyJson,
        'worker-environment-authored-candidate',
        parsed.targetAgentId,
        'accept-prepare-candidate-configuration'
      );
      return parsed;
    },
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
      value as WorkerEnvironmentAccepted & {
        readonly authoredArtifactId: string;
        readonly pending?: PendingWorkerEnvironmentPreparation | undefined;
      },
    answer: {
      requested: (_ctx, input: AcceptPrepareInput) => acceptPrepareAuthoredId(input),
      key: (value: WorkerEnvironmentAccepted & { readonly authoredArtifactId: string }) =>
        value.authoredArtifactId,
      project: (
        tx: StorageReadTx,
        input: AcceptPrepareInput
      ): WorkerEnvironmentAccepted & {
        readonly authoredArtifactId: string;
        readonly pending?: PendingWorkerEnvironmentPreparation | undefined;
      } => {
        if (input.caller.kind !== 'user') {
          refuseWorkerEnv(
            'deployment_admin_required',
            'accept-prepare-project-caller',
            'authorize'
          );
        }
        const turnId = acceptPrepareTurnId(input);
        const authoredId = acceptPrepareAuthoredId(input);
        requireAdminThread(tx, input.workspaceId, input.threadId, input.caller);
        const turn = readTurnRow(tx, { kind: 'workspace', workspaceId: input.workspaceId }, turnId);
        const authored = readArtifactVersion(
          { tx, workspaceId: input.workspaceId, workspaceRoot: input.workspaceRoot },
          authoredId,
          1
        );
        if (
          !turn ||
          !authored ||
          authored.artifact.origin.kind !== 'turn-output' ||
          authored.artifact.content.format !== 'json'
        ) {
          refuseWorkerEnv('recovery_required', 'accept-prepare-project', 'execute');
        }
        if (!isSealedTurnTerminal(turn.turn.status)) {
          const acceptance = readDirectPreparationAcceptanceInTx(tx, {
            workspaceId: input.workspaceId,
            threadId: input.threadId,
            turnId,
            userId: input.caller.userId,
            requestId: input.requestId,
            authoredArtifactId: authoredId,
            authoredBodyJson: authored.artifact.content.body,
          });
          if (!acceptance)
            refuseWorkerEnv('recovery_required', 'accept-prepare-acceptance', 'execute');
          const authoredRef = workerEnvCandidateRef(authored.artifact);
          const resolvedId = workerEnvResolvedArtifactId(authoredRef);
          const hasResolvedArtifact = currentArtifactVersion(tx, resolvedId) !== null;
          return {
            workspaceId: input.workspaceId,
            turnId,
            authoredArtifactId: authoredId,
            pending: {
              workspaceId: input.workspaceId,
              threadId: input.threadId,
              turnId,
              userId: input.caller.userId,
              requestId: input.requestId,
              authoredCandidate: authoredRef,
              authoredBodyJson: authored.artifact.content.body,
              hasResolvedArtifact,
              originalAuth: acceptance.originalAuth,
            },
          };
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
      kept: {
        schema: PreparationReceiptFactsSchema,
        of: ({ credentialRef }: AcceptPrepareInput) => ({
          credentialRef: credentialRef.kind === 'local' ? null : credentialRef,
        }),
      },
      authorizeReplay: (ctx, input: AcceptPrepareInput) =>
        authorizePersonalAdmin(ctx, input.workspaceId, input.caller),
      checkPriorEffectOnMiss: (tx, input: AcceptPrepareInput, expired) => {
        if (input.caller.kind !== 'user') return 'never-happened';
        if (expired && expired.inputHash !== sha256CanonicalJson(input.semanticInput)) {
          return 'key-used';
        }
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
          authentication: {
            credentialKind: input.credentialRef.kind,
            credentialId: input.credentialRef.kind === 'local' ? null : input.credentialRef.id,
          },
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
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          workspaceId: input.workspaceId,
          threadId: input.threadId,
          turnId,
          requestId: input.requestId,
          actor,
          authentication: {
            credentialKind: input.credentialRef.kind,
            credentialId: input.credentialRef.kind === 'local' ? null : input.credentialRef.id,
          },
          category: 'system',
          action: 'worker_environment.prepare.accepted',
          resource: authoredId,
          outcome: 'succeeded',
          summary: 'Worker environment preparation accepted.',
          now: new Date(ctx.now),
        })
      );
    },
  },

  completePrepare: {
    kind: 'write',
    op: 'history.worker-env.complete-prepare',
    families: ['workspace'],
    readsCore: true,
    lifecycleObjects: ['Turn', 'Item'],
    validateInput: (payload: unknown): CompletePrepareInput => {
      const parsed = parseInput(CompletePrepareInputSchema, payload, 'complete-prepare-input');
      assertCurrentCandidateBodyJson(
        parsed.resolvedBodyJson,
        'worker-environment-resolved-candidate',
        parsed.targetAgentId,
        'complete-prepare-candidate-configuration'
      );
      return parsed;
    },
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
      const source = findDirectPreparationSource(ctx.tx, input, row);
      if (
        !source ||
        source.requestId !== input.requestId ||
        source.authoredArtifact.id !== input.authoredCandidate.artifactId ||
        source.authoredArtifact.contentDigest !== input.authoredCandidate.contentDigest ||
        source.authoredArtifact.content.format !== 'json'
      ) {
        refuseWorkerEnv('recovery_required', 'complete-prepare-authored', 'execute');
      }
      const acceptance = readDirectPreparationAcceptanceInTx(ctx.tx, {
        workspaceId: input.workspaceId,
        threadId: input.threadId,
        turnId: input.turnId,
        userId: input.userId,
        requestId: input.requestId,
        authoredArtifactId: source.authoredArtifact.id,
        authoredBodyJson: source.authoredArtifact.content.body,
      });
      if (!acceptance) {
        refuseWorkerEnv('recovery_required', 'complete-prepare-acceptance', 'execute');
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
            authentication: {
              credentialKind: acceptance.originalAuth.kind,
              credentialId:
                acceptance.originalAuth.kind === 'local' ? null : acceptance.originalAuth.id,
            },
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
      endTurn(writer, input.turnId, {
        outcome: 'failed',
        completedAt: ctx.now,
        error: input.error,
      });
    },
  },

  verifyPendingPrepare: {
    kind: 'read',
    op: 'history.worker-env.verify-pending-prepare',
    families: ['workspace'],
    readsCore: true,
    validateInput: (payload: unknown): VerifyPendingPrepareInput =>
      parseInput(VerifyPendingPrepareInputSchema, payload, 'verify-pending-prepare-input'),
    bindSubject: (input: VerifyPendingPrepareInput) => `workspace:${input.workspaceId}`,
    authorize: (ctx, input: VerifyPendingPrepareInput) =>
      authorizeCorePersonalUser(ctx, input.workspaceId, input.userId, input.caller),
    validateOutput: (value: unknown) =>
      value as { readonly valid: boolean; readonly hasResolvedArtifact: boolean },
    handler: (
      ctx,
      input: VerifyPendingPrepareInput
    ): { readonly valid: boolean; readonly hasResolvedArtifact: boolean } => {
      const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
      const turnRow = readTurnRow(ctx.tx, owner, input.turnId);
      if (
        !turnRow ||
        turnRow.state !== 'Running' ||
        turnRow.turn.threadId !== input.threadId ||
        turnRow.turn.triggerActor.kind !== 'user' ||
        turnRow.turn.triggerActor.id !== input.userId
      ) {
        return { valid: false, hasResolvedArtifact: false };
      }
      let source: ReturnType<typeof findDirectPreparationSource>;
      try {
        source = findDirectPreparationSource(ctx.tx, input, turnRow);
      } catch {
        return { valid: false, hasResolvedArtifact: false };
      }
      if (
        !source ||
        source.requestId !== input.requestId ||
        source.authoredArtifact.id !== input.authoredCandidate.artifactId ||
        source.authoredArtifact.contentDigest !== input.authoredCandidate.contentDigest ||
        source.authoredArtifact.content.format !== 'json'
      ) {
        return { valid: false, hasResolvedArtifact: false };
      }
      const acceptance = readDirectPreparationAcceptanceInTx(ctx.tx, {
        workspaceId: input.workspaceId,
        threadId: input.threadId,
        turnId: input.turnId,
        userId: input.userId,
        requestId: input.requestId,
        authoredArtifactId: source.authoredArtifact.id,
        authoredBodyJson: source.authoredArtifact.content.body,
      });
      if (
        !acceptance ||
        !samePreparationCredentialRef(acceptance.originalAuth, input.originalAuth)
      ) {
        return { valid: false, hasResolvedArtifact: false };
      }
      const resolvedId = workerEnvResolvedArtifactId(input.authoredCandidate);
      const hasResolvedArtifact =
        source.items.some(
          (item) =>
            item.type === 'artifact-reference' &&
            item.artifactId === resolvedId &&
            item.artifactVersion === 1
        ) || currentArtifactVersion(ctx.tx, resolvedId) !== null;
      return { valid: true, hasResolvedArtifact };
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
        refuseWorkerEnv(
          adminDecision.refusal ?? 'forbidden',
          'read-preparation-admin',
          'authorize'
        );
      }
      const caller = adminDecision.grant;
      if (turnRow.turn.triggerActor.id !== caller.userId) {
        refuseWorkerEnv('not_found', 'read-preparation-owner', 'authorize');
      }
      requireAdminThread(ctx.tx, input.workspaceId, input.threadId, caller);
      const turn = { ...turnRow.turn, items: [...source.items] } as Turn;
      const authoredRef = workerEnvCandidateRef(source.authoredArtifact);
      const resolvedId = workerEnvResolvedArtifactId(authoredRef);
      const hasResolvedArtifact = source.items.some(
        (item) =>
          item.type === 'artifact-reference' &&
          item.artifactId === resolvedId &&
          item.artifactVersion === 1
      );
      if (!isSealedTurnTerminal(turnRow.turn.status)) {
        const authoredBodyJson =
          source.authoredArtifact.content.format === 'json'
            ? source.authoredArtifact.content.body
            : '';
        const acceptance = readDirectPreparationAcceptanceInTx(ctx.tx, {
          workspaceId: input.workspaceId,
          threadId: input.threadId,
          turnId: input.turnId,
          userId: caller.userId,
          requestId: source.requestId,
          authoredArtifactId: source.authoredArtifact.id,
          authoredBodyJson,
        });
        if (!acceptance) {
          return { turn, state: 'recovery-required', authoredCandidate: authoredRef };
        }
        return {
          turn,
          state: 'pending',
          resume: {
            workspaceId: input.workspaceId,
            threadId: input.threadId,
            turnId: input.turnId,
            userId: caller.userId,
            requestId: source.requestId,
            authoredCandidate: authoredRef,
            authoredBodyJson,
            hasResolvedArtifact,
            originalAuth: acceptance.originalAuth,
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
          const resolvedOrigin = resolvedVersion.artifact.origin;
          if (
            resolvedOrigin.requestId !== source.requestId ||
            resolvedOrigin.turnId !== turnRow.turn.id ||
            resolvedOrigin.threadId !== turnRow.turn.threadId
          ) {
            refuseWorkerEnv('candidate_conflict', 'read-preparation-resolved-origin', 'load');
          }
          const pair = readCandidatePairInTx(
            ctx.tx,
            { workspaceId: input.workspaceId, workspaceRoot: input.workspaceRoot, caller },
            workerEnvCandidateRef(resolvedArtifact)
          );
          return { turn, state: 'resolved', requestId: source.requestId, pair };
        }
      }
      if (turnRow.turn.status === 'failed' && turnRow.turn.error?.code !== 'recovery_required') {
        return { turn, state: 'failed' };
      }
      return { turn, state: 'recovery-required', authoredCandidate: authoredRef };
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
    authorize: (
      _ctx,
      input: z.output<typeof ListPendingPreparationsInputSchema>
    ): StorageAuthorityDecision<StorageCaller> =>
      input.caller.kind === 'core'
        ? { allowed: true, grant: CORE_CALLER }
        : { allowed: false, refusal: 'forbidden' },
    validateOutput: (value: unknown) => value as PendingWorkerEnvironmentPreparation[],
    handler: (
      ctx,
      input: z.output<typeof ListPendingPreparationsInputSchema>
    ): PendingWorkerEnvironmentPreparation[] => {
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
        const authoredBodyJson =
          source.authoredArtifact.content.format === 'json'
            ? source.authoredArtifact.content.body
            : '';
        const acceptance = readDirectPreparationAcceptanceInTx(ctx.tx, {
          workspaceId: input.workspaceId,
          threadId: turnRow.turn.threadId,
          turnId: turnRow.turn.id,
          userId,
          requestId: source.requestId,
          authoredArtifactId: source.authoredArtifact.id,
          authoredBodyJson,
        });
        result.push({
          workspaceId: input.workspaceId,
          threadId: turnRow.turn.threadId,
          turnId: turnRow.turn.id,
          userId,
          requestId: source.requestId,
          authoredCandidate: authoredRef,
          authoredBodyJson,
          hasResolvedArtifact,
          originalAuth: acceptance?.originalAuth ?? null,
        });
      }
      return result;
    },
  },

  listEndedPreparations: {
    kind: 'read',
    op: 'history.worker-env.list-ended-preparations',
    families: ['workspace'],
    validateInput: (payload: unknown) =>
      parseInput(ListPendingPreparationsInputSchema, payload, 'list-ended-input'),
    bindSubject: (input: z.output<typeof ListPendingPreparationsInputSchema>) =>
      `workspace:${input.workspaceId}`,
    authorize: (
      _ctx,
      input: z.output<typeof ListPendingPreparationsInputSchema>
    ): StorageAuthorityDecision<StorageCaller> =>
      input.caller.kind === 'core'
        ? { allowed: true, grant: CORE_CALLER }
        : { allowed: false, refusal: 'forbidden' },
    validateOutput: (value: unknown) => z.array(z.string()).parse(value),
    handler: (ctx, input: z.output<typeof ListPendingPreparationsInputSchema>): string[] => {
      const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
      const ended = new Set<string>();
      const open = new Set<string>();
      for (const { requestId, scopeJson } of ctx.tx.all<{ requestId: string; scopeJson: string }>(
        `SELECT request_id AS requestId, scope_json AS scopeJson FROM idempotency_requests
         WHERE command_name = 'worker_environment.prepare'`
      )) {
        const { actorId, threadId } = PreparationReceiptScopeSchema.parse(JSON.parse(scopeJson));
        const turnId = workerEnvPreparationTurnId(actorId, threadId, requestId);
        const turn = readTurnRow(ctx.tx, owner, turnId);
        // The ID of the image does not name the Thread, so an open preparation can share it.
        (turn && isEndedTurn(turn.state) ? ended : open).add(
          preparationImageObjectId(input.workspaceId, requestId)
        );
      }
      return [...ended].filter((id) => !open.has(id));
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
    authorize: (ctx, input: z.output<typeof ReadCandidatePairInputSchema>) =>
      authorizePersonalAdmin(ctx, input.workspaceId, input.caller),
    validateOutput: (value: unknown) => value as StoredWorkerEnvironmentCandidatePair,
    handler: (
      ctx,
      input: z.output<typeof ReadCandidatePairInputSchema>,
      grant
    ): StoredWorkerEnvironmentCandidatePair =>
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
    authorize: (ctx, input: z.output<typeof ReadAuthoredForRecoveryInputSchema>) =>
      authorizePersonalAdmin(ctx, input.workspaceId, input.caller),
    validateOutput: (value: unknown) =>
      value as
        | { readonly status: 'replayed'; readonly pair: StoredWorkerEnvironmentCandidatePair }
        | {
            readonly status: 'existing-resolved';
            readonly pair: StoredWorkerEnvironmentCandidatePair;
            readonly authoredCandidate: WorkerEnvironmentCandidateRef;
            readonly authoredRequestId: string;
          }
        | {
            readonly status: 'ready';
            readonly authoredBodyJson: string;
            readonly authoredCandidate: WorkerEnvironmentCandidateRef;
            readonly authoredRequestId: string;
            readonly sourceWasDirect: boolean;
          },
    handler: (ctx, input: z.output<typeof ReadAuthoredForRecoveryInputSchema>, grant) => {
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
      if (typeof earlierRecover === 'object') {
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
        return {
          status: 'existing-resolved' as const,
          pair,
          authoredCandidate: workerEnvCandidateRef(authoredArtifact),
          authoredRequestId: authoredArtifact.origin.requestId,
        };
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
    validateInput: (payload: unknown): RecoverPrepareInput => {
      const parsed = parseInput(RecoverPrepareInputSchema, payload, 'recover-prepare-input');
      assertCurrentCandidateBodyJson(
        parsed.resolvedBodyJson,
        'worker-environment-resolved-candidate',
        parsed.targetAgentId,
        'recover-prepare-candidate-configuration'
      );
      return parsed;
    },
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
        if (input.caller.kind !== 'user') return 'never-happened';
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
            authentication: input.authentication,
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
    authorize: (ctx, input: z.output<typeof CheckActivateInputSchema>) =>
      authorizePersonalAdmin(ctx, input.workspaceId, input.caller),
    validateOutput: (value: unknown) =>
      value as
        | { readonly status: 'replayed'; readonly responseBodyJson: string }
        | { readonly status: 'ready' },
    handler: (ctx, input: z.output<typeof CheckActivateInputSchema>, grant) => {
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
    validateInput: (payload: unknown): FinishActivateInput => {
      const parsed = parseInput(FinishActivateInputSchema, payload, 'finish-activate-input');
      assertCurrentActivationResponseBodyJson(
        parsed.responseBodyJson,
        'finish-activate-response-configuration'
      );
      return parsed;
    },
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
        if (input.caller.kind !== 'user') return 'never-happened';
        const identity = workerEnvActivationTurnIdentity(
          input.caller.userId,
          input.workspaceId,
          input.threadId,
          input.requestId
        );
        const artifactId = workerEnvActivationArtifactIdFromTurn(identity.turnId);
        if (currentArtifactVersion(tx, artifactId) === null) return 'never-happened';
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
          authentication: input.authentication,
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

  closeInterruptedActivations: {
    kind: 'write',
    op: 'history.worker-env.close-interrupted-activations',
    families: ['workspace'],
    lifecycleObjects: ['Turn', 'Item'],
    validateInput: (payload: unknown): CloseInterruptedActivationsInput =>
      parseInput(
        CloseInterruptedActivationsInputSchema,
        payload,
        'close-interrupted-activations-input'
      ),
    bindSubject: (input: CloseInterruptedActivationsInput) => `workspace:${input.workspaceId}`,
    authorize: (
      _ctx,
      input: CloseInterruptedActivationsInput
    ): StorageAuthorityDecision<StorageCaller> =>
      input.caller.kind === 'core'
        ? { allowed: true, grant: CORE_CALLER }
        : { allowed: false, refusal: 'forbidden' },
    effects: (ctx, input: CloseInterruptedActivationsInput): LifecycleEffect[] => {
      const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
      const reader: HistoryReader = { tx: ctx.tx, owner, contentRoot: input.contentRoot };
      const turns = findInterruptedActivationTurnsInTx(ctx.tx, owner, input.contentRoot);
      return turns.flatMap((row) =>
        endTurnEffects(reader, row.turn.id, {
          outcome: 'interrupted',
          error: INTERRUPTED_ACTIVATION_ERROR,
        })
      );
    },
    validateOutput: (value: unknown) => value as null,
    answer: ANSWERS_NO_RECORD,
    receipt: { mode: 'none' },
    handler: (ctx, input: CloseInterruptedActivationsInput): null => {
      const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
      const turns = findInterruptedActivationTurnsInTx(ctx.tx, owner, input.contentRoot);
      if (turns.length === 0) return null;
      const writer: HistoryWriter = {
        tx: ctx.tx,
        owner,
        contentRoot: input.contentRoot,
        requestId: null,
        now: ctx.now,
      };
      for (const row of turns) {
        endTurn(writer, row.turn.id, {
          outcome: 'interrupted',
          completedAt: ctx.now,
          error: INTERRUPTED_ACTIVATION_ERROR,
        });
      }
      return null;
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
    authorize: (ctx, input: z.output<typeof ReadAudienceAndWorkInputSchema>) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    validateOutput: (value: unknown) =>
      value as { readonly visibleThreadIds: string[]; readonly hasNonterminalTurn: boolean },
    handler: (ctx, input: z.output<typeof ReadAudienceAndWorkInputSchema>) => {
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
    authorize: (ctx, input: z.output<typeof CheckPurgeReceiptInputSchema>) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    validateOutput: (value: unknown) =>
      value as { readonly storageRef: string; readonly purgeResult: PurgeResult } | null,
    handler: (ctx, input: z.output<typeof CheckPurgeReceiptInputSchema>) => {
      if (input.caller.kind !== 'user') return null;
      const decision = readPurgeDecisionInTx(
        ctx.tx,
        { ...input, actorId: input.caller.userId },
        Date.now()
      );
      if (!decision) return null;
      if (decision.inputHash !== sha256CanonicalJson(input.semanticInput))
        refuseWorkerEnv('idempotency_key_conflict', 'purge-replay-input', 'load');
      return { storageRef: decision.storageRef, purgeResult: decision.purgeResult };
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
    validateOutput: (value: unknown) =>
      value as { readonly storageRef: string; readonly purgeResult: PurgeResult },
    answer: {
      requested: (_ctx, input: RecordPurgeReceiptInput) => input.storageRef,
      key: (value: { readonly storageRef: string }) => value.storageRef,
      project: (tx: StorageReadTx, input: RecordPurgeReceiptInput) => {
        if (input.caller.kind !== 'user') {
          refuseWorkerEnv('deployment_admin_required', 'record-purge-project', 'authorize');
        }
        const decision = readPurgeDecisionInTx(
          tx,
          { ...input, actorId: input.caller.userId },
          Date.now()
        );
        if (!decision) refuseWorkerEnv('recovery_required', 'record-purge-decision', 'load');
        return { storageRef: input.storageRef, purgeResult: decision.purgeResult };
      },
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
      kept: {
        schema: PurgeReceiptFactsSchema,
        of: ({ purgeResult }: RecordPurgeReceiptInput) => ({ purgeResult }),
      },
      authorizeReplay: (ctx, input: RecordPurgeReceiptInput) =>
        authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
      checkPriorEffectOnMiss: (tx, input: RecordPurgeReceiptInput, _expired, nowMs) => {
        if (input.caller.kind !== 'user') return 'never-happened';
        const decision = readPurgeDecisionInTx(
          tx,
          { ...input, actorId: input.caller.userId },
          nowMs
        );
        if (!decision) return 'never-happened';
        return decision.inputHash === sha256CanonicalJson(input.semanticInput)
          ? { repeats: decision.storageRef }
          : 'key-used';
      },
    },
    handler: (ctx, input: RecordPurgeReceiptInput, grant): void => {
      const caller = grant as Extract<StorageCaller, { readonly kind: 'user' }>;
      const inputHash = sha256CanonicalJson(input.semanticInput);
      const useTypedColumns = hasTypedPurgeAuditColumns(ctx.tx);
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          workspaceId: input.workspaceId,
          requestId: input.requestId,
          actor: { kind: 'user', id: caller.userId },
          category: 'system',
          action: 'worker_environment.purge.recorded',
          resource: input.storageRef,
          outcome: input.purgeResult.outcome === 'unknown' ? 'unknown' : 'succeeded',
          summary: useTypedColumns
            ? `Recorded Worker environment purge (${input.purgeResult.outcome}, ${input.purgeResult.state}, revision ${input.purgeResult.revision}).`
            : JSON.stringify({
                inputHash,
                purgeResult: input.purgeResult,
                storageRef: input.storageRef,
              }),
          now: new Date(ctx.now),
        }),
        useTypedColumns
          ? {
              purgeDecision: {
                inputHash,
                outcome: input.purgeResult.outcome,
                state: input.purgeResult.state,
                revision: input.purgeResult.revision,
                decidedAt: input.purgeResult.updatedAt,
              },
            }
          : undefined
      );
    },
  },
});

const ops = workerEnvironmentHistoryStorageOperations.ops;

/** Core history is independent of the Agent file. Recording the active digest again is harmless. */
export function workerImageSelections(dataRoot: string) {
  const target = coreTarget(dataRoot);
  return {
    sources: (digest: string) =>
      getCoreStorageClient(dataRoot).read(nanohostTarget(dataRoot), ops.imageSources, digest),
    has: (agentId: string, digest: string) =>
      getCoreStorageClient(dataRoot).read(target, ops.hasSelection, { agentId, digest }),
    async record(agentId: string, digest: string) {
      await getCoreStorageClient(dataRoot).write(target, ops.recordSelection, { agentId, digest });
    },
    async audit(attempt: Omit<SelectionAttempt, 'auditEventId'>) {
      const auditEventId = allocateEntityId('aud');
      await getCoreStorageClient(dataRoot).write(target, ops.auditSelection, {
        ...attempt,
        auditEventId,
      });
      return auditEventId;
    },
  };
}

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
  | {
      readonly status: 'replayed';
      readonly accepted: WorkerEnvironmentAccepted;
      readonly pending?: PendingWorkerEnvironmentPreparation | undefined;
    }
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
    readonly credentialRef: PreparationCredentialRef;
    readonly semanticInput: Readonly<Record<string, unknown>>;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<
  WorkerEnvironmentAccepted & {
    readonly authoredArtifactId: string;
    readonly pending?: PendingWorkerEnvironmentPreparation | undefined;
    readonly replayed: boolean;
  }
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
      credentialRef: input.credentialRef,
      semanticInput: input.semanticInput,
    },
    { signal: input.signal }
  );
  return { ...value, replayed };
}

export async function verifyPendingWorkerEnvironmentPrepareOffMain(
  dataRoot: string,
  input: {
    readonly workspaceId: string;
    readonly userId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly requestId: string;
    readonly authoredCandidate: WorkerEnvironmentCandidateRef;
    readonly originalAuth: PreparationCredentialRef;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<{ readonly valid: boolean; readonly hasResolvedArtifact: boolean }> {
  const target = await workspaceTarget(dataRoot, input.workspaceId, {
    access: 'read',
    signal: input.signal,
  });
  const paths = workspacePaths(dataRoot, input.workspaceId);
  return getCoreStorageClient(dataRoot).read(
    target,
    ops.verifyPendingPrepare,
    {
      workspaceId: input.workspaceId,
      caller: CORE_CALLER,
      ...paths,
      userId: input.userId,
      threadId: input.threadId,
      turnId: input.turnId,
      requestId: input.requestId,
      authoredCandidate: input.authoredCandidate,
      originalAuth: input.originalAuth,
    },
    { signal: input.signal }
  );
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
    readonly error: FailPrepareInput['error'];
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

/** The images of the direct preparations that have ended. */
export async function listEndedPreparationImagesOffMain(
  dataRoot: string,
  workspaceId: string,
  signal?: AbortSignal
): Promise<string[]> {
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'read', signal });
  const paths = workspacePaths(dataRoot, workspaceId);
  return getCoreStorageClient(dataRoot).read(
    target,
    ops.listEndedPreparations,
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
    readonly authentication?: AuditEvent['authentication'];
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
      ...(input.authentication ? { authentication: input.authentication } : {}),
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
    readonly authentication?: AuditEvent['authentication'];
    readonly threadId: string;
    readonly request: ActivateWorkerEnvironmentRequest;
    readonly response: ActivateWorkerEnvironmentResponse;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<{
  readonly artifactId: string;
  readonly requestId: string;
  readonly responseBodyJson: string;
}> {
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
      ...(input.authentication ? { authentication: input.authentication } : {}),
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

export async function closeInterruptedWorkerEnvironmentActivationsOffMain(
  dataRoot: string,
  workspaceId: string,
  signal?: AbortSignal
): Promise<void> {
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write', signal });
  const { contentRoot } = workspacePaths(dataRoot, workspaceId);
  await getCoreStorageClient(dataRoot).write(
    target,
    ops.closeInterruptedActivations,
    { workspaceId, caller: CORE_CALLER, contentRoot },
    { signal }
  );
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
): Promise<{ readonly storageRef: string; readonly purgeResult: PurgeResult } | null> {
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
    readonly purgeResult: PurgeResult;
    readonly semanticInput: Readonly<Record<string, unknown>>;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<{ readonly storageRef: string; readonly purgeResult: PurgeResult }> {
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
      purgeResult: input.purgeResult,
      semanticInput: input.semanticInput,
    },
    { signal: input.signal }
  );
  return value;
}
