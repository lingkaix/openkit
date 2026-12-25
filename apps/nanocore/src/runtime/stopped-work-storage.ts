import type { AdministratorCleanupHostCapacity } from '@openkit/app-api-schemas';
import {
  ActorRefSchema,
  AuditAuthenticationSchema,
  deriveEntityId,
  isSealedTurnTerminal,
  RequestIdSchema,
  responsibleUserIdForActor,
  TurnStatusSchema,
} from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import {
  ADMINISTRATOR_CLEANUP_MAX_BYTES,
  ADMINISTRATOR_CLEANUP_MAX_ENTRIES,
  ADMINISTRATOR_CLEANUP_SOURCE_OWNERS,
  ADMINISTRATOR_CLEANUP_SOURCES,
  type AdministratorCleanupItem,
  AdministratorCleanupItemSchema,
  type AdministratorCleanupSource,
  type AttemptAbandonment,
  AttemptAbandonmentScopeSchema,
} from '@openkit/protocol/retained';
import { z } from 'zod';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { isCurrentDeploymentAdministratorInTx, presentControlFacts } from '../auth/identity-tx.js';
import {
  compareWithEarlier,
  defineOwnerStorageOperations,
  onlyReceiptTells,
  type StorageAuthorityDecision,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
  type StoredIdempotencyReceipt,
} from '../storage/core-write-operation-table.js';
import {
  closeAttemptRow,
  hasSandboxReleaseHandoff,
} from '../storage/execution-turn-storage-ops.js';
import {
  authorizeServerCaller,
  parseStorageCaller,
  type StorageCaller,
} from '../storage/storage-caller.js';
import type { ApprovedStorageRefusalCode } from '../storage/storage-refusals.js';
import { ControlCoreSharingActorSchema } from '../storage/workspace-sharing-codecs.js';
import { listUnfinishedDeletions } from '../storage-operations/workspace.js';
import { readOpenInstructions } from './turn-steer-obligation-operations.js';

/*
 * What a stopped Worker left behind, and its logical end.
 *
 * Core can lose a Host in the middle of a Turn. The Turn then shows as interrupted, and its attempt
 * stays `closing` for as long as nobody proves what became of the Worker. While it is, the Thread takes
 * no new Turn. An administrator sees everything that is still held here, and can abandon the attempt.
 * That frees only the logical scopes. A Sandbox and a Volume stay held until the Host proves their end.
 */

const storageCaller = z.unknown().transform(parseStorageCaller);

function refuse(code: ApprovedStorageRefusalCode, check: string, stage: string): never {
  throw new StorageOperationRefusalError(code, { owner: 'Execution', check, stage });
}

function parse<T extends z.ZodType>(schema: T, payload: unknown, check: string): z.output<T> {
  const parsed = schema.safeParse(payload);
  return parsed.success ? parsed.data : refuse('invalid_request', check, 'validate');
}

// --- One stopped attempt ---------------------------------------------------------------------------

interface AttemptRow {
  readonly attemptId: string;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly launchId: string | null;
  readonly phase: 'open' | 'closing' | 'closed';
  readonly disposition: 'not_accepted' | 'accepted' | 'unknown';
  readonly terminalCause: string | null;
}

const ATTEMPT_COLUMNS = `attempt_id AS attemptId, workspace_id AS workspaceId, thread_id AS threadId,
  turn_id AS turnId, launch_id AS launchId, phase, disposition, terminal_cause AS terminalCause`;

/** The largest number of scopes that one answer names. */
const MAX_SCOPES = 5;

/** The physical claims of one attempt, as their owner recorded them. */
const HeldClaimsSchema = z.object({
  sandboxes: z.array(z.object({ id: z.string().min(1), state: z.string().min(1) })),
  volumes: z.array(
    z.object({ storageRef: z.string().min(1), state: z.string().min(1), revision: z.number() })
  ),
});
type HeldClaims = z.output<typeof HeldClaimsSchema>;

const refsOf = ({ sandboxes, volumes }: HeldClaims): string[] => [
  ...sandboxes.map(({ id }) => `sandbox:${id}`),
  ...volumes.map(({ storageRef }) => `volume:${storageRef}`),
];

/**
 * Reads what an abandonment of this attempt frees, what never arrived, and what stays held.
 *
 * The revision covers all of it, so a decision that somebody made on an older view does not apply.
 */
