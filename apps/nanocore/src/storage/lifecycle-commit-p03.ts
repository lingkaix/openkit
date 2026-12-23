import {
  type CoreObjectContract,
  type CoreObjectName,
  type CoreOwnerModuleId,
  getCoreObjectContract,
  getLifecycleEdgeContract,
  type LifecycleEdgeId,
  LifecycleGateError,
  type LifecycleVersionEvidence,
  type VerifiedLifecycleGate,
  verifyLifecycleGate,
  verifyObjectFactGate,
} from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import {
  asReadOnlyTx,
  assertStorageTxAlive,
  assertSynchronousValue,
  executeRunnerStatement,
  getStorageTxBinding,
  isActiveStorageWriteTx,
  isProtectedTableOnTx,
  markStorageTxAborted,
  noteGrownTurnStream,
  type RejectAsync,
  type StorageReadTx,
  type StorageWriteTx,
  type SyncValue,
} from './control-store.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import type { StorageScope } from './core-write-operation-table.js';
import type { WorkspaceDb } from './db.js';
import { serverStoragePath } from './fs-layout.js';
import {
  type BoundLifecycleObject,
  type DeclarativeLifecycleBinding,
  type EdgeGuard,
  type LifecycleCreateDataMap,
  type LifecycleEvidenceMap,
  type LifecycleExpectedVersionMap,
  type LifecycleFactPatchMap,
  type LifecycleStoredRowMap,
  type LifecycleSubjectKeyMap,
  type LifecycleTransitionPatchMap,
  requireNonEmptyId,
  requirePlainJsonObject,
  ruleNotWritten,
} from './lifecycle-binding.js';
import { AGENT_BINDING, GOAL_BINDING } from './lifecycle-bindings-agents.js';
import {
  SANDBOX_BINDING,
  SANDBOX_PARTICIPANT_BINDING,
  VOLUME_BINDING,
} from './lifecycle-bindings-execution.js';
import {
  GATE_BINDING,
  ITEM_BINDING,
  resolveNextItemSequence,
  SELECT_STORED_ITEM_COLUMNS,
  type StoredControlEventRow,
  TURN_BINDING,
} from './lifecycle-bindings-history.js';
import { HOST_BINDING } from './lifecycle-bindings-hosts.js';
import { TASK_BINDING } from './lifecycle-bindings-tasks.js';
import { WORKSPACE_BINDING } from './lifecycle-bindings-workspace.js';

export { ControlStoreWorkerError, serverStoragePath, type WorkspaceDb };

/** Durable original-key commit record written atomically inside the deciding P03 transaction (S-1). */
export interface DurableOriginalCommitInput {
  readonly originalKey: string;
  readonly ownerModule: CoreOwnerModuleId;
  readonly objectName: string;
  readonly edgeId?: string | null;
  readonly requestId?: string | null;
  readonly committedState: string;
  readonly intent: Readonly<Record<string, unknown>>;
  readonly receiptDigest?: string;
  readonly committedAt: string;
}

// ---------------------------------------------------------------------------
// Exclusive lifecycle & object-fact runner (CR-LIFECYCLE-ENF-1222 Cut 3)
// ---------------------------------------------------------------------------
//
// Owners supply ONLY a bound subject key, expected version, synchronous read-only
// `decide` predicate, and typed data. This runner owns every write to protected
// lifecycle tables (`pending_requests`, `control_turns`, `control_product_entries`)
// and `lifecycle_original_commits`, generating fixed `UPDATE OR ABORT` or plain
// `INSERT OR ABORT` statements from declarative per-object bindings and verifying
// the stored post-trigger state by indexed read before certifying success.

const LIFECYCLE_OBJECT_BINDINGS: Readonly<{
  readonly [K in BoundLifecycleObject]: DeclarativeLifecycleBinding<K>;
}> = Object.freeze({
  Agent: AGENT_BINDING,
  Task: TASK_BINDING,
  Goal: GOAL_BINDING,
  Gate: GATE_BINDING,
  Turn: TURN_BINDING,
  Item: ITEM_BINDING,
  Host: HOST_BINDING,
  Volume: VOLUME_BINDING,
  Sandbox: SANDBOX_BINDING,
  SandboxParticipant: SANDBOX_PARTICIPANT_BINDING,
  Workspace: WORKSPACE_BINDING,
});

/**
 * Internal Database helper: reports whether a stateful lifecycle object has a registered
 * declarative storage binding (`core-write-operation-table.ts` refuses registration otherwise).
 */
export function hasLifecycleObjectBinding(object: CoreObjectName): object is BoundLifecycleObject {
  return Object.hasOwn(LIFECYCLE_OBJECT_BINDINGS, object);
}

function getBindingOrThrow(
  object: CoreObjectName,
  edgeId?: LifecycleEdgeId
): DeclarativeLifecycleBinding<BoundLifecycleObject> {
  if (!hasLifecycleObjectBinding(object)) {
    const contract = getCoreObjectContract(object);
    throw new LifecycleGateError(
      contract.ownerModule,
      object,
      'object_mismatch',
      `Lifecycle object ${object} has no registered declarative storage binding.`,
      edgeId
    );
  }
  return LIFECYCLE_OBJECT_BINDINGS[object] as DeclarativeLifecycleBinding<BoundLifecycleObject>;
}

/**
 * One lifecycle subject that a registered write must change, decided before its handler runs.
 *
 * The operation derives it from the admitted request and from current rows in the same transaction.
 * The runner then refuses every other subject, and the write commits only when each declared subject
 * is stored in one of its end states.
 */
export type LifecycleEffect = {
  [TObject in BoundLifecycleObject]: {
    readonly object: TObject;
    readonly subjectKey: LifecycleSubjectKeyMap[TObject];
    readonly endsIn: readonly string[];
    /** Version that the request was decided on. The first write to the subject must name it. */
    readonly expectedVersion?: LifecycleExpectedVersionMap[TObject] | undefined;
    /** The subject may also stay as it is, for example when the request repeats an earlier one. */
    readonly optional?: boolean | undefined;
  };
}[BoundLifecycleObject];

