import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import type { ServerRuntimeConfigV1 } from '@openkit/config-schema';
import { deriveEntityId, isEntityId, isRecord } from '@openkit/protocol';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { acquireDataRootLock, DataRootLockError } from '../bootstrap/lock.js';
import { classifyDataRootConfigAuthority } from '../config/boot-config.js';
import { serverRuntimeKindDescriptor } from '../config/config-kind-descriptors.js';
import { OperationError } from '../operation-error.js';
import {
  INITIAL_BROWSER_ORIGIN_KEY,
  parseInitialBrowserOrigin,
} from '../policy/config-publication-authority.js';
import { readAuditEventRowV1 } from '../policy/retained-records-v1.js';
import { getCoreStorageClient, shutdownCoreStorageClient } from '../storage/core-write-entry.js';
import { type CoreDb, openExistingCoreDbWithIntegrityCheck } from '../storage/db.js';
import { coreTarget } from '../storage/workspace-target.js';
import { configStorageOperations } from '../storage-operations/config.js';
import {
  createOpenKitAccessTokenSecret,
  hashOpenKitAccessTokenSecret,
  isOpenKitAccessTokenSecret,
} from './access-token.js';
import {
  ADMIN_RECOVERY_REQUIRED,
  AdminRecoveryError,
  recoveryAuditSummary,
  recoveryRequired,
} from './admin-recovery-native.js';
import { isCanonicalUserActive } from './canonical-user-records.js';
import { applyAdminRecoveryOffMain } from './identity-storage.js';

export { AdminRecoveryError } from './admin-recovery-native.js';

const MAX_RECOVERY_LIFETIME_MS = 24 * 60 * 60 * 1_000;
const MAX_RECOVERY_ENVELOPE_BYTES = 4_096;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const RECOVERY_ENVELOPE_KEYS = [
  'expiresAt',
  'kind',
  'ownerUserId',
  'requestId',
  'token',
  'tokenId',
] as const;

type RecoveryReplacementStage =
  | 'create-envelope'
  | 'inspect-envelope'
  | 'open-envelope'
  | 'parse-envelope';

/** Reports a bounded cause without changing the fixed recovery refusal if diagnostics fail. */
function logAdminRecoveryReplacement(stage: RecoveryReplacementStage, error: unknown): void {
  try {
    logRedactedErrorCause('admin_recovery_replaced_error', error, { stage });
  } catch {
    // Optional diagnostics cannot replace the original recovery refusal.
  }
}

/** Operator-safe active canonical User projection. */
export interface AdminRecoveryUser {
  /** Stable canonical User id. */
  userId: string;
  /** Normalized canonical email. */
  email: string;
  /** User-facing display name. */
  displayName: string;
}

/** Strict credential envelope published once for stopped-server recovery. */
export interface AdminRecoveryEnvelope {
  /** Envelope discriminator. */
  kind: 'openkit-admin-recovery';
  /** Output-path-owned recovery request id. */
  requestId: string;
  /** Durable OpenKit Token id. */
  tokenId: string;
  /** Active canonical User that owns the Token. */
  ownerUserId: string;
  /** Exact bounded Token expiry. */
  expiresAt: string;
  /** One-time OpenKit access-token secret. */
  token: string;
}

/** Operator-safe completed recovery summary. */
export interface AdminRecoverySummary {
  /** Durable OpenKit Token id. */
  tokenId: string;
  /** Active canonical User that owns the Token. */
  ownerUserId: string;
  /** Exact bounded Token expiry. */
  expiresAt: string;
  /** Immutable server AuditEvent id. */
  auditEventId: string;
  /** Terminal command result. */
  status: 'completed';
}

/** Operator-safe summary for setting or correcting the pre-bootstrap Server browser origin. */
export interface InitialBrowserOriginSummary {
  /** Exact configured `server.publicBaseUrl` origin. */
  origin: string;
  /** Previously configured `server.publicBaseUrl` origin, or null when unset. */
  previousOrigin: string | null;
  /** Committed `server.runtime/default` revision id. */
  revisionId: string;
  /** Previous `server.runtime/default` head revision id. */
  predecessorId: string | null;
  /** Canonical digest of the committed `server.runtime/default` document. */
  documentDigest: string;
  /** Linked durable `permission_decisions` id. */
  decisionId: string;
  /** Linked reciprocal system `audit_events` id. */
  auditEventId: string;
  /** Whether the answer replayed an earlier completed operator request id. */
  replayed: boolean;
  /** Terminal command result. */
  status: 'completed';
}