function abandonmentOf(
  core: StorageReadTx,
  host: StorageReadTx | undefined,
  attempt: AttemptRow
): { readonly choice: AttemptAbandonment; readonly held: HeldClaims } {
  const { attemptId, turnId, threadId, launchId, phase, disposition, terminalCause } = attempt;
  const sandboxes =
    host?.all<HeldClaims['sandboxes'][number]>(
      `SELECT sandbox_runtime_id AS id, lifecycle_state AS state
       FROM sandbox_runtime_records
       WHERE lifecycle_state <> 'stopped'
         AND (sandbox_runtime_id IN (
                SELECT sandbox_incarnation FROM sandbox_participants
                WHERE attempt_id = ? AND state <> 'disposed')
              OR sandbox_binding_ref IN (
                SELECT sandbox_binding_ref FROM worker_backend_sessions WHERE attempt_id = ?))
       ORDER BY sandbox_runtime_id`,
      attemptId,
      attemptId
    ) ?? [];
  const volumes =
    host?.all<HeldClaims['volumes'][number]>(
      `SELECT storage_ref AS storageRef, state, revision
       FROM worker_storage_bindings b
       WHERE state IN ('attached', 'unknown')
         AND (EXISTS (SELECT 1 FROM worker_storage_contributors c
                      WHERE c.storage_ref = b.storage_ref
                        AND c.attachment_generation = b.attachment_generation
                        AND c.reservation_launch_id = ?)
              OR EXISTS (SELECT 1 FROM sandbox_participants p
                         WHERE p.storage_ref = b.storage_ref
                           AND p.attachment_generation = b.attachment_generation
                           AND p.attempt_id = ? AND p.state <> 'disposed'))
       ORDER BY storage_ref`,
      launchId,
      attemptId
    ) ?? [];
  const areFilesCollected = sandboxes.some(({ id }) =>
    hasSandboxReleaseHandoff(core, id, attemptId)
  );
  const filesOf =
    volumes.length > 0
      ? volumes.map(({ storageRef }) => storageRef)
      : sandboxes.map(({ id }) => id);
  const scopes = [
    {
      scopeRef: `turn:${turnId}`,
      missingHandoffRefs: [
        ...(disposition === 'unknown' ? [`worker-result:${attemptId}`] : []),
        // Nobody proved that the Worker processed them. The attempt names each one, also afterwards.
        ...(readOpenInstructions(core, attemptId).length > 0
          ? [`worker-instructions:${attemptId}`]
          : []),
      ],
    },
    {
      scopeRef: `thread:${threadId}`,
      missingHandoffRefs: areFilesCollected ? [] : filesOf.map((ref) => `workspace-files:${ref}`),
    },
    ...(launchId === null ? [] : [{ scopeRef: `session:${launchId}`, missingHandoffRefs: [] }]),
  ];
  const remainingScopeRefs = refsOf({ sandboxes, volumes });
  if (remainingScopeRefs.length > MAX_SCOPES)
    refuse('recovery_required', 'attempt-abandon.remaining-scopes', 'load');
  const facts = { attemptId, phase, disposition, terminalCause, scopes, sandboxes, volumes };
  // 52 bits of the digest, so that the number is exact in JSON.
  const expectedRevision = Number.parseInt(sha256CanonicalJson(facts).slice(0, 13), 16) + 1;
  return {
    choice: { expectedRevision, scopes, remainingScopeRefs },
    held: { sandboxes, volumes },
  };
}

// --- The view ----------------------------------------------------------------------------------------

const CleanupViewInputSchema = z.strictObject({
  caller: storageCaller,
  observedAt: z.iso.datetime(),
  /** False when the store of the Host is lost. Its sources are then reported as unavailable. */
  isHostReadable: z.boolean(),
  /** What the connected Host reports now. Null while no Host is connected. */
  connectedHost: z
    .strictObject({ targetId: z.string().min(1), physicalEpoch: z.string().min(1) })
    .nullable(),
  /** Workspaces that this process refused to open, with the check that failed. */
  quarantined: z.array(
    z.strictObject({
      workspaceId: z.string().min(1),
      check: z.enum(['layout', 'database', 'records', 'recovery']),
    })
  ),
});
type CleanupViewInput = z.output<typeof CleanupViewInputSchema>;

type ItemState = AdministratorCleanupItem['state'];
type ItemTarget = AdministratorCleanupItem['target'];
type UnknownReason = Extract<AdministratorCleanupItem['evidence'], { kind: 'unknown' }>['reason'];

/** One record that still holds something, before it is checked against the public schema. */
interface Observation {
  readonly target: Record<string, unknown> & { readonly kind: ItemTarget['kind'] };
  readonly state: Record<string, unknown> & Partial<ItemState>;
  readonly updatedAt: string | null;
  /** The time at which its owner recorded the proof of its end, or why there is none. */
  readonly evidence: { readonly recordedAt: string } | UnknownReason;
  readonly abandonment?: AttemptAbandonment | undefined;
}

type IncompleteReason = 'count_limit' | 'byte_limit' | 'source_unavailable';

/**
 * What is still held. Each item is checked against its own schema when it is read, and
 * `administration.cleanup-read` checks the whole answer.
 */
interface CleanupView {
  readonly observedAt: string;
  readonly items: AdministratorCleanupItem[];
  readonly sources: {
    readonly source: AdministratorCleanupSource;
    readonly availability: 'available' | 'unavailable';
    readonly incomplete: boolean;
    readonly reasons: IncompleteReason[];
  }[];
  readonly incomplete: boolean;
  readonly hostCapacity?: AdministratorCleanupHostCapacity[] | undefined;
}