interface TrackedEffect {
  readonly effect: LifecycleEffect;
  readonly subjectId: string;
  /** State after the last runner write to this subject, or null before the first one. */
  writtenState: string | null;
}

const trackedEffects = new WeakMap<StorageWriteTx, Map<string, TrackedEffect>>();

/** Fixes the lifecycle subjects of one registered write. Called once, before its handler. */
export function declareLifecycleEffects(
  tx: StorageWriteTx,
  effects: readonly LifecycleEffect[]
): void {
  if (trackedEffects.has(tx)) throw new ControlStoreWorkerError('integrity', 'not-committed');
  const tracked = new Map<string, TrackedEffect>();
  for (const effect of effects) {
    const subjectId = getBindingOrThrow(effect.object).subjectIdOf(effect.subjectKey as never);
    const id = `${effect.object}\n${subjectId}`;
    if (tracked.has(id)) throw new ControlStoreWorkerError('integrity', 'not-committed');
    tracked.set(id, { effect, subjectId, writtenState: null });
  }
  trackedEffects.set(tx, tracked);
}

/** Refuses success unless each declared subject is stored in one of its end states. */
export function assertLifecycleEffects(tx: StorageWriteTx): void {
  const readTx = asReadOnlyTx(tx);
  for (const { effect, writtenState } of trackedEffects.get(tx)?.values() ?? []) {
    const binding = getBindingOrThrow(effect.object);
    const row = binding.loadCurrent(readTx, effect.subjectKey as never);
    const state = row ? binding.decodeState(row) : null;
    const settled =
      writtenState === null
        ? effect.optional === true && (state === null || effect.endsIn.includes(state))
        : // Later writes may change rows that the state derives from, so compare the stored result.
          state === writtenState && effect.endsIn.includes(state);
    if (!settled) {
      markStorageTxAborted(tx);
      throw new ControlStoreWorkerError('integrity', 'not-committed');
    }
  }
}

/**
 * Resolves the declared effect that a runner write belongs to, or null outside registered writes.
 *
 * A write to another subject, or on another version than the request named, is a fault in Core and
 * not in the request.
 */
function requireDeclaredEffect(
  tx: StorageWriteTx,
  object: BoundLifecycleObject,
  subjectId: string,
  expectedVersion: unknown
): TrackedEffect | null {
  const effects = trackedEffects.get(tx);
  if (!effects) return null;
  const tracked = effects.get(`${object}\n${subjectId}`);
  if (
    !tracked ||
    (tracked.writtenState === null &&
      tracked.effect.expectedVersion !== undefined &&
      tracked.effect.expectedVersion !== expectedVersion)
  ) {
    throw new ControlStoreWorkerError('integrity', 'not-committed');
  }
  return tracked;
}

/** Refuses a bound object on a database that does not hold it. */
function assertObjectScope(
  contract: CoreObjectContract,
  scope: StorageScope,
  edgeId?: LifecycleEdgeId
): void {
  if (!hasLifecycleObjectBinding(contract.name)) return;
  const { scopes } = LIFECYCLE_OBJECT_BINDINGS[contract.name];
  if (!scopes.includes(scope)) {
    throw new LifecycleGateError(
      contract.ownerModule,
      contract.name,
      'owner_mismatch',
      `Object ${contract.name} is stored in ${scopes.join(' or ')}, not ${scope}.`,
      edgeId
    );
  }
}

function assertTxBindingAllowsObject(
  tx: StorageWriteTx,
  ownerModule: CoreOwnerModuleId,
  object: CoreObjectName,
  edgeId?: LifecycleEdgeId
): void {
  const binding = getStorageTxBinding(tx);
  const contract = getCoreObjectContract(object);
  if (!binding) return;
  // The registry decided which objects this operation may declare, also those of a coupled owner.
  // The write itself always names the owner of the object, so its own binding and record apply.
  if (contract.ownerModule !== ownerModule) {
    throw new LifecycleGateError(
      contract.ownerModule,
      object,
      'owner_mismatch',
      `${object} belongs to ${contract.ownerModule}, and ${binding.ownerModule} cannot change it as ${ownerModule}.`,
      edgeId
    );
  }
  if (!binding.allowedObjects || !binding.allowedObjects.includes(object)) {
    throw new LifecycleGateError(
      contract.ownerModule,
      object,
      'object_mismatch',
      `Registered operation does not declare lifecycle object ${object}.`,
      edgeId
    );
  }
  assertObjectScope(contract, binding.scope, edgeId);
}

function requireProtectedTable(
  tx: StorageWriteTx,
  table: string,
  contract: CoreObjectContract,
  edgeId?: LifecycleEdgeId
): void {
  if (!isProtectedTableOnTx(tx, table)) {
    throw new LifecycleGateError(
      contract.ownerModule,
      contract.name,
      'object_mismatch',
      `Protected lifecycle table "${table}" for ${contract.name} is absent or unguarded on this database.`,
      edgeId
    );
  }
}