/** Observable stopped-server recovery phases used only by process-local tests. */
export type OpenKitOperatorPhase =
  | 'locked'
  | 'file-written'
  | 'file-durable'
  | 'file-published'
  | 'transaction-committed';

/** Testable sinks, clock, and crash-boundary observer for the stopped-server operator. */
export interface OpenKitOperatorOptions {
  /** Current wall clock. */
  now?: () => Date;
  /** Standard-output sink. */
  write?: (line: string) => void;
  /** Synchronous phase observer used to inject process-local crash failures. */
  onPhase?: (phase: OpenKitOperatorPhase) => void;
}

interface RecoveryInput {
  dataRoot: string;
  ownerUserId: string;
  expiresAt: string;
  outputPath: string;
  confirmation: string;
}

interface RecoveryTokenRow {
  token_id: string;
  token_hash: string;
  owner_user_id: string;
  scope: string;
  workspace_count: number;
  status: string;
  expires_at: string;
  revoked_at: string | null;
  predecessor_token_id: string | null;
  rotated_grace_expires_at: string | null;
}

interface RecoveryAuditRow {
  audit_event_id: string;
  workspace_id: string | null;
  protocol_version: string | null;
  thread_id: string | null;
  turn_id: string | null;
  item_id: string | null;
  capability_call_id: string | null;
  permission_decision_id: string | null;
  vault_grant_id: string | null;
  request_id: string | null;
  actor_json: string | null;
  subject_json: string | null;
  agent_id: string | null;
  launch_id: string | null;
  category: string;
  action: string;
  resource: string | null;
  outcome: string;
  severity: string;
  summary: string;
  error_code: string | null;
  resource_revision: number | null;
}

/** Runs one stopped-server OpenKit operator command. */
export async function runOpenKitOperatorCli(
  argv: readonly string[],
  options: OpenKitOperatorOptions = {}
): Promise<readonly AdminRecoveryUser[] | AdminRecoverySummary | InitialBrowserOriginSummary> {
  if (argv[0] === 'bootstrap' && argv[1] === 'set-browser-origin') {
    const flags = parseFlagsWithOptional(
      argv.slice(2),
      ['--data-root', '--origin'],
      ['--request-id']
    );
    const dataRoot = requireAbsolutePath(flags['--data-root']!, 'data-root');
    const origin = parseInitialBrowserOrigin(flags['--origin']);
    if (!origin) {
      throw invalidRequest(
        'Initial browser origin must be an exact http:// or https:// origin with no wildcard, path, query, fragment, or credentials.'
      );
    }
    const requestId = flags['--request-id'] ?? randomUUID();
    if (!UUID_PATTERN.test(requestId)) {
      throw invalidRequest('Initial browser origin request id must be a canonical UUID.');
    }
    return runLocked(
      dataRoot,
      options,
      () => setInitialBrowserOriginOffMain(dataRoot, { origin, requestId }),
      true
    );
  }

  if (argv[0] === 'admin' && argv[1] === 'recovery-users') {
    const flags = parseFlags(argv.slice(2), ['--data-root']);
    const dataRoot = requireAbsolutePath(flags['--data-root']!, 'data-root');

    return runLocked(dataRoot, options, (coreDb) => {
      const users = coreDb.sqlite
        .prepare(
          `SELECT id AS userId, lower(trim(email)) AS email, display_name AS displayName
           FROM users
           WHERE status = 'active'
           ORDER BY id`
        )
        .all() as AdminRecoveryUser[];
      if (users.some((user) => !isEntityId('usr', user.userId))) throw recoveryRequired();
      return users;
    });
  }

  if (argv[0] === 'admin' && argv[1] === 'recover-access') {
    const flags = parseFlags(argv.slice(2), [
      '--data-root',
      '--owner-user-id',
      '--expires-at',
      '--output',
      '--confirm',
    ]);
    const input: RecoveryInput = {
      dataRoot: requireAbsolutePath(flags['--data-root']!, 'data-root'),
      ownerUserId: flags['--owner-user-id']!,
      expiresAt: requireCanonicalInstant(flags['--expires-at']!),
      outputPath: requireAbsolutePath(flags['--output']!, 'output'),
      confirmation: flags['--confirm']!,
    };

    requireRecoveryConfirmation(input);
    return runLocked(
      input.dataRoot,
      options,
      (coreDb) => recoverAdminAccess(coreDb, input, options),
      true
    );
  }

  throw invalidRequest('Unsupported openkit-operator command.');
}