/** How the physical epoch of a record compares with the one that its Host reports now. */
type EpochRelation = 'same' | 'different' | 'unknown';
const epochRelation = (
  { connectedHost }: CleanupViewInput,
  record: { readonly runtimeTargetId: string; readonly originEpoch: string | null }
): EpochRelation =>
  !connectedHost || connectedHost.targetId !== record.runtimeTargetId || record.originEpoch === null
    ? 'unknown'
    : connectedHost.physicalEpoch === record.originEpoch
      ? 'same'
      : 'different';
const evidenceOfEpoch = (relation: EpochRelation): UnknownReason =>
  relation === 'same' ? 'missing' : relation === 'different' ? 'stale' : 'unavailable';

type SourceReader = (
  view: { readonly core: StorageReadTx; readonly host: StorageReadTx | undefined },
  input: CleanupViewInput,
  limit: number
) => readonly Observation[];

/** Reads each source. Only records that still hold something are shown, the most urgent ones first. */
const SOURCES: Readonly<Record<AdministratorCleanupSource, SourceReader>> = {
  'workspace-deletion': ({ core }, _input, limit) =>
    listUnfinishedDeletions(core, limit).map(({ workspaceId, requestId, phase, updatedAt }) => ({
      target: { kind: 'workspace-deletion', workspaceId, requestId },
      state: { phase, retainedStaging: false, cleanedAt: null },
      updatedAt,
      evidence: 'missing',
    })),

  'workspace-registry': ({ core }, { quarantined }, limit) => {
    const checkOf = new Map(quarantined.map(({ workspaceId, check }) => [workspaceId, check]));
    return core
      .all<{
        readonly workspaceId: string;
        readonly status: string;
        readonly revision: number;
        readonly updatedAt: string;
      }>(
        `SELECT workspace_id AS workspaceId, status, revision, updated_at AS updatedAt
         FROM workspace_registry
         WHERE status = 'retired' OR workspace_id IN (SELECT value FROM json_each(?))
         ORDER BY status = 'retired', updated_at, workspace_id
         LIMIT ?`,
        JSON.stringify([...checkOf.keys()]),
        limit
      )
      .map(({ workspaceId, status, revision, updatedAt }) => {
        const quarantineCheck = checkOf.get(workspaceId) ?? null;
        return {
          target: { kind: 'workspace-registry', workspaceId },
          state: {
            registryStatus: status,
            registryRevision: revision,
            quarantineCheck,
            retirement:
              status === 'retired' ? { dataRetained: true, storageReclaimed: false } : null,
          },
          updatedAt,
          evidence: quarantineCheck === null ? 'missing' : 'unavailable',
        };
      });
  },

  'execution-attempt': ({ core, host }, { isHostReadable }, limit) =>
    core
      .all<AttemptRow>(
        `SELECT ${ATTEMPT_COLUMNS} FROM scheduler_execution_attempts
         WHERE phase <> 'closed'
         ORDER BY phase = 'open', created_at, attempt_id
         LIMIT ?`,
        limit
      )
      .map((attempt) => {
        const { attemptId, workspaceId, threadId, turnId, launchId, phase, disposition } = attempt;
        return {
          target: { kind: 'execution-attempt', attemptId, workspaceId, threadId, turnId, launchId },
          state: { phase, disposition },
          updatedAt: null,
          evidence: disposition === 'unknown' ? 'unavailable' : 'missing',
          abandonment:
            phase === 'closing' && isHostReadable
              ? readableOrNone(() => abandonmentOf(core, host, attempt).choice)
              : undefined,
        };
      }),

  'backend-session': ({ host }, input, limit) =>
    (
      host?.all<{
        readonly attemptId: string;
        readonly workspaceId: string;
        readonly threadId: string;
        readonly turnId: string;
        readonly launchId: string;
        readonly state: string;
        readonly workspaceHandoffState: string;
        readonly physicalCleanedAt: string | null;
        readonly updatedAt: string;
        readonly runtimeTargetId: string;
        readonly originEpoch: string | null;
      }>(
        `SELECT s.attempt_id AS attemptId, s.workspace_id AS workspaceId, s.thread_id AS threadId,
                s.turn_id AS turnId, s.launch_id AS launchId, s.state,
                s.workspace_handoff_state AS workspaceHandoffState,
                s.physical_cleaned_at AS physicalCleanedAt, s.updated_at AS updatedAt,
                s.runtime_target_id AS runtimeTargetId, s.origin_physical_epoch AS originEpoch
         FROM worker_backend_sessions s
         WHERE s.state <> 'cleaned'
         ORDER BY s.updated_at, s.attempt_id
         LIMIT ?`,
        limit
      ) ?? []
    ).map(({ updatedAt, state, workspaceHandoffState, physicalCleanedAt, ...row }) => {
      const { runtimeTargetId, originEpoch, ...target } = row;
      const physicalEpochRelation = epochRelation(input, { runtimeTargetId, originEpoch });
      const isCleaned = state === 'physical-cleaned';
      return {
        target: { kind: 'backend-session', ...target },
        state: { state, workspaceHandoffState, physicalCleanedAt, physicalEpochRelation },
        updatedAt,
        evidence:
          isCleaned && physicalCleanedAt !== null
            ? { recordedAt: physicalCleanedAt }
            : isCleaned || physicalCleanedAt !== null
              ? 'contradictory'
              : evidenceOfEpoch(physicalEpochRelation),
      };
    }),

  'harness-handle': ({ host }, _input, limit) =>
    (
      host?.all<{
        readonly harnessHandleId: string;
        readonly launchId: string;
        readonly workspaceId: string;
        readonly threadId: string;
        readonly participantState: string;
        readonly turnOccupied: number;
        readonly cleanupState: string;
        readonly updatedAt: string;
      }>(
        `SELECT h.harness_handle_id AS harnessHandleId, h.launch_id AS launchId,
                h.workspace_id AS workspaceId, h.thread_id AS threadId, p.state AS participantState,
                p.turn_occupied AS turnOccupied, h.cleanup_state AS cleanupState,
                h.updated_at AS updatedAt
         FROM sandbox_participants p
         JOIN harness_handles h ON h.harness_handle_id = p.harness_handle_id
         WHERE p.state <> 'disposed'
         ORDER BY p.state = 'claimed', h.updated_at, h.harness_handle_id
         LIMIT ?`,
        limit
      ) ?? []
    ).map(({ updatedAt, participantState, turnOccupied, cleanupState, ...target }) => ({
      target: { kind: 'harness-handle', ...target },
      state: { participantState, turnOccupied: turnOccupied === 1, cleanupState },
      updatedAt,
      evidence: cleanupState === 'unknown' ? 'unavailable' : 'missing',
    })),

  'sandbox-runtime': ({ host }, input, limit) =>
    (
      host?.all<{
        readonly sandboxRuntimeId: string;
        readonly runtimeTargetId: string;
        readonly lifecycleState: string;
        readonly healthState: string;
        readonly drainState: string;
        readonly cleanupState: string;
        readonly originEpoch: string | null;
        readonly updatedAt: string;
      }>(
        `SELECT s.sandbox_runtime_id AS sandboxRuntimeId, s.runtime_target_id AS runtimeTargetId,
                s.lifecycle_state AS lifecycleState, s.health_state AS healthState,
                s.drain_state AS drainState, s.cleanup_state AS cleanupState,
                s.updated_at AS updatedAt, s.origin_physical_epoch AS originEpoch
         FROM sandbox_runtime_records s
         WHERE s.lifecycle_state <> 'stopped'
         ORDER BY s.lifecycle_state = 'open', s.updated_at, s.sandbox_runtime_id
         LIMIT ?`,
        limit
      ) ?? []
    ).map(({ updatedAt, sandboxRuntimeId, runtimeTargetId, originEpoch, ...record }) => {
      const physicalEpochRelation = epochRelation(input, { runtimeTargetId, originEpoch });
      const isUnknownHere =
        physicalEpochRelation === 'same' &&
        (record.cleanupState === 'unknown' || record.lifecycleState === 'lost');
      return {
        target: { kind: 'sandbox-runtime', sandboxRuntimeId, runtimeTargetId },
        state: { ...record, physicalEpochRelation },
        updatedAt,
        evidence: isUnknownHere ? 'unavailable' : evidenceOfEpoch(physicalEpochRelation),
      };
    }),

  'worker-storage': ({ host }, _input, limit) =>
    (
      host?.all<{
        readonly storageRef: string;
        readonly workspaceId: string;
        readonly runtimeTargetId: string;
        readonly state: string;
        readonly revision: number;
        readonly updatedAt: string;
      }>(
        `SELECT storage_ref AS storageRef, workspace_id AS workspaceId,
                runtime_target_id AS runtimeTargetId, state, revision, updated_at AS updatedAt
         FROM worker_storage_bindings
         WHERE state NOT IN ('idle', 'purged')
         ORDER BY state = 'attached', updated_at, storage_ref
         LIMIT ?`,
        limit
      ) ?? []
    ).map(({ updatedAt, state, revision, ...target }) => ({
      target: { kind: 'worker-storage', ...target },
      state: { state, revision, purgedAt: null },
      updatedAt,
      evidence: state === 'unknown' ? 'unavailable' : 'missing',
    })),
};