function writeLifecycleOriginalCommitInTx(
  tx: StorageWriteTx,
  input: DurableOriginalCommitInput
): void {
  const readTx = asReadOnlyTx(tx);
  const present =
    readTx.get(
      `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'lifecycle_original_commits'`
    ) !== undefined;
  if (!present || !isProtectedTableOnTx(tx, 'lifecycle_original_commits')) {
    throw new ControlStoreWorkerError('integrity', 'not-committed');
  }
  const intentJson = JSON.stringify(input.intent);
  const receiptDigest = input.receiptDigest ?? sha256CanonicalJson(input.intent);
  const result = executeRunnerStatement(
    tx,
    [{ table: 'lifecycle_original_commits', action: 'INSERT' }],
    `INSERT OR ABORT INTO lifecycle_original_commits (
       original_key, owner_module, object_name, edge_id, request_id,
       committed_state, intent_json, receipt_digest, committed_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      input.originalKey,
      input.ownerModule,
      input.objectName,
      input.edgeId ?? null,
      input.requestId ?? null,
      input.committedState,
      intentJson,
      receiptDigest,
      input.committedAt,
    ]
  );
  if (result.changes !== 1) {
    throw new ControlStoreWorkerError('constraint', 'not-committed');
  }
}

function buildVersionEvidence(
  versionKind: 'revision' | 'generation',
  expected: number | string,
  actual: number | string
): LifecycleVersionEvidence {
  if (versionKind === 'revision') {
    return {
      kind: 'revision',
      expected: expected as number,
      actual: actual as number,
    };
  }
  return {
    kind: 'generation',
    expected: expected as string,
    actual: actual as string,
  };
}

/**
 * Declarative transition request executed exclusively by `runLifecycleTransition`.
 *
 * The owner NEVER supplies `currentState`, `nextState`, `actual` version, raw SQL, or a mutation
 * callback: the runner loads and decodes the current stored row, derives `nextState` from
 * `docs/core/lifecycle-contract.json`, runs synchronous read-only `decide`, executes ONE fixed
 * runner-generated `UPDATE OR ABORT` / `INSERT OR ABORT`, and verifies the stored result.
 */
export interface LifecycleTransitionSpec<
  TObject extends BoundLifecycleObject = BoundLifecycleObject,
  TAuditResult = void,
> {
  readonly object: TObject;
  readonly ownerModule: CoreOwnerModuleId;
  readonly edgeId: LifecycleEdgeId;
  readonly subjectKey: LifecycleSubjectKeyMap[TObject];
  readonly expectedVersion: LifecycleExpectedVersionMap[TObject];
  readonly originalKey: string;
  readonly requestId?: string | null | undefined;
  /** What the edge's guard needs from outside this database. */
  readonly evidence?: LifecycleEvidenceMap[TObject] | undefined;
  readonly decide: RejectAsync<
    (
      tx: StorageReadTx,
      current: LifecycleStoredRowMap[TObject]
    ) => SyncValue<{
      readonly authorized: boolean;
      readonly patch: LifecycleTransitionPatchMap[TObject];
    }>
  >;
  readonly intent?:
    | RejectAsync<
        (
          before: LifecycleStoredRowMap[TObject],
          after: LifecycleStoredRowMap[TObject]
        ) => SyncValue<Readonly<Record<string, unknown>>>
      >
    | undefined;
  readonly audit?:
    | RejectAsync<
        (
          tx: StorageWriteTx,
          before: LifecycleStoredRowMap[TObject],
          after: LifecycleStoredRowMap[TObject]
        ) => SyncValue<TAuditResult>
      >
    | undefined;
  readonly committedAt?: string | undefined;
  /** Explicit opt-out ONLY for objects whose contract does not own an original commit. */
  readonly recordOriginalCommit?: boolean | undefined;
}

/**
 * Declarative creation, same-state fact, or stateless-object write executed by `runObjectFactWrite`.
 */
export type ObjectFactWriteSpec<
  TObject extends BoundLifecycleObject = BoundLifecycleObject,
  TStatelessOutput = unknown,
  TAuditResult = void,
> =
  | {
      readonly kind: 'create';
      readonly object: TObject;
      readonly ownerModule: CoreOwnerModuleId;
      readonly subjectKey: LifecycleSubjectKeyMap[TObject];
      readonly initialState: string;
      readonly originalKey: string;
      readonly requestId?: string | null | undefined;
      readonly decide: RejectAsync<
        (tx: StorageReadTx) => SyncValue<{
          readonly authorized: boolean;
          readonly data: LifecycleCreateDataMap[TObject];
        }>
      >;
      readonly intent?:
        | RejectAsync<
            (
              created: LifecycleStoredRowMap[TObject]
            ) => SyncValue<Readonly<Record<string, unknown>>>
          >
        | undefined;
      readonly audit?:
        | RejectAsync<
            (tx: StorageWriteTx, created: LifecycleStoredRowMap[TObject]) => SyncValue<TAuditResult>
          >
        | undefined;
      readonly committedAt?: string | undefined;
      readonly recordOriginalCommit?: boolean | undefined;
    }
  | {
      readonly kind: 'fact';
      readonly object: TObject;
      readonly ownerModule: CoreOwnerModuleId;
      readonly subjectKey: LifecycleSubjectKeyMap[TObject];
      readonly expectedVersion: LifecycleExpectedVersionMap[TObject];
      readonly originalKey: string;
      readonly requestId?: string | null | undefined;
      readonly decide: RejectAsync<
        (
          tx: StorageReadTx,
          current: LifecycleStoredRowMap[TObject]
        ) => SyncValue<{
          readonly authorized: boolean;
          readonly patch: LifecycleFactPatchMap[TObject];
        }>
      >;
      readonly intent?:
        | RejectAsync<
            (
              before: LifecycleStoredRowMap[TObject],
              after: LifecycleStoredRowMap[TObject]
            ) => SyncValue<Readonly<Record<string, unknown>>>
          >
        | undefined;
      readonly audit?:
        | RejectAsync<
            (
              tx: StorageWriteTx,
              before: LifecycleStoredRowMap[TObject],
              after: LifecycleStoredRowMap[TObject]
            ) => SyncValue<TAuditResult>
          >
        | undefined;
      readonly committedAt?: string | undefined;
      readonly recordOriginalCommit?: boolean | undefined;
    }
  | {
      readonly kind: 'stateless';
      readonly object: CoreObjectName;
      readonly ownerModule: CoreOwnerModuleId;
      readonly subjectId: string;
      readonly originalKey: string;
      readonly requestId?: string | null | undefined;
      readonly committedState: string;
      readonly load: RejectAsync<
        (tx: StorageReadTx) => SyncValue<{
          readonly versionEvidence: LifecycleVersionEvidence;
          readonly liveAuthority: boolean;
        }>
      >;
      readonly apply: RejectAsync<
        (tx: StorageWriteTx, contract: CoreObjectContract) => SyncValue<TStatelessOutput>
      >;
      readonly intent?:
        | RejectAsync<(output: TStatelessOutput) => SyncValue<Readonly<Record<string, unknown>>>>
        | undefined;
      readonly audit?:
        | RejectAsync<(tx: StorageWriteTx, output: TStatelessOutput) => SyncValue<TAuditResult>>
        | undefined;
      readonly committedAt?: string | undefined;
      readonly recordOriginalCommit?: boolean | undefined;
    };

/**
 * Single exclusive lifecycle transition runner (CR-LIFECYCLE-ENF-1222 Cut 3).
 *
 * Loads the actual stored subject row privately, decodes state & version, derives target state
 * from `docs/core/lifecycle-contract.json`, runs synchronous read-only `decide`, executes ONE
 * runner-generated `UPDATE OR ABORT` or plain `INSERT OR ABORT`, verifies the stored result by
 * indexed read after trigger effects, records `lifecycle_original_commits`, and runs `audit`
 * with zero protected write permits open.
 */
export function runLifecycleTransition<TObject extends BoundLifecycleObject, TAuditResult = void>(
  tx: StorageWriteTx,
  spec: LifecycleTransitionSpec<TObject, TAuditResult>
): {
  readonly gate: VerifiedLifecycleGate;
  readonly before: LifecycleStoredRowMap[TObject];
  readonly after: LifecycleStoredRowMap[TObject];
} {
  if (!isActiveStorageWriteTx(tx)) {
    throw new ControlStoreWorkerError('precondition', 'not-committed');
  }
  try {
    assertStorageTxAlive(tx);
    const contract = getCoreObjectContract(spec.object);
    const binding = getBindingOrThrow(
      spec.object,
      spec.edgeId
    ) as unknown as DeclarativeLifecycleBinding<TObject>;
    const subjectId = binding.subjectIdOf(spec.subjectKey);
    assertTxBindingAllowsObject(tx, spec.ownerModule, spec.object, spec.edgeId);
    requireProtectedTable(tx, binding.table, contract, spec.edgeId);
    const tracked = requireDeclaredEffect(tx, spec.object, subjectId, spec.expectedVersion);

    const edge = getLifecycleEdgeContract(spec.edgeId);
    if (!edge) {
      throw new LifecycleGateError(
        contract.ownerModule,
        spec.object,
        'state_mismatch',
        `Unknown lifecycle edge ${spec.edgeId}.`,
        spec.edgeId
      );
    }
    if (edge.object !== spec.object) {
      throw new LifecycleGateError(
        contract.ownerModule,
        spec.object,
        'object_mismatch',
        `Lifecycle edge ${spec.edgeId} belongs to ${edge.object}, not ${spec.object}.`,
        spec.edgeId
      );
    }
    const nextState = edge.to;

    const readTx = asReadOnlyTx(tx);
    const current = binding.loadCurrent(readTx, spec.subjectKey, spec.edgeId);
    if (!current) {
      throw new LifecycleGateError(
        contract.ownerModule,
        spec.object,
        'state_mismatch',
        `Lifecycle subject ${spec.object}(${subjectId}) does not exist.`,
        spec.edgeId
      );
    }
    const currentState = binding.decodeState(current, spec.edgeId);
    const actualVersion = binding.decodeVersion(current);

    const decision = (
      spec.decide as (
        tx: StorageReadTx,
        row: LifecycleStoredRowMap[TObject]
      ) => {
        readonly authorized: boolean;
        readonly patch: LifecycleTransitionPatchMap[TObject];
      }
    )(readTx, current);
    assertSynchronousValue(decision);
    if (!decision || typeof decision !== 'object' || typeof decision.authorized !== 'boolean') {
      throw new LifecycleGateError(
        contract.ownerModule,
        spec.object,
        'authority_denied',
        'Lifecycle transition decide() must synchronously return { authorized: boolean, patch }.',
        spec.edgeId
      );
    }
    assertSynchronousValue(decision.patch);

    const gate = verifyLifecycleGate({
      ownerModule: spec.ownerModule,
      object: spec.object,
      edgeId: spec.edgeId,
      originalKey: spec.originalKey,
      currentState,
      nextState,
      versionEvidence: buildVersionEvidence(
        binding.versionKind,
        spec.expectedVersion,
        actualVersion
      ),
      liveAuthority: decision.authorized,
    });

    // `decide` says who may act and what to store. Whether the edge may be taken is the binding's rule,
    // so a caller cannot leave it out.
    const guards = binding.guards as Readonly<
      Partial<Record<LifecycleEdgeId, EdgeGuard<BoundLifecycleObject>>>
    >;
    const unmet = (guards[spec.edgeId] ?? ruleNotWritten)({
      tx: readTx,
      current,
      patch: decision.patch,
      evidence: spec.evidence,
      at: spec.committedAt ?? new Date().toISOString(),
    });
    if (unmet !== null) {
      throw new LifecycleGateError(
        contract.ownerModule,
        spec.object,
        'state_mismatch',
        `Lifecycle edge ${spec.edgeId} requires ${unmet}.`,
        spec.edgeId
      );
    }

    const built = binding.buildTransitionStatement(
      readTx,
      spec.subjectKey,
      current,
      currentState,
      nextState,
      decision.patch,
      spec.edgeId
    );
    const runResult = executeRunnerStatement(tx, built.permits, built.sql, built.params);
    if (runResult.changes !== 1) {
      throw new LifecycleGateError(
        contract.ownerModule,
        spec.object,
        'state_mismatch',
        `Lifecycle transition ${spec.edgeId} did not affect exactly one bound subject row.`,
        spec.edgeId
      );
    }

    const after = binding.verifyAfterTransition(
      readTx,
      spec.subjectKey,
      current,
      nextState,
      decision.patch,
      spec.edgeId
    );
    if (tracked) tracked.writtenState = nextState;

    if (spec.recordOriginalCommit !== false) {
      const intent = spec.intent
        ? (
            spec.intent as (
              before: LifecycleStoredRowMap[TObject],
              after: LifecycleStoredRowMap[TObject]
            ) => Readonly<Record<string, unknown>>
          )(current, after)
        : {
            object: spec.object,
            subjectId,
            edgeId: spec.edgeId,
            nextState,
          };
      assertSynchronousValue(intent);
      writeLifecycleOriginalCommitInTx(tx, {
        originalKey: spec.originalKey,
        ownerModule: spec.ownerModule,
        objectName: spec.object,
        edgeId: spec.edgeId,
        requestId: spec.requestId ?? null,
        committedState: nextState,
        intent,
        committedAt: spec.committedAt ?? new Date().toISOString(),
      });
    }

    if (spec.audit) {
      const auditResult: unknown = (
        spec.audit as (
          tx: StorageWriteTx,
          before: LifecycleStoredRowMap[TObject],
          after: LifecycleStoredRowMap[TObject]
        ) => unknown
      )(tx, current, after);
      assertSynchronousValue(auditResult);
    }

    assertStorageTxAlive(tx);
    return { gate, before: current, after };
  } catch (error) {
    markStorageTxAborted(tx);
    if (error instanceof Error && error.message.startsWith('LIFECYCLE_BARRIER:')) {
      throw new LifecycleGateError(
        spec.ownerModule,
        spec.object,
        'state_mismatch',
        'Lifecycle barrier rejected an unauthorized protected table mutation.',
        spec.edgeId,
        { cause: error }
      );
    }
    throw error;
  }
}

/**
 * Single exclusive creation, same-state fact, and stateless object-fact runner
 * (CR-LIFECYCLE-ENF-1222 Cut 3).
 *
 * Stateful creations and same-state facts execute exclusively through the object's declarative
 * binding (`INSERT OR ABORT` / keyed conditional `UPDATE OR ABORT`) and verify post-write state;
 * stateless objects run only on ordinary non-protected tables under the connection barrier.
 */
export function runObjectFactWrite<TObject extends BoundLifecycleObject, TAuditResult = void>(
  tx: StorageWriteTx,
  spec: Extract<ObjectFactWriteSpec<TObject, never, TAuditResult>, { readonly kind: 'create' }>
): { readonly contract: CoreObjectContract; readonly record: LifecycleStoredRowMap[TObject] };
export function runObjectFactWrite<TObject extends BoundLifecycleObject, TAuditResult = void>(
  tx: StorageWriteTx,
  spec: Extract<ObjectFactWriteSpec<TObject, never, TAuditResult>, { readonly kind: 'fact' }>
): {
  readonly contract: CoreObjectContract;
  readonly before: LifecycleStoredRowMap[TObject];
  readonly after: LifecycleStoredRowMap[TObject];
};
export function runObjectFactWrite<TStatelessOutput, TAuditResult = void>(
  tx: StorageWriteTx,
  spec: Extract<
    ObjectFactWriteSpec<BoundLifecycleObject, TStatelessOutput, TAuditResult>,
    { readonly kind: 'stateless' }
  >
): { readonly contract: CoreObjectContract; readonly output: SyncValue<TStatelessOutput> };
export function runObjectFactWrite<
  TObject extends BoundLifecycleObject,
  TStatelessOutput = unknown,
  TAuditResult = void,
>(
  tx: StorageWriteTx,
  spec: ObjectFactWriteSpec<TObject, TStatelessOutput, TAuditResult>
):
  | { readonly contract: CoreObjectContract; readonly record: LifecycleStoredRowMap[TObject] }
  | {
      readonly contract: CoreObjectContract;
      readonly before: LifecycleStoredRowMap[TObject];
      readonly after: LifecycleStoredRowMap[TObject];
    }
  | { readonly contract: CoreObjectContract; readonly output: SyncValue<TStatelessOutput> } {
  if (!isActiveStorageWriteTx(tx)) {
    throw new ControlStoreWorkerError('precondition', 'not-committed');
  }
  try {
    assertStorageTxAlive(tx);
    const readTx = asReadOnlyTx(tx);

    if (spec.kind === 'stateless') {
      const contract = getCoreObjectContract(spec.object);
      if (contract.states.length > 0) {
        throw new LifecycleGateError(
          contract.ownerModule,
          spec.object,
          'object_mismatch',
          `Stateful lifecycle object ${spec.object} cannot use stateless fact writes.`
        );
      }
      requireNonEmptyId(spec.subjectId, spec.ownerModule, spec.object, 'subjectId');
      assertTxBindingAllowsObject(tx, spec.ownerModule, spec.object);

      const loaded = (
        spec.load as (tx: StorageReadTx) => {
          readonly versionEvidence: LifecycleVersionEvidence;
          readonly liveAuthority: boolean;
        }
      )(readTx);
      assertSynchronousValue(loaded);

      const verified = verifyObjectFactGate({
        ownerModule: spec.ownerModule,
        object: spec.object,
        originalKey: spec.originalKey,
        versionEvidence: loaded.versionEvidence,
        liveAuthority: loaded.liveAuthority,
      });

      const output = (
        spec.apply as (
          tx: StorageWriteTx,
          contract: CoreObjectContract
        ) => SyncValue<TStatelessOutput>
      )(tx, verified);
      assertSynchronousValue(output);

      if (spec.recordOriginalCommit !== false) {
        const intent = spec.intent
          ? (spec.intent as (out: TStatelessOutput) => Readonly<Record<string, unknown>>)(
              output as TStatelessOutput
            )
          : {
              object: spec.object,
              subjectId: spec.subjectId,
              state: spec.committedState,
            };
        assertSynchronousValue(intent);
        writeLifecycleOriginalCommitInTx(tx, {
          originalKey: spec.originalKey,
          ownerModule: spec.ownerModule,
          objectName: spec.object,
          edgeId: null,
          requestId: spec.requestId ?? null,
          committedState: spec.committedState,
          intent,
          committedAt: spec.committedAt ?? new Date().toISOString(),
        });
      }

      if (spec.audit) {
        const auditResult: unknown = (
          spec.audit as (tx: StorageWriteTx, out: TStatelessOutput) => unknown
        )(tx, output as TStatelessOutput);
        assertSynchronousValue(auditResult);
      }

      assertStorageTxAlive(tx);
      return { contract: verified, output };
    }

    const contract = getCoreObjectContract(spec.object);
    const binding = getBindingOrThrow(
      spec.object
    ) as unknown as DeclarativeLifecycleBinding<TObject>;
    const subjectId = binding.subjectIdOf(spec.subjectKey);
    assertTxBindingAllowsObject(tx, spec.ownerModule, spec.object);
    requireProtectedTable(tx, binding.table, contract);
    const tracked = requireDeclaredEffect(
      tx,
      spec.object,
      subjectId,
      spec.kind === 'create' ? undefined : spec.expectedVersion
    );

    if (spec.kind === 'create') {
      if (!binding.initialStates.includes(spec.initialState)) {
        throw new LifecycleGateError(
          contract.ownerModule,
          spec.object,
          'state_mismatch',
          `Object ${spec.object} cannot be created directly in state ${spec.initialState}.`
        );
      }
      const existingRowPresent = binding.hasPriorRecord(readTx, spec.subjectKey);
      const decision = (
        spec.decide as (tx: StorageReadTx) => {
          readonly authorized: boolean;
          readonly data: LifecycleCreateDataMap[TObject];
        }
      )(readTx);
      assertSynchronousValue(decision);
      if (!decision || typeof decision !== 'object' || typeof decision.authorized !== 'boolean') {
        throw new LifecycleGateError(
          contract.ownerModule,
          spec.object,
          'authority_denied',
          'Object creation decide() must synchronously return { authorized: boolean, data }.'
        );
      }
      assertSynchronousValue(decision.data);

      const verified = verifyObjectFactGate({
        ownerModule: spec.ownerModule,
        object: spec.object,
        originalKey: spec.originalKey,
        versionEvidence: { kind: 'initial', existingRowPresent },
        liveAuthority: decision.authorized,
      });

      const built = binding.buildCreateStatement(
        readTx,
        spec.subjectKey,
        spec.initialState,
        decision.data
      );
      const runResult = executeRunnerStatement(tx, built.permits, built.sql, built.params);
      if (runResult.changes !== 1) {
        throw new LifecycleGateError(
          contract.ownerModule,
          spec.object,
          'state_mismatch',
          `Object creation for ${spec.object} did not insert its bound subject row.`
        );
      }

      const created = binding.verifyCreated(
        readTx,
        spec.subjectKey,
        spec.initialState,
        decision.data
      );
      if (tracked) tracked.writtenState = spec.initialState;

      if (spec.recordOriginalCommit !== false) {
        const intent = spec.intent
          ? (
              spec.intent as (
                row: LifecycleStoredRowMap[TObject]
              ) => Readonly<Record<string, unknown>>
            )(created)
          : {
              object: spec.object,
              subjectId,
              state: spec.initialState,
            };
        assertSynchronousValue(intent);
        writeLifecycleOriginalCommitInTx(tx, {
          originalKey: spec.originalKey,
          ownerModule: spec.ownerModule,
          objectName: spec.object,
          edgeId: null,
          requestId: spec.requestId ?? null,
          committedState: spec.initialState,
          intent,
          committedAt: spec.committedAt ?? new Date().toISOString(),
        });
      }

      if (spec.audit) {
        const auditResult: unknown = (
          spec.audit as (tx: StorageWriteTx, row: LifecycleStoredRowMap[TObject]) => unknown
        )(tx, created);
        assertSynchronousValue(auditResult);
      }

      assertStorageTxAlive(tx);
      return { contract: verified, record: created };
    }

    // `kind: 'fact'` — same-state non-edge mutation on an existing bound stateful object.
    const current = binding.loadCurrent(readTx, spec.subjectKey);
    if (!current) {
      throw new LifecycleGateError(
        contract.ownerModule,
        spec.object,
        'state_mismatch',
        `Object ${spec.object}(${subjectId}) does not exist.`
      );
    }
    const currentState = binding.decodeState(current);
    const actualVersion = binding.decodeVersion(current);

    const decision = (
      spec.decide as (
        tx: StorageReadTx,
        row: LifecycleStoredRowMap[TObject]
      ) => {
        readonly authorized: boolean;
        readonly patch: LifecycleFactPatchMap[TObject];
      }
    )(readTx, current);
    assertSynchronousValue(decision);
    if (!decision || typeof decision !== 'object' || typeof decision.authorized !== 'boolean') {
      throw new LifecycleGateError(
        contract.ownerModule,
        spec.object,
        'authority_denied',
        'Object fact write decide() must synchronously return { authorized: boolean, patch }.'
      );
    }
    assertSynchronousValue(decision.patch);

    const verified = verifyObjectFactGate({
      ownerModule: spec.ownerModule,
      object: spec.object,
      originalKey: spec.originalKey,
      versionEvidence: buildVersionEvidence(
        binding.versionKind,
        spec.expectedVersion,
        actualVersion
      ),
      liveAuthority: decision.authorized,
    });

    const built = binding.buildFactStatement(
      readTx,
      spec.subjectKey,
      current,
      currentState,
      decision.patch
    );
    const runResult = executeRunnerStatement(tx, built.permits, built.sql, built.params);
    if (runResult.changes !== 1) {
      throw new LifecycleGateError(
        contract.ownerModule,
        spec.object,
        'state_mismatch',
        `Fact write on ${spec.object} did not affect its bound subject row.`
      );
    }

    const after = binding.verifyAfterFact(
      readTx,
      spec.subjectKey,
      current,
      currentState,
      decision.patch
    );
    if (tracked) tracked.writtenState = currentState;

    if (spec.recordOriginalCommit !== false) {
      const intent = spec.intent
        ? (
            spec.intent as (
              before: LifecycleStoredRowMap[TObject],
              after: LifecycleStoredRowMap[TObject]
            ) => Readonly<Record<string, unknown>>
          )(current, after)
        : {
            object: spec.object,
            subjectId,
            state: currentState,
          };
      assertSynchronousValue(intent);
      writeLifecycleOriginalCommitInTx(tx, {
        originalKey: spec.originalKey,
        ownerModule: spec.ownerModule,
        objectName: spec.object,
        edgeId: null,
        requestId: spec.requestId ?? null,
        committedState: currentState,
        intent,
        committedAt: spec.committedAt ?? new Date().toISOString(),
      });
    }

    if (spec.audit) {
      const auditResult: unknown = (
        spec.audit as (
          tx: StorageWriteTx,
          before: LifecycleStoredRowMap[TObject],
          after: LifecycleStoredRowMap[TObject]
        ) => unknown
      )(tx, current, after);
      assertSynchronousValue(auditResult);
    }

    assertStorageTxAlive(tx);
    return { contract: verified, before: current, after };
  } catch (error) {
    markStorageTxAborted(tx);
    if (error instanceof Error && error.message.startsWith('LIFECYCLE_BARRIER:')) {
      throw new LifecycleGateError(
        spec.ownerModule,
        spec.object,
        'state_mismatch',
        'Lifecycle barrier rejected an unauthorized protected table mutation.',
        undefined,
        { cause: error }
      );
    }
    throw error;
  }
}

/** Input for appending one immutable co-resident `kind = 'event'` row in `control_product_entries`. */
export interface AppendControlProductEventInput {
  readonly turnId: string;
  readonly eventId: string;
  readonly sequence?: number | undefined;
  readonly content: Readonly<Record<string, unknown>>;
  readonly identity: Readonly<Record<string, unknown>>;
  readonly readMetadata?: Readonly<Record<string, unknown>> | null | undefined;
}

/**
 * Exclusive runner append primitive for co-resident `kind = 'event'` rows in the protected mixed
 * table `control_product_entries` (CR-LIFECYCLE-ENF-1222). Enforces append-only `INSERT OR ABORT`
 * discipline and never permits writing or reclassifying `kind = 'item'` rows.
 */
export function appendControlProductEvent(
  tx: StorageWriteTx,
  input: AppendControlProductEventInput
): StoredControlEventRow {
  if (!isActiveStorageWriteTx(tx)) {
    throw new ControlStoreWorkerError('precondition', 'not-committed');
  }
  try {
    assertStorageTxAlive(tx);
    assertHistoryRecordWriter(tx, 'Item');
    if (!isProtectedTableOnTx(tx, 'control_product_entries')) {
      throw new ControlStoreWorkerError('integrity', 'not-committed');
    }
    const turnId = requireNonEmptyId(input.turnId, 'History', 'Item', 'turnId');
    const eventId = requireNonEmptyId(input.eventId, 'History', 'Item', 'eventId');
    const contentObj = requirePlainJsonObject(input.content, 'History', 'Item', 'event content');
    const identityObj = requirePlainJsonObject(input.identity, 'History', 'Item', 'event identity');
    const readMetadataJson =
      input.readMetadata === undefined || input.readMetadata === null
        ? null
        : JSON.stringify(
            requirePlainJsonObject(input.readMetadata, 'History', 'Item', 'event readMetadata')
          );

    const readTx = asReadOnlyTx(tx);
    const existing = readTx.get(
      `SELECT 1 FROM control_product_entries WHERE kind = 'event' AND id = ? LIMIT 1`,
      eventId
    );
    if (existing !== undefined) {
      throw new LifecycleGateError(
        'History',
        'Item',
        'state_mismatch',
        `Control product event ${eventId} already exists.`
      );
    }
    const sequence = resolveNextItemSequence(readTx, 'event', turnId, input.sequence, 'Item');
    const result = executeRunnerStatement(
      tx,
      [
        { table: 'control_product_entries', action: 'INSERT' },
        { table: 'control_product_entries', action: 'UPDATE' },
      ],
      `INSERT OR ABORT INTO control_product_entries (
         kind, turn_id, sequence, id, revision, schema_version,
         content_json, identity_json, read_metadata_json
       ) VALUES ('event', ?, ?, ?, 1, 1, ?, ?, ?)`,
      [
        turnId,
        sequence,
        eventId,
        JSON.stringify(contentObj),
        JSON.stringify(identityObj),
        readMetadataJson,
      ]
    );
    if (result.changes !== 1) {
      throw new ControlStoreWorkerError('constraint', 'not-committed');
    }
    const created = readTx.get<StoredControlEventRow>(
      `SELECT ${SELECT_STORED_ITEM_COLUMNS}
       FROM control_product_entries
       WHERE kind = 'event' AND id = ? AND revision = 1 AND is_current = 1`,
      eventId
    );
    if (!created || created.kind !== 'event' || created.turn_id !== turnId) {
      throw new ControlStoreWorkerError('integrity', 'not-committed');
    }
    noteGrownTurnStream(tx, turnId);
    assertStorageTxAlive(tx);
    return created;
  } catch (error) {
    markStorageTxAborted(tx);
    throw error;
  }
}

/**
 * Threads and Turn events have no lifecycle edge. A History operation on their database writes them,
 * and so does an operation that declares a Turn, because each change of a Turn leaves its events.
 */
function assertHistoryRecordWriter(tx: StorageWriteTx, object: 'Item' | 'Task' | 'Thread'): void {
  const binding = getStorageTxBinding(tx);
  if (
    binding &&
    ((binding.ownerModule !== 'History' && !binding.allowedObjects?.includes('Turn')) ||
      (binding.scope !== 'workspace' && binding.scope !== 'core'))
  ) {
    throw new LifecycleGateError(
      'History',
      object,
      'owner_mismatch',
      'Only an operation of History, or one that declares a Turn, may write Threads, Task links and Turn events.'
    );
  }
}

/** New record of one Thread. Revision 0 creates it. */
export interface WriteThreadRecordInput {
  readonly threadId: string;
  readonly expectedRevision: number;
  readonly record: Readonly<Record<string, unknown>>;
}

/**
 * Creates or replaces the record of one Thread, and returns its new revision.
 *
 * The Agent and Task states in the same row belong to their own lifecycle objects, so this write
 * never touches them.
 */
export function writeThreadRecord(tx: StorageWriteTx, input: WriteThreadRecordInput): number {
  if (!isActiveStorageWriteTx(tx)) {
    throw new ControlStoreWorkerError('precondition', 'not-committed');
  }
  try {
    assertStorageTxAlive(tx);
    assertHistoryRecordWriter(tx, 'Thread');
    if (!isProtectedTableOnTx(tx, 'control_threads')) {
      throw new ControlStoreWorkerError('integrity', 'not-committed');
    }
    const threadId = requireNonEmptyId(input.threadId, 'History', 'Thread', 'threadId');
    const record = requirePlainJsonObject(input.record, 'History', 'Thread', 'record');
    const owner = record.owner as { kind?: unknown; workspaceId?: unknown } | undefined;
    const workspaceId = owner?.kind === 'workspace' ? owner.workspaceId : null;
    if (record.id !== threadId || (owner?.kind !== 'workspace' && owner?.kind !== 'server')) {
      throw new LifecycleGateError(
        'History',
        'Thread',
        'object_mismatch',
        'Thread record disagrees with its identity.'
      );
    }
    const json = JSON.stringify(record);
    const revision = input.expectedRevision + 1;
    const result =
      input.expectedRevision === 0
        ? executeRunnerStatement(
            tx,
            [{ table: 'control_threads', action: 'INSERT' }],
            `INSERT OR ABORT INTO control_threads
               (id, workspace_id, status, schema_version, revision, record_json)
             VALUES (?, ?, ?, 1, 1, ?)`,
            [threadId, workspaceId as string | null, record.status as string, json]
          )
        : executeRunnerStatement(
            tx,
            [{ table: 'control_threads', action: 'UPDATE' }],
            `UPDATE OR ABORT control_threads SET status = ?, revision = ?, record_json = ?
             WHERE id = ? AND workspace_id IS ? AND revision = ?`,
            [
              record.status as string,
              revision,
              json,
              threadId,
              workspaceId as string | null,
              input.expectedRevision,
            ]
          );
    if (result.changes !== 1) {
      throw new LifecycleGateError(
        'History',
        'Thread',
        'revision_conflict',
        'Thread changed since it was read.'
      );
    }
    assertStorageTxAlive(tx);
    return revision;
  } catch (error) {
    markStorageTxAborted(tx);
    throw error;
  }
}

/** The card of a Goal for which one Thread works, and what its newest message rests on. */
export interface WriteTaskLinkRecordInput {
  readonly threadId: string;
  readonly goalId: string;
  readonly cardId: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

/**
 * Records for which card a Thread works, or on what its newest message rests.
 *
 * The state of the Task belongs to its own lifecycle object. The Goal and the card of a Thread never
 * change, so a write that names other ones is refused.
 */
export function writeTaskLinkRecord(tx: StorageWriteTx, input: WriteTaskLinkRecordInput): void {
  if (!isActiveStorageWriteTx(tx)) {
    throw new ControlStoreWorkerError('precondition', 'not-committed');
  }
  try {
    assertStorageTxAlive(tx);
    assertHistoryRecordWriter(tx, 'Task');
    const threadId = requireNonEmptyId(input.threadId, 'History', 'Task', 'threadId');
    const goalId = requireNonEmptyId(input.goalId, 'History', 'Task', 'goalId');
    const cardId = requireNonEmptyId(input.cardId, 'History', 'Task', 'cardId');
    const payload = requirePlainJsonObject(input.payload, 'History', 'Task', 'payload');
    const result = executeRunnerStatement(
      tx,
      [
        { table: 'goal_card_tasks', action: 'INSERT' },
        { table: 'goal_card_tasks', action: 'UPDATE' },
      ],
      `INSERT INTO goal_card_tasks(thread_id,goal_id,card_id,payload_json,schema_version)
       VALUES(?,?,?,?,1)
       ON CONFLICT(thread_id) DO UPDATE SET payload_json=json_patch(payload_json,excluded.payload_json)
       WHERE goal_id=excluded.goal_id AND card_id=excluded.card_id`,
      [threadId, goalId, cardId, JSON.stringify(payload)]
    );
    if (result.changes !== 1) {
      throw new LifecycleGateError(
        'History',
        'Task',
        'object_mismatch',
        'The Thread works for another card.'
      );
    }
    assertStorageTxAlive(tx);
  } catch (error) {
    markStorageTxAborted(tx);
    throw error;
  }
}