/** Holds the existing data-root lock through database close and stdout completion. */
async function runLocked<T>(
  dataRoot: string,
  options: OpenKitOperatorOptions,
  command: (coreDb: CoreDb) => T | Promise<T>,
  nativeRecovery = false
): Promise<T> {
  let lock: ReturnType<typeof acquireDataRootLock>;
  try {
    lock = acquireDataRootLock(dataRoot, { bootId: `operator-${randomUUID()}` });
  } catch (error) {
    if (error instanceof DataRootLockError) {
      throw new AdminRecoveryError('data_root_locked', 'The NanoCore data root is locked.', {
        cause: error,
      });
    }
    throw error;
  }

  try {
    options.onPhase?.('locked');
    const coreDb = openExistingCoreDbWithIntegrityCheck(dataRoot);
    let result: T;
    try {
      try {
        result = await command(coreDb);
      } finally {
        coreDb.sqlite.close();
      }
    } finally {
      if (nativeRecovery) {
        await shutdownCoreStorageClient(dataRoot, { drain: true });
      }
    }
    (options.write ?? ((line) => process.stdout.write(line)))(`${JSON.stringify(result)}\n`);
    return result;
  } finally {
    lock.release();
  }
}

/** Creates or exactly resumes one file-first administrator recovery attempt. */
async function recoverAdminAccess(
  coreDb: CoreDb,
  input: RecoveryInput,
  options: OpenKitOperatorOptions
): Promise<AdminRecoverySummary> {
  const now = options.now?.() ?? new Date();
  const expectedRequestId = recoveryRequestId(input.outputPath);
  const expectedTokenId = recoveryTokenId(input.outputPath);
  const ownerIsActive = isCanonicalUserActive(coreDb, input.ownerUserId);
  let fileDescriptor = openExistingRecoveryFile(input.outputPath);
  try {
    if (!ownerIsActive) {
      if (
        fileDescriptor !== null ||
        readRecoveryToken(coreDb, expectedTokenId) ||
        readRecoveryAudits(coreDb, expectedRequestId).length > 0
      ) {
        throw recoveryRequired();
      }
      throw invalidRequest('Administrator recovery requires one active canonical User.');
    }

    let envelope: AdminRecoveryEnvelope;
    if (fileDescriptor === null) {
      assertFirstRecoveryExpiry(input.expiresAt, now);
      envelope = {
        kind: 'openkit-admin-recovery',
        requestId: expectedRequestId,
        tokenId: expectedTokenId,
        ownerUserId: input.ownerUserId,
        expiresAt: input.expiresAt,
        token: createOpenKitAccessTokenSecret(),
      };
      assertRecoveryStateAbsent(coreDb, envelope);
      fileDescriptor = createRecoveryFile(input.outputPath);
      publishRecoveryEnvelope(fileDescriptor, input.outputPath, envelope, options.onPhase);
      options.onPhase?.('file-published');
    } else {
      envelope = readRecoveryEnvelope(fileDescriptor, input.outputPath);
      if (
        envelope.requestId !== expectedRequestId ||
        envelope.tokenId !== expectedTokenId ||
        envelope.ownerUserId !== input.ownerUserId ||
        envelope.expiresAt !== input.expiresAt
      ) {
        throw recoveryRequired();
      }
    }

    const token = readRecoveryToken(coreDb, envelope.tokenId);
    const audits = readRecoveryAudits(coreDb, envelope.requestId);
    if (!token && audits.length === 0) {
      if (!isValidInactiveRecoveryExpiry(envelope.expiresAt, now)) {
        throw recoveryRequired();
      }
      syncRecoveryFile(fileDescriptor, input.outputPath, options.onPhase);
      const summary = await commitRecovery(coreDb, envelope, now);
      assertRecoveryFileIdentity(fileDescriptor, input.outputPath);
      options.onPhase?.('transaction-committed');
      return summary;
    }

    if (!token || audits.length !== 1) throw recoveryRequired();
    assertCompletedRecovery(envelope, token, audits[0]!);
    assertRecoveryFileIdentity(fileDescriptor, input.outputPath);
    return recoverySummary(envelope, audits[0]!.audit_event_id);
  } finally {
    if (fileDescriptor !== null) closeSync(fileDescriptor);
  }
}

