import {
  type CoreObjectName,
  type CoreOwnerModuleId,
  type LifecycleEdgeId,
  LifecycleGateError,
} from '@openkit/protocol';
import type { RunnerWritePermit, SqlPrimitive, StorageReadTx } from './control-store.js';
import type { StorageScope } from './core-write-operation-table.js';
import type {
  AgentActivation,
  AgentCreate,
  AgentKey,
  AgentRow,
  AgentSlot,
  GoalEvidence,
  GoalFact,
  GoalKey,
  GoalRow,
} from './lifecycle-bindings-agents.js';
import type {
  HostReport,
  SandboxCreateData,
  SandboxFactPatch,
  SandboxParticipantCreateData,
  SandboxParticipantFactPatch,
  SandboxParticipantSubjectKey,
  SandboxParticipantTransitionPatch,
  SandboxTransitionPatch,
  StoredSandboxParticipantRow,
  StoredSandboxRow,
  StoredVolumeRow,
  VolumeCreateData,
  VolumeFactPatch,
  VolumeTransitionPatch,
} from './lifecycle-bindings-execution.js';
import type {
  GateCreateData,
  GateFactPatch,
  GateTransitionPatch,
  ItemCreateData,
  ItemFactPatch,
  ItemTransitionPatch,
  StoredGateRow,
  StoredItemRow,
  StoredTurnRow,
  TurnCreateData,
  TurnFactPatch,
  TurnTransitionPatch,
} from './lifecycle-bindings-history.js';
import type {
  HostCreateData,
  HostEdgeEvidence,
  HostFactPatch,
  HostTransitionPatch,
  StoredHostRow,
} from './lifecycle-bindings-hosts.js';
import type {
  TaskCreate,
  TaskKey,
  TaskPatch,
  TaskRow,
  TaskSettlementEvidence,
} from './lifecycle-bindings-tasks.js';
import type {
  StoredWorkspaceRow,
  WorkspaceCreateData,
  WorkspaceEdgeEvidence,
  WorkspaceFactPatch,
  WorkspaceTransitionPatch,
} from './lifecycle-bindings-workspace.js';

/** Stateful lifecycle objects with a storage binding. A new binding adds its object to each map below. */
export type BoundLifecycleObject = keyof LifecycleStoredRowMap;

/** Typed maps for the declarative bindings of currently bound stateful objects. */
export interface LifecycleStoredRowMap {
  readonly Goal: GoalRow;
  readonly Agent: AgentRow;
  readonly Task: TaskRow;
  readonly Gate: StoredGateRow;
  readonly Turn: StoredTurnRow;
  readonly Item: StoredItemRow;
  readonly Host: StoredHostRow;
  readonly Volume: StoredVolumeRow;
  readonly Sandbox: StoredSandboxRow;
  readonly SandboxParticipant: StoredSandboxParticipantRow;
  readonly Workspace: StoredWorkspaceRow;
}

export interface LifecycleSubjectKeyMap {
  readonly Goal: GoalKey;
  readonly Agent: AgentKey;
  readonly Task: TaskKey;
  readonly Gate: { readonly requestId: string };
  readonly Turn: { readonly id: string };
  readonly Item: { readonly id: string };
  readonly Host: { readonly targetId: string };
  readonly Volume: { readonly storageRef: string };
  readonly Sandbox: { readonly sandboxRuntimeId: string };
  readonly SandboxParticipant: SandboxParticipantSubjectKey;
  readonly Workspace: { readonly workspaceId: string };
}

export interface LifecycleExpectedVersionMap {
  readonly Goal: number;
  readonly Agent: number;
  readonly Task: number;
  readonly Gate: string;
  readonly Turn: number;
  readonly Item: number;
  readonly Host: string;
  readonly Volume: number;
  readonly Sandbox: number;
  readonly SandboxParticipant: number;
  readonly Workspace: number;
}

export interface LifecycleCreateDataMap {
  readonly Goal: GoalFact;
  readonly Agent: AgentCreate;
  readonly Task: TaskCreate;
  readonly Gate: GateCreateData;
  readonly Turn: TurnCreateData;
  readonly Item: ItemCreateData;
  readonly Host: HostCreateData;
  readonly Volume: VolumeCreateData;
  readonly Sandbox: SandboxCreateData;
  readonly SandboxParticipant: SandboxParticipantCreateData;
  readonly Workspace: WorkspaceCreateData;
}