/** Sources that live in the store of the Host. */
const HOST_SOURCES: ReadonlySet<AdministratorCleanupSource> = new Set([
  'backend-session',
  'harness-handle',
  'sandbox-runtime',
  'worker-storage',
]);

/** Which source keeps its records when not all of them fit into one answer. */
const PRIORITY: readonly AdministratorCleanupSource[] = [
  'sandbox-runtime',
  'execution-attempt',
  'worker-storage',
  'backend-session',
  'harness-handle',
  'workspace-deletion',
  'workspace-registry',
];

/** Gives nothing when one damaged record would otherwise hide the rest of the view. */
function readableOrNone<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch (error) {
    if (error instanceof StorageOperationRefusalError) return undefined;
    throw error;
  }
}

function itemOf(
  source: AdministratorCleanupSource,
  observedAt: string,
  { target, state, updatedAt, evidence, abandonment }: Observation
): AdministratorCleanupItem | null {
  const sourceOwner = ADMINISTRATOR_CLEANUP_SOURCE_OWNERS[source];
  const parsed = AdministratorCleanupItemSchema.safeParse({
    source,
    sourceOwner,
    target,
    state,
    sourceUpdatedAt: updatedAt,
    observedAt,
    evidence:
      typeof evidence === 'string'
        ? { kind: 'unknown', reason: evidence }
        : { kind: 'recorded', ...evidence, reference: target },
    nextInspection: { kind: 'source-record', sourceOwner, target },
    ...(abandonment ? { abandonment } : {}),
  });
  return parsed.success ? parsed.data : null;
}