/** Commits the pre-published Token and AuditEvent atomically off-Main. */
async function commitRecovery(
  coreDb: CoreDb,
  envelope: AdminRecoveryEnvelope,
  now: Date
): Promise<AdminRecoverySummary> {
  try {
    const auditEventId = await applyAdminRecoveryOffMain(coreDb.dataRoot, {
      requestId: envelope.requestId,
      tokenId: envelope.tokenId,
      ownerUserId: envelope.ownerUserId,
      tokenHash: hashOpenKitAccessTokenSecret(envelope.token),
      issuedAt: now.toISOString(),
      expiresAt: envelope.expiresAt,
    });
    return recoverySummary(envelope, auditEventId);
  } catch (error) {
    if (error instanceof OperationError && error.code === 'recovery_required') {
      throw new AdminRecoveryError('recovery_required', ADMIN_RECOVERY_REQUIRED, { cause: error });
    }
    throw error;
  }
}

/** Rejects any pre-existing durable state before first file publication. */
function assertRecoveryStateAbsent(coreDb: CoreDb, envelope: AdminRecoveryEnvelope): void {
  if (
    readRecoveryToken(coreDb, envelope.tokenId) ||
    readRecoveryAudits(coreDb, envelope.requestId).length > 0
  ) {
    throw recoveryRequired();
  }
}

/** Verifies the exact durable state for a completed same-path retry. */
function assertCompletedRecovery(
  envelope: AdminRecoveryEnvelope,
  token: RecoveryTokenRow,
  audit: RecoveryAuditRow
): void {
  if (
    token.token_id !== envelope.tokenId ||
    token.token_hash !== hashOpenKitAccessTokenSecret(envelope.token) ||
    token.owner_user_id !== envelope.ownerUserId ||
    token.scope !== 'server-admin' ||
    token.workspace_count !== 0 ||
    token.status !== 'active' ||
    token.expires_at !== envelope.expiresAt ||
    token.revoked_at !== null ||
    token.predecessor_token_id !== null ||
    token.rotated_grace_expires_at !== null ||
    audit.workspace_id !== null ||
    audit.protocol_version !== null ||
    audit.thread_id !== null ||
    audit.turn_id !== null ||
    audit.item_id !== null ||
    audit.capability_call_id !== null ||
    audit.permission_decision_id !== null ||
    audit.vault_grant_id !== null ||
    audit.request_id !== envelope.requestId ||
    audit.category !== 'system' ||
    audit.action !== 'auth.admin-recovery.issue' ||
    audit.resource !== `auth-token:${envelope.tokenId}` ||
    audit.outcome !== 'succeeded' ||
    audit.severity !== 'info' ||
    audit.summary !== recoveryAuditSummary(envelope.expiresAt) ||
    audit.error_code !== null ||
    audit.agent_id !== null ||
    audit.launch_id !== null ||
    audit.resource_revision !== null ||
    !isExactActor(audit.actor_json, 'system', 'openkit-operator') ||
    !isExactActor(audit.subject_json, 'user', envelope.ownerUserId)
  ) {
    throw recoveryRequired();
  }
}

/** Reads one Token row without exposing it outside the recovery implementation. */
function readRecoveryToken(coreDb: CoreDb, tokenId: string): RecoveryTokenRow | undefined {
  return coreDb.sqlite
    .prepare(
      `SELECT t.token_id, t.token_hash, t.owner_user_id, t.scope,
              (SELECT count(*) FROM token_workspaces tw WHERE tw.token_id = t.token_id) AS workspace_count,
              t.status, t.expires_at, t.revoked_at, t.predecessor_token_id, t.rotated_grace_expires_at
       FROM openkit_access_tokens AS t
       WHERE t.token_id = ?`
    )
    .get(tokenId) as RecoveryTokenRow | undefined;
}

/** Reads every AuditEvent that claims one recovery request identity. */
function readRecoveryAudits(coreDb: CoreDb, requestId: string): RecoveryAuditRow[] {
  const rows = coreDb.sqlite
    .prepare(
      `SELECT *
       FROM audit_events
       WHERE request_id = ?`
    )
    .all(requestId) as RecoveryAuditRow[];
  for (const row of rows) readAuditEventRowV1(row);
  return rows;
}

