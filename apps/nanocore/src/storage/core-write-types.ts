import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import type { SplitStorageOwner } from './migrate.js';

/** SQLite bind values that survive structured cloning without executable content. */
export type ControlSqlValue = string | number | bigint | Uint8Array | null;

/** One fully materialized SQLite row; no cursor crosses the worker boundary. */
export type ControlSqlRow = Record<string, ControlSqlValue>;

/**
 * One trusted, bounded SQLite statement in a local transition.
 */
export type ControlSqlStatement =
  | {
      readonly mode: 'run';
      readonly sql: string;
      readonly parameters: readonly ControlSqlValue[];
      readonly expectChanges?: number;
    }
  | {
      readonly mode: 'get';
      readonly sql: string;
      readonly parameters: readonly ControlSqlValue[];
      readonly expectRow?: 'present' | 'absent';
    };

/** A statement result, available to the caller only after durable outer COMMIT. */
export type ControlSqlResult =
  | { readonly mode: 'run'; readonly changes: number; readonly lastInsertRowid: number | bigint }
  | { readonly mode: 'get'; readonly row: ControlSqlRow | null };

/** Typed outcome returned by the public SQL write operation (`client.write`) (Oracle Ruling 4, S1c). */
export type CoreWriteSqlOutcome =
  | {
      readonly disposition: 'committed';
      readonly results: readonly ControlSqlResult[];
      readonly replyNotRetained: false;
    }
  | {
      readonly disposition: 'exact-replay';
      readonly results: readonly ControlSqlResult[];
      readonly replyNotRetained: false;
    }
  | {
      readonly disposition: 'exact-replay';
      readonly results: null;
      readonly replyNotRetained: true;
    };

/** Exact post-predecessor publication forecast on each affected filesystem. */
export type ControlPhysicalForecastFiles = {
  path: string;
  publicationBytes: number;
}[];

/** Closed native failure code, with no SQL text or bound values. */
export type ControlWorkerFailureCode =
  | 'invalid-request'
  | 'not-open'
  | 'busy'
  | 'precondition'
  | 'constraint'
  | 'sql-failed'
  | 'no-space'
  | 'unavailable'
  | 'commit-unknown'
  | 'migration_missing'
  | 'migration_failed'
  | 'migration_unsupported_core'
  | 'migration_unsupported_user'
  | 'migration_unsupported_workspace'
  | 'migration_unsupported_app'
  | 'owner-missing'
  | 'owner-unsupported'
  | 'owner-recovery-required'
  | 'integrity'
  | 'snapshot-preparation-failed';

/** Trusted caller-visible domain refusal shape across typed Core write operations. */
export type ControlWorkerDomainRefusal =
  | {
      readonly operation: 'resolved-agent-setup';
      readonly code: 'unsupported_retained_format';
    }
  | {
      readonly operation: Exclude<string, 'resolved-agent-setup'>;
      readonly code: string;
      readonly message: string;
      readonly status: number;
      readonly kind?: string | undefined;
      readonly reasonCode?: string | undefined;
      readonly reason?: string | undefined;
      readonly cause?: string | undefined;
      readonly errorName?: string | undefined;
      readonly exhaustedBound?: string | undefined;
      readonly details?: unknown;
      readonly appDetails?: {
        readonly path?: string | undefined;
        readonly limit?: string | undefined;
        readonly maximum?: number | undefined;
        readonly expectedRevision?: number | undefined;
        readonly currentRevision?: number | undefined;
      };
    };

/** Existing journals that require no app-specific recovery-copy callback. */
export type ControlInitializationScope = 'core' | 'user' | 'workspace';

/** Trusted composition data sent to the fixed journal/file for a split Server owner. */
export interface ServerOwnerDescriptor<
  Owner extends Exclude<SplitStorageOwner, 'discord'> = Exclude<SplitStorageOwner, 'discord'>,
> {
  readonly owner: Owner;
}

/** The canonical destination and its physical identity selected by an unscoped OPEN. */
export interface UnscopedOpenFile {
  readonly path: string;
  readonly parent: string;
  readonly leaf: string | null;
}

/** Closed private preparation input for the existing native provenance FIFO. */
export interface ControlProvenanceInput {
  readonly workspaceId: string;
  readonly turnId: string;
  readonly backend: {
    readonly kind: string;
    readonly placement: 'local' | 'remote' | 'unknown';
    readonly version: string | null;
  };
  readonly collectedAt: string;
  readonly environmentPackage: AgentEnvironmentPackage;
  readonly files: {
    readonly path: string;
    readonly relativePath: string;
    readonly dev: string;
    readonly ino: string;
    readonly byteLength: number;
    readonly sha256: string;
  }[];
  readonly normalizedBytes: number;
  readonly normalizedDigest: string;
}