/** Reads Sandbox slot occupancy for every readable Host target, including targets with zero occupied slots. */
function readHostCapacity(
  host: StorageReadTx,
  input: CleanupViewInput
): AdministratorCleanupHostCapacity[] {
  const rows = host.all<{
    readonly runtimeTargetId: string;
    readonly slotCount: number;
    readonly occupiedSlots: number;
    readonly closingSlots: number;
    readonly heldUnprovedSlots: number;
  }>(
    `SELECT
       t.target_id AS runtimeTargetId,
       t.slot_count AS slotCount,
       COALESCE(SUM(CASE WHEN s.lifecycle_state <> 'stopped' THEN 1 ELSE 0 END), 0) AS occupiedSlots,
       COALESCE(SUM(CASE WHEN s.lifecycle_state = 'closing' THEN 1 ELSE 0 END), 0) AS closingSlots,
       COALESCE(SUM(CASE WHEN s.lifecycle_state = 'lost' OR (s.lifecycle_state <> 'stopped' AND s.cleanup_state = 'unknown') THEN 1 ELSE 0 END), 0) AS heldUnprovedSlots
     FROM nanohost_runtime_targets t
     LEFT JOIN sandbox_runtime_records s ON s.runtime_target_id = t.target_id
     GROUP BY t.target_id, t.slot_count
     ORDER BY t.target_id`
  );
  return rows.flatMap((row) => {
    const slotCount = Math.max(1, row.slotCount);
    if (
      !row.runtimeTargetId ||
      !Number.isInteger(slotCount) ||
      !Number.isInteger(row.occupiedSlots) ||
      !Number.isInteger(row.closingSlots) ||
      !Number.isInteger(row.heldUnprovedSlots) ||
      row.occupiedSlots < 0 ||
      row.closingSlots < 0 ||
      row.heldUnprovedSlots < 0 ||
      row.closingSlots + row.heldUnprovedSlots > row.occupiedSlots
    ) {
      return [];
    }
    return [
      {
        runtimeTargetId: row.runtimeTargetId,
        connected: input.connectedHost?.targetId === row.runtimeTargetId,
        slotCount,
        occupiedSlots: row.occupiedSlots,
        closingSlots: row.closingSlots,
        heldUnprovedSlots: row.heldUnprovedSlots,
      },
    ];
  });
}

/** Reads what is still held, within the limits of one answer. It says what it could not show. */
function readCleanupView(
  { tx: core, ownerTx: host }: StorageReadContext,
  input: CleanupViewInput
): CleanupView {
  const { observedAt, isHostReadable } = input;
  const hostReadable = isHostReadable && host !== undefined;
  const hostCapacity = hostReadable ? readHostCapacity(host, input) : undefined;
  const items = new Map<AdministratorCleanupSource, AdministratorCleanupItem[]>();
  const reasons = new Map<AdministratorCleanupSource, Set<IncompleteReason>>(
    ADMINISTRATOR_CLEANUP_SOURCES.map((source) => [source, new Set()])
  );
  let room = ADMINISTRATOR_CLEANUP_MAX_ENTRIES;
  for (const source of PRIORITY) {
    if (HOST_SOURCES.has(source) && !hostReadable) {
      reasons.get(source)!.add('source_unavailable');
      continue;
    }
    const found = SOURCES[source]({ core, host }, input, room + 1);
    if (found.length > room) reasons.get(source)!.add('count_limit');
    const shown = found.slice(0, room).map((record) => itemOf(source, observedAt, record));
    // A record that does not fit its schema is not shown, and its source says so.
    if (shown.includes(null)) reasons.get(source)!.add('source_unavailable');
    const readable = shown.filter((item) => item !== null);
    items.set(source, readable);
    room -= readable.length;
  }
  const answer = (): CleanupView => {
    const sources = ADMINISTRATOR_CLEANUP_SOURCES.map((source) => {
      const why = [...reasons.get(source)!];
      return {
        source,
        availability: why.includes('source_unavailable')
          ? ('unavailable' as const)
          : ('available' as const),
        incomplete: why.length > 0,
        reasons: why,
      };
    });
    return {
      observedAt,
      items: ADMINISTRATOR_CLEANUP_SOURCES.flatMap((source) => items.get(source) ?? []),
      sources,
      incomplete: sources.some(({ incomplete }) => incomplete),
      ...(hostCapacity !== undefined ? { hostCapacity } : {}),
    };
  };
  let view = answer();
  while (Buffer.byteLength(JSON.stringify(view)) > ADMINISTRATOR_CLEANUP_MAX_BYTES) {
    const source = PRIORITY.findLast((candidate) => items.get(candidate)?.length);
    if (!source) break;
    items.get(source)!.pop();
    reasons.get(source)!.add('byte_limit');
    view = answer();
  }
  return view;
}