/** Opens an existing non-link recovery file or reports an absent path. */
function openExistingRecoveryFile(path: string): number | null {
  let fileDescriptor: number | null = null;
  try {
    fileDescriptor = openSync(path, constants.O_RDWR | constants.O_NOFOLLOW);
    assertRecoveryFileIdentity(fileDescriptor, path);
    return fileDescriptor;
  } catch (error) {
    if (fileDescriptor !== null) closeSync(fileDescriptor);
    if (isNodeError(error, 'ENOENT')) return null;
    if (error instanceof AdminRecoveryError) throw error;
    logAdminRecoveryReplacement('open-envelope', error);
    throw new AdminRecoveryError('recovery_required', ADMIN_RECOVERY_REQUIRED, { cause: error });
  }
}

/** Creates the exact recovery path once without following a final symlink. */
function createRecoveryFile(path: string): number {
  try {
    return openSync(
      path,
      constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW,
      0o600
    );
  } catch (error) {
    logAdminRecoveryReplacement('create-envelope', error);
    throw new AdminRecoveryError('recovery_required', ADMIN_RECOVERY_REQUIRED, { cause: error });
  }
}

/** Publishes and durably syncs one complete credential envelope. */
function publishRecoveryEnvelope(
  fileDescriptor: number,
  path: string,
  envelope: AdminRecoveryEnvelope,
  onPhase: OpenKitOperatorOptions['onPhase']
): void {
  fchmodSync(fileDescriptor, 0o600);
  writeFileSync(fileDescriptor, `${JSON.stringify(envelope)}\n`, 'utf8');
  onPhase?.('file-written');
  syncRecoveryFile(fileDescriptor, path, onPhase);
}

/** Re-establishes file-first durability before every inactive-envelope commit. */
function syncRecoveryFile(
  fileDescriptor: number,
  path: string,
  onPhase: OpenKitOperatorOptions['onPhase']
): void {
  assertRecoveryFileIdentity(fileDescriptor, path);
  fsyncSync(fileDescriptor);
  assertRecoveryFileIdentity(fileDescriptor, path);

  const parent = openSync(
    dirname(path),
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
  );
  try {
    fsyncSync(parent);
  } finally {
    closeSync(parent);
  }
  assertRecoveryFileIdentity(fileDescriptor, path);
  onPhase?.('file-durable');
}

/** Parses one strict bounded UTF-8 credential envelope. */
function readRecoveryEnvelope(fileDescriptor: number, path: string): AdminRecoveryEnvelope {
  assertRecoveryFileIdentity(fileDescriptor, path);
  const buffer = Buffer.alloc(MAX_RECOVERY_ENVELOPE_BYTES + 1);
  const bytesRead = readSync(fileDescriptor, buffer, 0, buffer.length, 0);
  if (bytesRead === 0 || bytesRead > MAX_RECOVERY_ENVELOPE_BYTES) {
    throw recoveryRequired();
  }
  const bytes = buffer.subarray(0, bytesRead);

  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch (error) {
    logAdminRecoveryReplacement('parse-envelope', error);
    throw new AdminRecoveryError('recovery_required', ADMIN_RECOVERY_REQUIRED, { cause: error });
  }
  if (!isRecord(value)) throw recoveryRequired();
  const keys = Object.keys(value).sort();
  if (
    keys.length !== RECOVERY_ENVELOPE_KEYS.length ||
    keys.some((key, index) => key !== RECOVERY_ENVELOPE_KEYS[index]) ||
    value.kind !== 'openkit-admin-recovery' ||
    typeof value.requestId !== 'string' ||
    !UUID_PATTERN.test(value.requestId) ||
    typeof value.tokenId !== 'string' ||
    !isEntityId('tok', value.tokenId) ||
    typeof value.ownerUserId !== 'string' ||
    !isEntityId('usr', value.ownerUserId) ||
    typeof value.expiresAt !== 'string' ||
    canonicalInstantOrNull(value.expiresAt) === null ||
    typeof value.token !== 'string' ||
    !isOpenKitAccessTokenSecret(value.token)
  ) {
    throw recoveryRequired();
  }
  assertRecoveryFileIdentity(fileDescriptor, path);
  return value as unknown as AdminRecoveryEnvelope;
}