export interface LifecycleTransitionPatchMap {
  readonly Goal: GoalFact;
  readonly Agent: null;
  readonly Task: TaskPatch;
  readonly Gate: GateTransitionPatch;
  readonly Turn: TurnTransitionPatch;
  readonly Item: ItemTransitionPatch;
  readonly Host: HostTransitionPatch;
  readonly Volume: VolumeTransitionPatch;
  readonly Sandbox: SandboxTransitionPatch;
  readonly SandboxParticipant: SandboxParticipantTransitionPatch;
  readonly Workspace: WorkspaceTransitionPatch;
}

export interface LifecycleFactPatchMap {
  readonly Goal: GoalFact;
  readonly Agent: AgentSlot;
  readonly Task: never;
  readonly Gate: GateFactPatch;
  readonly Turn: TurnFactPatch;
  readonly Item: ItemFactPatch;
  readonly Host: HostFactPatch;
  readonly Volume: VolumeFactPatch;
  readonly Sandbox: SandboxFactPatch;
  readonly SandboxParticipant: SandboxParticipantFactPatch;
  readonly Workspace: WorkspaceFactPatch;
}

/** Edges of each bound object. A guard table is complete over them, so a missing guard does not compile. */
export interface LifecycleEdgeMap {
  readonly Goal: Extract<LifecycleEdgeId, `G${number}_`>;
  readonly Agent: Extract<LifecycleEdgeId, `A${number}`>;
  readonly Task: Extract<LifecycleEdgeId, `K${number}`>;
  readonly Gate: Extract<LifecycleEdgeId, `G_${number}`>;
  readonly Turn: Extract<LifecycleEdgeId, `T${number}`>;
  readonly Item: Extract<LifecycleEdgeId, `I${number}`>;
  readonly Host: Extract<LifecycleEdgeId, `H${number}`>;
  readonly Volume: Extract<LifecycleEdgeId, `V${number}`>;
  readonly Sandbox: Extract<LifecycleEdgeId, `S${number}`>;
  readonly SandboxParticipant: Extract<LifecycleEdgeId, `J${number}`>;
  readonly Workspace: Extract<LifecycleEdgeId, `W${number}`>;
}

/**
 * What an edge needs to know that its own database does not hold.
 *
 * A guard compares it with the stored row, so evidence about another subject or version refuses.
 */
export interface LifecycleEvidenceMap {
  readonly Goal: GoalEvidence;
  readonly Agent: AgentActivation;
  readonly Task: TaskSettlementEvidence;
  readonly Gate: never;
  readonly Turn: { readonly generation: number | undefined };
  readonly Item: never;
  readonly Host: HostEdgeEvidence;
  readonly Volume: HostReport;
  readonly Sandbox: HostReport;
  readonly SandboxParticipant: HostReport;
  readonly Workspace: WorkspaceEdgeEvidence;
}

/** What a guard decides from. `current` is the row that the runner loaded, not one that a caller read. */
export interface EdgeGuardInput<TObject extends BoundLifecycleObject> {
  readonly tx: StorageReadTx;
  readonly current: LifecycleStoredRowMap[TObject];
  readonly patch: LifecycleTransitionPatchMap[TObject];
  readonly evidence: LifecycleEvidenceMap[TObject] | undefined;
  readonly at: string;
}

/** Returns the condition of the lifecycle contract that does not hold, or null when all of them hold. */
export type EdgeGuard<TObject extends BoundLifecycleObject> = (
  input: EdgeGuardInput<TObject>
) => string | null;

/** Guard of an edge for which the contract asks nothing beyond its start state. */
export const startStateOnly = (): null => null;

/** Guard of an edge that no operation takes yet. It refuses until its owner writes the rule. */
export const ruleNotWritten = (): string => 'a guard that its owner has not written yet';

export function requireNonEmptyId(
  value: unknown,
  ownerModule: CoreOwnerModuleId,
  object: CoreObjectName,
  label: string,
  edgeId?: LifecycleEdgeId
): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new LifecycleGateError(
      ownerModule,
      object,
      'object_mismatch',
      `${object} requires a non-empty ${label}.`,
      edgeId
    );
  }
  return value;
}