/** Public typed operation names handled by the sealed Core write entry. */
export type CoreWriteOperationName =
  | 'access-token-lifecycle'
  | 'access-token-verification'
  | 'admin-recovery'
  | 'app-kernel'
  | 'automation-scanner'
  | 'backend-session'
  | 'better-auth'
  | 'boot-audit'
  | 'bootstrap-consume'
  | 'bootstrap-ensure'
  | 'capability'
  | 'checkpoint'
  | 'close'
  | 'communication-kernel'
  | 'communication-owner'
  | 'core-journal'
  | 'core-sharing'
  | 'evaluation-candidate'
  | 'event'
  | 'execution-attempt'
  | 'generative-presentation'
  | 'goal'
  | 'harness-lifecycle'
  | 'image.build'
  | 'item'
  | 'journal'
  | 'local-identity'
  | 'material'
  | 'nanohost-epoch-kernel'
  | 'nanohost-first-submission'
  | 'nanohost-owner'
  | 'nanohost-terminal-release'
  | 'nanohost-transport'
  | 'observation'
  | 'open'
  | 'pending'
  | 'private-workspace'
  | 'products'
  | 'project-cleanup'
  | 'provenance'
  | 'publication'
  | 'reclaim'
  | 'recovery-capture'
  | 'recovery-capture-pin'
  | 'recovery-cleanup'
  | 'recovery-history'
  | 'recovery-move-out'
  | 'recovery-safety'
  | 'recovery-seal'
  | 'recovery-source-reactivation'
  | 'recovery-target-preparation'
  | 'recovery-target-registration'
  | 'remote-mcp-audit'
  | 'repair-kernel'
  | 'resolved-agent-setup'
  | 'review'
  | 'runtime-policy-publication'
  | 'runtime-target'
  | 'schema-application'
  | 'scoped-notebook-sql'
  | 'security-trigger'
  | 'server-admin-token-default'
  | 'server-work-kernel'
  | 'server-work-owner'
  | 'shutdown'
  | 'shutdown-readers'
  | 'standalone-audit'
  | 'terminal'
  | 'thread-read-membership'
  | 'transition'
  | 'vault'
  | 'worker-control-evidence'
  | 'worker-control-final-status'
  | 'worker-control-heartbeat'
  | 'worker-control-record'
  | 'worker-image'
  | 'worker-storage-binding'
  | 'workspace-apply-plan'
  | 'workspace-backend-handoff'
  | 'workspace-baseline'
  | 'workspace-capture'
  | 'workspace-deletion'
  | 'workspace-queue-input'
  | 'workspace-recovery-decision'
  | 'workspace-review-decision'
  | 'workspace-review-finish'
  | 'workspace-stage-review'
  | 'workspace-takeover'
  | 'write';

/** Public open command payload (no wire version/id framing). */
export interface CoreWriteOpenCommand {
  readonly database: string;
  readonly operation: 'open';
  readonly path: string;
  readonly create: boolean;
  readonly initialize?: ControlInitializationScope;
  readonly productOwner?: unknown;
  readonly physicalScope?: unknown;
  readonly serverOwner?: ServerOwnerDescriptor;
  readonly migrateServerOwner?: true;
  readonly communicationExpiryPolicy?: SharedArrayBuffer;
  readonly dataRoot?: string;
  readonly contentMount?: unknown;
  readonly workspaceOpeningIdentity?: string;
  readonly workspaceAgentBootstrap?: unknown;
  readonly unscopedFile?: UnscopedOpenFile;
}

/**
 * Typed committed write disposition returned by typed Core write operations (`coreJournal`, `coreBootAudit`)
 * (ruling 4, 15:31Z/15:34Z SUP-ANSWER). Failures throw `ControlStoreWorkerError` whose `commit` field is final.
 */
export type CoreWriteOperationDisposition =
  | 'product-committed'
  | 'audit-only-committed'
  | 'no-change'
  | 'exact-replay';

/** Per-call generated execution/span/timing context for `image-intent` (never digested into caller request identity). */
export interface CoreWriteImageIntentContext {
  readonly executionId: string;
  readonly stepId: string;
  readonly invocationId: string;
  readonly traceId: string;
  readonly rootSpanId: string;
  readonly stepSpanId: string;
  readonly startTimeUnixNano: string;
  readonly deadlineUnixNano: string;
}

/**
 * Per-call runtime/diagnostic context carried alongside a frozen caller request on the posted
 * command (R1, R2). Excluded uniformly from `computeCanonicalOperationDigest` so identical caller
 * requests across retries or reopens share one deciding digest.
 */
export interface CoreWritePerCallContext {
  readonly nanoHostOwnerIdentity?: string | undefined;
  readonly observedAt?: string | undefined;
  readonly processWitness?: string | undefined;
  readonly imageIntent?: CoreWriteImageIntentContext | undefined;
}

/**
 * Typed admission result decided atomically inside the Core worker transaction for `image-intent`
 * (rulings 2, 4a, 6). `admission` distinguishes fresh commit vs exact replay; `stepState` reports
 * the current durable step state so dispatch never performs a follow-up read-decide-write.
 */
export interface CoreImageIntentAdmissionResult {
  readonly admission: 'fresh' | 'replay';
  readonly stepState: 'intent' | 'succeeded' | 'failed' | 'unknown';
  readonly invocationJson: string;
}

/** Validates and narrows one serialized `CoreImageIntentAdmissionResult` JSON payload. */
export function parseCoreImageIntentAdmissionResult(
  raw: unknown
): CoreImageIntentAdmissionResult | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== 3) return null;
  const { admission, stepState, invocationJson } = record;
  if (admission !== 'fresh' && admission !== 'replay') return null;
  if (
    stepState !== 'intent' &&
    stepState !== 'succeeded' &&
    stepState !== 'failed' &&
    stepState !== 'unknown'
  ) {
    return null;
  }
  if (typeof invocationJson !== 'string' || invocationJson.length === 0) return null;
  return { admission, stepState, invocationJson };
}

/** Typed committed outcome returned by `coreJournal` and `coreBootAudit`. */
export interface CoreWriteOperationOutcome<TResult = void> {
  readonly disposition: CoreWriteOperationDisposition;
  readonly productWritten: boolean;
  readonly auditWritten: boolean;
  readonly replyNotRetained: boolean;
  readonly result: TResult;
}