/** Proves that the open descriptor still owns the exact protected output path. */
function assertRecoveryFileIdentity(fileDescriptor: number, path: string): void {
  let descriptor: ReturnType<typeof fstatSync>;
  let target: ReturnType<typeof lstatSync>;
  try {
    descriptor = fstatSync(fileDescriptor);
    target = lstatSync(path);
  } catch (error) {
    logAdminRecoveryReplacement('inspect-envelope', error);
    throw new AdminRecoveryError('recovery_required', ADMIN_RECOVERY_REQUIRED, { cause: error });
  }
  if (
    !descriptor.isFile() ||
    !target.isFile() ||
    descriptor.dev !== target.dev ||
    descriptor.ino !== target.ino ||
    descriptor.nlink !== 1 ||
    target.nlink !== 1 ||
    (descriptor.mode & 0o777) !== 0o600 ||
    (target.mode & 0o777) !== 0o600
  ) {
    throw recoveryRequired();
  }
}

/** Requires a valid first-attempt expiry before output mutation. */
function assertFirstRecoveryExpiry(expiresAt: string, now: Date): void {
  if (!isValidInactiveRecoveryExpiry(expiresAt, now)) {
    throw invalidRequest('Recovery expiry must be future and no later than 24 hours.');
  }
}

/** Checks a future recovery expiry through the exact 24-hour boundary. */
function isValidInactiveRecoveryExpiry(expiresAt: string, now: Date): boolean {
  const expiry = Date.parse(expiresAt);
  return expiry > now.getTime() && expiry <= now.getTime() + MAX_RECOVERY_LIFETIME_MS;
}

/** Requires byte-for-byte confirmation of the owner and expiry mutation. */
function requireRecoveryConfirmation(input: RecoveryInput): void {
  if (input.confirmation !== `issue-server-admin-token:${input.ownerUserId}:${input.expiresAt}`) {
    throw invalidRequest('Administrator recovery confirmation does not match.');
  }
}

/** Sets or corrects `server.publicBaseUrl` through the standing Server apply path before bootstrap. */
async function setInitialBrowserOriginOffMain(
  dataRoot: string,
  input: { readonly origin: string; readonly requestId: string }
): Promise<InitialBrowserOriginSummary> {
  const authority = classifyDataRootConfigAuthority(dataRoot, { hasActiveS2Config: true });
  if (authority !== 's2-sqlite') {
    throw new AdminRecoveryError(
      'unconverted_mixed_root',
      'Initial browser origin requires a current S2 Server Data Root without legacy config/server.jsonc.'
    );
  }
  const client = getCoreStorageClient(dataRoot);
  const target = coreTarget(dataRoot);
  const current = await client.read(
    target,
    configStorageOperations.ops.readHeadOrRevisionWithGenerationCore,
    { key: INITIAL_BROWSER_ORIGIN_KEY }
  );
  if (!current.selected || current.selected.removed || !current.selected.document) {
    throw new AdminRecoveryError(
      'recovery_required',
      'Server runtime configuration head is absent or unreadable.'
    );
  }
  const currentDoc = current.selected.document as ServerRuntimeConfigV1;
  const previousOrigin = currentDoc.server?.publicBaseUrl ?? null;
  const nextDoc = serverRuntimeKindDescriptor.parseDocument(
    {
      ...currentDoc,
      server: {
        ...(currentDoc.server ?? {}),
        publicBaseUrl: input.origin,
      },
    },
    INITIAL_BROWSER_ORIGIN_KEY
  ).document;
  const text = serverRuntimeKindDescriptor.formatExportText(nextDoc);
  const reason =
    previousOrigin === null
      ? 'Host operator set initial server.publicBaseUrl before administrator bootstrap.'
      : 'Host operator updated initial server.publicBaseUrl before administrator bootstrap.';
  try {
    const result = await client.write(
      target,
      configStorageOperations.ops.applyInitialBrowserOriginCore,
      {
        requestId: input.requestId,
        origin: input.origin,
        expectedRevisionId: current.selected.revisionId,
        targetGeneration: current.targetGeneration,
        text,
        reason,
      }
    );
    const revision = result.value.revision;
    if (!revision.decisionId) {
      throw new AdminRecoveryError(
        'recovery_required',
        'Initial browser origin revision is missing its linked permission decision.'
      );
    }
    return {
      origin: input.origin,
      previousOrigin,
      revisionId: revision.revisionId,
      predecessorId: revision.predecessorId,
      documentDigest: revision.documentDigest,
      decisionId: revision.decisionId,
      auditEventId: revision.auditEventId,
      replayed: result.replayed,
      status: 'completed',
    };
  } catch (error) {
    if (error instanceof AdminRecoveryError) throw error;
    if (error instanceof OperationError) {
      if (error.code === 'forbidden' || error.status === 403) {
        throw new AdminRecoveryError(
          'bootstrap_unavailable',
          'Initial browser origin can only be set by the locked host operator on a Server Data Root before administrator bootstrap completes.',
          { cause: error }
        );
      }
      if (error.code === 'conflict' || error.status === 409) {
        throw new AdminRecoveryError('conflict', error.message, { cause: error });
      }
      if (error.code === 'invalid_request' || error.status === 400) {
        throw new AdminRecoveryError('invalid_request', error.message, { cause: error });
      }
      throw new AdminRecoveryError(error.code, error.message, { cause: error });
    }
    throw error;
  }
}

