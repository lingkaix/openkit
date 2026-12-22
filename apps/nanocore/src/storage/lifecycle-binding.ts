import {
  type CoreObjectName,
  type CoreOwnerModuleId,
  type LifecycleEdgeId,
  LifecycleGateError,
} from '@openkit/protocol';
import type { RunnerWritePermit, SqlPrimitive, StorageReadTx } from './control-store.js';
import type { StorageScope } from './core-write-operation-table.js';
import type {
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
  HostFactPatch,
  HostTransitionPatch,
  StoredHostRow,
} from './lifecycle-bindings-hosts.js';
import type {
  StoredWorkspaceRow,
  WorkspaceCreateData,
  WorkspaceFactPatch,
  WorkspaceTransitionPatch,
} from './lifecycle-bindings-workspace.js';

/** Stateful lifecycle objects with a storage binding. A new binding adds its object to each map below. */
export type BoundLifecycleObject = keyof LifecycleStoredRowMap;

/** Typed maps for the declarative bindings of currently bound stateful objects. */
export interface LifecycleStoredRowMap {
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
  readonly Gate: GateFactPatch;
  readonly Turn: TurnFactPatch;
  readonly Item: ItemFactPatch;
  readonly Host: HostFactPatch;
  readonly Volume: VolumeFactPatch;
  readonly Sandbox: SandboxFactPatch;
  readonly SandboxParticipant: SandboxParticipantFactPatch;
  readonly Workspace: WorkspaceFactPatch;
}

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