// --- The abandonment ---------------------------------------------------------------------------------

const EndedTurnSchema = z.object({
  turnId: z.string().min(1),
  status: TurnStatusSchema.refine(isSealedTurnTerminal),
  completedAt: z.iso.datetime().nullable(),
});

const AbandonInputSchema = z.strictObject({
  /** The credential of the person who decides. The Core owner checks what it allows at this moment. */
  credential: ControlCoreSharingActorSchema,
  requestId: RequestIdSchema,
  actor: ActorRefSchema,
  authentication: AuditAuthenticationSchema.nullable(),
  attemptId: z.string().min(1),
  expectedRevision: z.number().int().positive(),
  scopes: z.array(AttemptAbandonmentScopeSchema).min(1).max(MAX_SCOPES),
  /** How the Turn ended. Its Workspace never changes an ended Turn. Null only to find a decision. */
  endedTurn: EndedTurnSchema.nullable(),
});
/** One abandonment that an administrator asks for. */
export type AbandonAttemptInput = z.output<typeof AbandonInputSchema>;

/**
 * What the Audit event of an abandonment keeps. It is the proof, and the answer to every repeat.
 *
 * The rows that it was decided on change later: a Host proves the end of a Sandbox, and the cleanup
 * goes on. So the event keeps what they said at the decision.
 */
const AbandonmentRecordSchema = z.object({
  attemptId: z.string().min(1),
  /** The digest of everything that the request decides. */
  requested: z.string().min(1),
  /** Each scope that is free now, what never arrived for it, and which fact below ended its writer. */
  released: z.array(AttemptAbandonmentScopeSchema.extend({ endedBy: z.enum(['turn', 'attempt']) })),
  proof: z.object({
    /** An ended Turn takes no more output, whatever its Worker still does. */
    turn: EndedTurnSchema,
    /** Core admits calls of a Worker only while its attempt is open. */
    attempt: z.object({
      phase: z.literal('closing'),
      disposition: z.enum(['not_accepted', 'accepted', 'unknown']),
      terminalCause: z.string().nullable(),
    }),
    /** What was known of the Worker process. It frees nothing. Null when no process was recorded. */
    workerSession: z
      .object({
        state: z.string().min(1),
        workspaceHandoffState: z.string().min(1),
        updatedAt: z.string().min(1),
      })
      .nullable(),
  }),
  /** The physical claims that stay held, as they were. */
  held: HeldClaimsSchema,
  remainingScopeRefs: z.array(z.string().min(1)),
});
type AbandonmentRecord = z.output<typeof AbandonmentRecordSchema>;

/** One abandonment that is done. */
export interface AttemptAbandonmentReceipt {
  readonly attemptId: string;
  readonly auditEventId: string;
  readonly remainingScopeRefs: readonly string[];
}

const ABANDONMENT_ACTION = 'scheduler.scoped-abandonment';

const abandonmentAuditId = ({ requestId }: Pick<AbandonAttemptInput, 'requestId'>) =>
  deriveEntityId('aud', [ABANDONMENT_ACTION, requestId]);

/** The same selection in one order, so that the order of a request means nothing. */
const inOrder = (scopes: AttemptAbandonment['scopes']) =>
  scopes
    .map(({ scopeRef, missingHandoffRefs }) => ({
      scopeRef,
      missingHandoffRefs: [...missingHandoffRefs].sort(),
    }))
    .sort((a, b) => (a.scopeRef < b.scopeRef ? -1 : 1));

type AbandonDecision = Pick<
  AbandonAttemptInput,
  'actor' | 'attemptId' | 'expectedRevision' | 'scopes'
>;

/** Everything that the request decides, and who decided it. */
const decisionOf = ({ actor, attemptId, expectedRevision, scopes }: AbandonDecision) => ({
  actor,
  attemptId,
  expectedRevision,
  scopes: inOrder(scopes),
});
const requestedBy = (decision: AbandonDecision) => sha256CanonicalJson(decisionOf(decision));