export function parseJsonObject(
  raw: string | null,
  ownerModule: CoreOwnerModuleId,
  object: CoreObjectName,
  label: string,
  edgeId?: LifecycleEdgeId
): Record<string, unknown> {
  if (typeof raw !== 'string') {
    throw new LifecycleGateError(
      ownerModule,
      object,
      'state_mismatch',
      `${object} ${label} is missing or non-string.`,
      edgeId
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw new LifecycleGateError(
      ownerModule,
      object,
      'state_mismatch',
      `${object} ${label} is invalid JSON.`,
      edgeId,
      { cause }
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new LifecycleGateError(
      ownerModule,
      object,
      'state_mismatch',
      `${object} ${label} must be a JSON object.`,
      edgeId
    );
  }
  return parsed as Record<string, unknown>;
}

export function requirePlainJsonObject(
  value: unknown,
  ownerModule: CoreOwnerModuleId,
  object: CoreObjectName,
  label: string,
  edgeId?: LifecycleEdgeId
): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new LifecycleGateError(
      ownerModule,
      object,
      'state_mismatch',
      `${object} ${label} must be a plain JSON object.`,
      edgeId
    );
  }
  return value as Record<string, unknown>;
}

export interface BuiltRunnerStatement {
  readonly permits: readonly RunnerWritePermit[];
  readonly sql: string;
  readonly params: readonly SqlPrimitive[];
}

/**
 * Pure declarative storage binding for one stateful lifecycle object (CR-LIFECYCLE-ENF-1222).
 *
 * Holds representation metadata (table, key, version discipline, state codec, statement templates,
 * and post-trigger verification) — never a per-module writer, dispatcher, or object-graph layer.
 */
export interface DeclarativeLifecycleBinding<TObject extends BoundLifecycleObject> {
  readonly object: TObject;
  readonly table: string;
  /** Databases that hold this object. The runner refuses every other one. */
  readonly scopes: readonly StorageScope[];
  /** States in which a new subject may be recorded. */
  readonly initialStates: readonly string[];
  readonly mode: 'in-place' | 'append-only';
  readonly versionKind: 'revision' | 'generation';
  readonly subjectIdOf: (key: LifecycleSubjectKeyMap[TObject]) => string;
  readonly hasPriorRecord: (readTx: StorageReadTx, key: LifecycleSubjectKeyMap[TObject]) => boolean;
  readonly loadCurrent: (
    readTx: StorageReadTx,
    key: LifecycleSubjectKeyMap[TObject],
    edgeId?: LifecycleEdgeId
  ) => LifecycleStoredRowMap[TObject] | null;
  readonly decodeState: (row: LifecycleStoredRowMap[TObject], edgeId?: LifecycleEdgeId) => string;
  readonly decodeVersion: (
    row: LifecycleStoredRowMap[TObject]
  ) => LifecycleExpectedVersionMap[TObject];
  /** The contract's guard of every edge. The runner applies it to the stored row before it writes. */
  readonly guards: { readonly [TEdge in LifecycleEdgeMap[TObject]]: EdgeGuard<TObject> };
  readonly buildCreateStatement: (
    readTx: StorageReadTx,
    key: LifecycleSubjectKeyMap[TObject],
    initialState: string,
    data: LifecycleCreateDataMap[TObject]
  ) => BuiltRunnerStatement;
  readonly verifyCreated: (
    readTx: StorageReadTx,
    key: LifecycleSubjectKeyMap[TObject],
    initialState: string,
    data: LifecycleCreateDataMap[TObject]
  ) => LifecycleStoredRowMap[TObject];
  readonly buildTransitionStatement: (
    readTx: StorageReadTx,
    key: LifecycleSubjectKeyMap[TObject],
    current: LifecycleStoredRowMap[TObject],
    currentState: string,
    nextState: string,
    patch: LifecycleTransitionPatchMap[TObject],
    edgeId: LifecycleEdgeId
  ) => BuiltRunnerStatement;
  readonly verifyAfterTransition: (
    readTx: StorageReadTx,
    key: LifecycleSubjectKeyMap[TObject],
    before: LifecycleStoredRowMap[TObject],
    nextState: string,
    patch: LifecycleTransitionPatchMap[TObject],
    edgeId: LifecycleEdgeId
  ) => LifecycleStoredRowMap[TObject];
  readonly buildFactStatement: (
    readTx: StorageReadTx,
    key: LifecycleSubjectKeyMap[TObject],
    current: LifecycleStoredRowMap[TObject],
    currentState: string,
    patch: LifecycleFactPatchMap[TObject]
  ) => BuiltRunnerStatement;
  readonly verifyAfterFact: (
    readTx: StorageReadTx,
    key: LifecycleSubjectKeyMap[TObject],
    before: LifecycleStoredRowMap[TObject],
    currentState: string,
    patch: LifecycleFactPatchMap[TObject]
  ) => LifecycleStoredRowMap[TObject];
}