/** Parses an exact set of required CLI flags in any order. */
function parseFlags(argv: readonly string[], expected: readonly string[]): Record<string, string> {
  return parseFlagsWithOptional(argv, expected, []);
}

/** Parses required and optional CLI flags in any order, refusing unknown or repeated flags. */
function parseFlagsWithOptional(
  argv: readonly string[],
  required: readonly string[],
  optional: readonly string[]
): Record<string, string> {
  if (argv.length % 2 !== 0) {
    throw invalidRequest('Operator command arguments are incomplete.');
  }
  const allowed = new Set([...required, ...optional]);
  const values: Record<string, string> = {};
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (!flag || !allowed.has(flag) || !value || flag in values) {
      throw invalidRequest('Operator command arguments are invalid.');
    }
    values[flag] = value;
  }
  for (const flag of required) {
    if (!(flag in values)) {
      throw invalidRequest('Operator command arguments are incomplete.');
    }
  }
  return values;
}

/** Requires one absolute path without echoing it in an error. */
function requireAbsolutePath(value: string, label: string): string {
  if (!isAbsolute(value)) {
    throw invalidRequest(`Administrator recovery requires an absolute ${label}.`);
  }
  return value;
}

/** Requires the repository's canonical UTC millisecond timestamp form. */
function requireCanonicalInstant(value: string): string {
  if (canonicalInstantOrNull(value) === null) {
    throw invalidRequest('Administrator recovery expiry must be a canonical UTC instant.');
  }
  return value;
}

/** Returns one canonical instant or null without surfacing envelope content. */
function canonicalInstantOrNull(value: string): string | null {
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString() === value
    ? value
    : null;
}

/** Derives the unique request UUID from the exact output path without storing the path. */
function recoveryRequestId(outputPath: string): string {
  return recoveryIdentity('request', outputPath);
}

/** Derives the canonical Token identity from the exact immutable recovery request under its declared owner name. */
function recoveryTokenId(outputPath: string): string {
  return deriveEntityId('tok', ['admin_recovery', recoveryRequestId(outputPath)]);
}

/** Derives one stable RFC 4122 UUIDv5-shaped identity without storing the path. */
function recoveryIdentity(domain: 'request', outputPath: string): string {
  const hash = createHash('sha256')
    .update(`openkit-admin-recovery:${domain}\0`)
    .update(outputPath)
    .digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

/** Produces the only non-secret completion projection. */
function recoverySummary(
  envelope: AdminRecoveryEnvelope,
  auditEventId: string
): AdminRecoverySummary {
  return {
    tokenId: envelope.tokenId,
    ownerUserId: envelope.ownerUserId,
    expiresAt: envelope.expiresAt,
    auditEventId,
    status: 'completed',
  };
}

/** Compares known historical attribution facts; descriptive additions are not recovery authority. */
function isExactActor(json: string | null, kind: 'system' | 'user', id: string): boolean {
  if (!json) return false;
  try {
    const value = JSON.parse(json) as unknown;
    if (!isRecord(value) || value.kind !== kind || value.id !== id) return false;
    return kind === 'system' ? value.responsibleUserId === null : true;
  } catch {
    return false;
  }
}

/** Checks one Node filesystem error code. */
function isNodeError(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

/** Creates one stable argument error. */
function invalidRequest(message: string): AdminRecoveryError {
  return new AdminRecoveryError('invalid_request', message);
}