/**
 * The decision of an earlier request, or null when there is none.
 *
 * Its Audit event answers for it alone, because the live rows go on. So the event has to be whole: what
 * it says was requested, freed and still held has to agree with its own evidence. Otherwise nobody can
 * vouch for the answer.
 */
function readAbandonment(tx: StorageReadTx, auditEventId: string): AbandonmentRecord | null {
  const row = tx.get<{
    readonly actor: string | null;
    readonly expectedRevision: number;
    readonly summary: string;
  }>(
    `SELECT actor_json AS actor, resource_revision AS expectedRevision, summary
     FROM audit_events WHERE audit_event_id = ? AND action = ?`,
    auditEventId,
    ABANDONMENT_ACTION
  );
  if (!row) return null;
  const damaged = () => refuse('recovery_required', 'attempt-abandon.record', 'load');
  const actor = ActorRefSchema.safeParse(readJson(row.actor));
  const parsed = AbandonmentRecordSchema.safeParse(readJson(row.summary));
  if (!actor.success || !parsed.success) return damaged();
  const { attemptId, requested, released, proof, held, remainingScopeRefs } = parsed.data;
  const { expectedRevision } = row;
  const isWhole =
    requested ===
      requestedBy({ actor: actor.data, attemptId, expectedRevision, scopes: released }) &&
    released.every(
      ({ scopeRef, endedBy }) => (endedBy === 'turn') === (scopeRef === `turn:${proof.turn.turnId}`)
    ) &&
    sha256CanonicalJson(remainingScopeRefs) === sha256CanonicalJson(refsOf(held));
  return isWhole ? parsed.data : damaged();
}

function readJson(text: string | null): unknown {
  try {
    return text === null ? null : JSON.parse(text);
  } catch {
    return null;
  }
}

/** Only a person who administers the deployment at this moment decides, and reads the decision again. */
function authorizeAdministrator(
  { tx }: StorageReadContext,
  { credential }: AbandonAttemptInput
): StorageAuthorityDecision<{ readonly userId: string }> {
  const actor = presentControlFacts(credential);
  return isCurrentDeploymentAdministratorInTx(tx, actor)
    ? { allowed: true, grant: { userId: actor.userId } }
    : { allowed: false, refusal: 'forbidden' };
}

/** Storage operations about the work that a stopped Worker left behind. */
export const stoppedWorkStorageOperations = defineOwnerStorageOperations('Execution', {
  attemptWorkspace: {
    kind: 'read',
    op: 'execution.stopped-work.attempt-workspace',
    families: ['core'],
    validateInput: (payload: unknown) =>
      parse(
        z.strictObject({ caller: storageCaller, attemptId: z.string().min(1) }),
        payload,
        'attempt-workspace'
      ),
    bindSubject: () => 'core',
    authorize: (
      _ctx: StorageReadContext,
      { caller }: { readonly caller: StorageCaller; readonly attemptId: string }
    ) =>
      caller.kind === 'core'
        ? { allowed: true as const, grant: caller }
        : { allowed: false as const, refusal: 'forbidden' as const },
    validateOutput: (value: unknown) =>
      z
        .strictObject({
          workspaceId: z.string().min(1),
          threadId: z.string().min(1),
          turnId: z.string().min(1),
        })
        .nullable()
        .parse(value),
    handler: (
      { tx }: StorageReadContext,
      { attemptId }: { readonly attemptId: string }
    ): { workspaceId: string; threadId: string; turnId: string } | null =>
      tx.get(
        `SELECT workspace_id AS workspaceId, thread_id AS threadId, turn_id AS turnId
         FROM scheduler_execution_attempts WHERE attempt_id = ?`,
        attemptId
      ) ?? null,
  },

  cleanupView: {
    kind: 'read',
    op: 'execution.stopped-work.view',
    families: ['core'],
    readsOwnerOf: ({ isHostReadable }: CleanupViewInput) =>
      isHostReadable ? { scope: 'nanohost' as const } : null,
    validateInput: (payload: unknown): CleanupViewInput =>
      parse(CleanupViewInputSchema, payload, 'cleanup-view'),
    bindSubject: () => 'core',
    authorize: (_ctx: StorageReadContext, { caller }: CleanupViewInput) =>
      authorizeServerCaller(caller),
    validateOutput: (value: unknown) => value as CleanupView,
    handler: readCleanupView,
  },

  abandon: {
    kind: 'write',
    op: 'execution.stopped-work.abandon',
    families: ['core'],
    readsOwnerOf: () => ({ scope: 'nanohost' as const }),
    validateInput: (payload: unknown): AbandonAttemptInput => {
      const input = parse(AbandonInputSchema, payload, 'attempt-abandon');
      if (responsibleUserIdForActor(input.actor) !== input.credential.userId)
        refuse('invalid_request', 'attempt-abandon.actor', 'validate');
      const lists = [
        input.scopes.map(({ scopeRef }) => scopeRef),
        ...input.scopes.map(({ missingHandoffRefs }) => missingHandoffRefs),
      ];
      if (lists.some((list) => new Set(list).size !== list.length))
        refuse('invalid_request', 'attempt-abandon.duplicate', 'validate');
      return input;
    },
    bindSubject: () => 'core',
    authorize: authorizeAdministrator,
    validateOutput: (value: unknown) => value as AttemptAbandonmentReceipt,
    answer: {
      requested: (_ctx: StorageReadContext, input: AbandonAttemptInput) =>
        abandonmentAuditId(input),
      key: ({ auditEventId }: AttemptAbandonmentReceipt) => auditEventId,
      project: (tx: StorageReadTx, input: AbandonAttemptInput): AttemptAbandonmentReceipt => {
        const auditEventId = abandonmentAuditId(input);
        const record =
          readAbandonment(tx, auditEventId) ??
          refuse('recovery_required', 'attempt-abandon.audit', 'load');
        const { attemptId, requested, remainingScopeRefs } = record;
        if (requested !== requestedBy(input))
          refuse('recovery_required', 'attempt-abandon.request', 'load');
        return { attemptId, auditEventId, remainingScopeRefs };
      },
    },
    receipt: {
      mode: 'required',
      commandName: 'administration.attempt-abandon',
      keyFromInput: (input: AbandonAttemptInput) => ({
        requestId: input.requestId,
        scope: { kind: 'server' },
        semanticInput: decisionOf(input),
        responseKind: 'audit-event',
        responseId: abandonmentAuditId(input),
      }),
      authorizeReplay: authorizeAdministrator,
      // The Audit event is written with the abandonment, and it is kept longer than the receipt.
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        input: AbandonAttemptInput,
        expired: StoredIdempotencyReceipt | null
      ) => {
        const auditEventId = abandonmentAuditId(input);
        const earlier = readAbandonment(tx, auditEventId);
        return earlier
          ? compareWithEarlier(auditEventId, earlier.requested, requestedBy(input))
          : onlyReceiptTells(expired);
      },
    },
    handler: (ctx: StorageWriteContext, input: AbandonAttemptInput): void => {
      const { attemptId, expectedRevision, scopes, requestId, actor, authentication, endedTurn } =
        input;
      const attempt =
        ctx.readTx.get<AttemptRow>(
          `SELECT ${ATTEMPT_COLUMNS} FROM scheduler_execution_attempts WHERE attempt_id = ?`,
          attemptId
        ) ?? refuse('not_found', 'attempt-abandon.attempt', 'load');
      if (endedTurn?.turnId !== attempt.turnId)
        refuse('attempt_not_stopped', 'attempt-abandon.turn', 'load');
      const { choice: current, held } = abandonmentOf(ctx.readTx, ctx.ownerTx, attempt);
      if (current.expectedRevision !== expectedRevision)
        refuse('revision_conflict', 'attempt-abandon.revision', 'load');
      if (attempt.phase !== 'closing')
        refuse('attempt_not_stopped', 'attempt-abandon.phase', 'load');
      if (sha256CanonicalJson(inOrder(scopes)) !== sha256CanonicalJson(inOrder(current.scopes)))
        refuse('attempt_scopes_mismatch', 'attempt-abandon.scopes', 'load');
      const { workspaceId, threadId, turnId, launchId, phase, disposition, terminalCause } =
        attempt;
      const record: AbandonmentRecord = {
        attemptId,
        requested: requestedBy(input),
        released: inOrder(current.scopes).map((scope) => ({
          ...scope,
          endedBy: scope.scopeRef === `turn:${turnId}` ? 'turn' : 'attempt',
        })),
        proof: {
          turn: endedTurn,
          attempt: { phase, disposition, terminalCause },
          workerSession:
            ctx.ownerTx?.get<NonNullable<AbandonmentRecord['proof']['workerSession']>>(
              `SELECT state, workspace_handoff_state AS workspaceHandoffState, updated_at AS updatedAt
               FROM worker_backend_sessions WHERE attempt_id = ?`,
              attemptId
            ) ?? null,
        },
        held,
        remainingScopeRefs: current.remainingScopeRefs,
      };
      closeAttemptRow(ctx.tx, attemptId, 'abandoned');
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          auditEventId: abandonmentAuditId(input),
          workspaceId,
          threadId,
          turnId,
          launchId,
          requestId,
          actor,
          ...(authentication ? { authentication } : {}),
          category: 'command',
          action: ABANDONMENT_ACTION,
          resource: `attempt:${attemptId}`,
          resourceRevision: expectedRevision,
          outcome: 'succeeded',
          severity: 'warning',
          summary: JSON.stringify(record),
          now: new Date(ctx.now),
        })
      );
    },
  },
});
