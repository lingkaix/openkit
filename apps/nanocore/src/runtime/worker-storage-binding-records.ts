import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import {
  allocateEntityId,
  compareCodeUnits,
  readRetainedV1,
  verifyLifecycleGate,
  verifyObjectFactGate,
  writeRetainedV1,
} from '@openkit/protocol';

import type Database from 'better-sqlite3';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { CoreDb } from '../storage/db.js';
import { commitInSingleFileTransaction } from '../storage/lifecycle-commit-p03.js';

type WorkerStorageBindingDb = { readonly sqlite: Database.Database };

/** Fixed image-derived layout admitted for one retained Worker storage association. */
export interface WorkerStorageLayout {
  readonly family: string | null;
  readonly version: string | null;
  readonly uid: number;
  readonly gid: number;
  readonly workingDirectory: string;
  readonly platform: {
    readonly architecture: string;
    readonly os: string;
  };
  readonly targets: readonly { readonly target: string }[];
}

/** One target-to-volume identity retained by the storage owner. */
export interface WorkerStorageTarget {
  /** Whether the current admitted image requests this retained target. */
  readonly active: boolean;
  readonly initialized: boolean;
  readonly target: string;
  readonly volumeRef: string;
}

/** Historical contributor whose current audience gates whole-volume reuse. */
export interface WorkerStorageContributor {
  readonly attachmentGeneration: number;
  readonly contributorRef: string;
  readonly createdAt: string;
  readonly goalId: string | null;
  readonly purpose: 'work' | 'independent-review';
  readonly responsibleUserId: string;
  readonly storageRef: string;
  readonly taskId: string | null;
  readonly threadId: string;
  readonly workspaceId: string;
  readonly workSlotRef: string;
}

/** Private storage association and current attachment certainty. */
export interface WorkerStorageBinding {
  readonly attachmentGeneration: number;
  readonly contributors: readonly WorkerStorageContributor[];
  readonly createdAt: string;
  /** Original reservation contributor, not a roster of all Sandbox members. */
  readonly reservationLaunchId: string | null;
  readonly currentSandboxBindingRef: string | null;
  readonly currentThreadId: string | null;
  readonly currentWorkSlotRef: string | null;
  readonly deleteDeadlineAt?: string;
  readonly deleteLossReason?: string;
  readonly deleteRequestId?: string;
  readonly deploymentId: string;
  readonly hostStoreId?: string;
  readonly layout: WorkerStorageLayout;
  readonly layoutDigest: string;
  readonly purgedAt: string | null;
  readonly revision: number;
  readonly runtimeTargetId: string;
  readonly scopeDigest: string;
  readonly state: 'idle' | 'attached' | 'unknown' | 'purge-pending' | 'purged';
  readonly storageRef: string;
  readonly targets: readonly WorkerStorageTarget[];
  readonly updatedAt: string;
  readonly workspaceId: string;
  readonly writerHold?: true;
}

/** Current owner check for one historical or proposed contributor. */
export type AuthorizeWorkerStorageContributor = (contributor: WorkerStorageContributor) => boolean;

/** Stable typed refusal from the private storage owner. */
export class WorkerStorageBindingError extends Error {
  public constructor(
    public readonly code:
      | 'authorization_denied'
      | 'cross_workspace_forbidden'
      | 'independent_review_conflict'
      | 'layout_conflict'
      | 'not_found'
      | 'occupied'
      | 'purge_blocked'
      | 'revision_conflict'
      | 'storage_fenced',
    message: string
  ) {
    super(message);
    this.name = 'WorkerStorageBindingError';
  }
}

/** Input shared by explicit selection and attachment reservation. */
export interface WorkerStorageSelectionInput {
  readonly adjudicatedThreadIds?: readonly string[];
  readonly authorizeContributor: AuthorizeWorkerStorageContributor;
  readonly expectedRevision: number;
  readonly goalId?: string | null;
  readonly layout: WorkerStorageLayout;
  readonly purpose: 'work' | 'independent-review';
  readonly responsibleUserId: string;
  readonly storageRef: string;
  readonly taskId?: string | null;
  readonly threadId: string;
  readonly workspaceId: string;
}

interface WorkerStorageBindingRow {
  schemaVersion: unknown;
  attachment_generation: number;
  created_at: string;
  current_sandbox_binding_ref: string | null;
  current_work_slot_ref: string | null;
  delete_deadline_at: string | null;
  delete_loss_reason: string | null;
  delete_request_id: string | null;
  deployment_id: string;
  host_store_id: string | null;
  layout_digest: string;
  layout_family: string | null;
  layout_version: string | null;
  owner_gid: number;
  owner_uid: number;
  platform_architecture: string;
  platform_os: string;
  purged_at: string | null;
  revision: number;
  runtime_target_id: string;
  scope_digest: string;
  state: WorkerStorageBinding['state'];
  storage_ref: string;
  targets_json: string;
  updated_at: string;
  working_directory: string;
  workspace_id: string;
  writer_hold?: 0 | 1;
}

interface WorkerStorageContributorRow {
  attachment_generation: number;
  contributor_ref: string;
  created_at: string;
  goal_id: string | null;
  purpose: WorkerStorageContributor['purpose'];
  reservation_launch_id: string | null;
  responsible_user_id: string;
  storage_ref: string;
  task_id: string | null;
  thread_id: string;
  workspace_id: string;
  work_slot_ref: string;
}

/** Creates one empty private association before its first host materialization. */
export function createWorkerStorageBinding(
  owner: WorkerStorageBindingDb,
  input: {
    readonly storageRef?: string;
    readonly deploymentId: string;
    readonly layout: WorkerStorageLayout;
    readonly now?: string;
    readonly runtimeTargetId: string;
    readonly workspaceId: string;
  }
): WorkerStorageBinding {
  const deploymentId = requireIdentity(input.deploymentId, 'deployment');
  const runtimeTargetId = requireIdentity(input.runtimeTargetId, 'RuntimeTarget');
  const workspaceId = requireIdentity(input.workspaceId, 'Workspace');
  const layout = normalizeWorkerStorageLayout(input.layout);
  const target = owner.sqlite
    .prepare('SELECT deployment_id FROM nanohost_runtime_targets WHERE target_id = ?')
    .get(runtimeTargetId) as { deployment_id: string } | undefined;
  if (!target || target.deployment_id !== deploymentId) {
    throw new WorkerStorageBindingError(
      'authorization_denied',
      'Worker storage RuntimeTarget is unavailable.'
    );
  }
  const storageRef = input.storageRef ?? allocateEntityId('wst');
  const now = input.now ?? new Date().toISOString();
  const targets: WorkerStorageTarget[] = layout.targets.map(({ target: targetPath }) => ({
    active: true,
    initialized: false,
    target: targetPath,
    volumeRef: opaqueRef('wsv', `${storageRef}\0${targetPath}`),
  }));
  return commitInSingleFileTransaction(
    owner.sqlite,
    () => ({
      kind: 'proceed',
      evidence: { existingRowPresent: getWorkerStorageBinding(owner, { storageRef }) !== null },
    }),
    ({ existingRowPresent }) => {
      verifyObjectFactGate({
        ownerModule: 'Execution',
        object: 'Volume',
        originalKey: storageRef,
        versionEvidence: { kind: 'initial', existingRowPresent },
        liveAuthority: true,
      });
    },
    () => {
      owner.sqlite
        .prepare(
          `INSERT INTO worker_storage_bindings (
             storage_ref, runtime_target_id, deployment_id, workspace_id, scope_digest,
             layout_digest, layout_family, layout_version, platform_os, platform_architecture,
             owner_uid, owner_gid, working_directory, targets_json, revision,
             attachment_generation, state, created_at, updated_at, schema_version
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, 'idle', ?, ?, ?)`
        )
        .run(
          storageRef,
          runtimeTargetId,
          deploymentId,
          workspaceId,
          workerStorageScopeDigest(workspaceId),
          workerStorageLayoutDigest(layout),
          layout.family,
          layout.version,
          layout.platform.os,
          layout.platform.architecture,
          layout.uid,
          layout.gid,
          layout.workingDirectory,
          JSON.stringify(targets),
          now,
          now,
          writeRetainedV1({}).schemaVersion
        );
      return requireWorkerStorageBinding(owner, storageRef);
    }
  );
}

/** Reads one exact private association without performing audience admission. */
export function getWorkerStorageBinding(
  owner: WorkerStorageBindingDb,
  input: { readonly storageRef: string }
): WorkerStorageBinding | null {
  const storageRef = requireIdentity(input.storageRef, 'storage');
  const row = owner.sqlite
    .prepare(
      'SELECT *, schema_version AS schemaVersion FROM worker_storage_bindings WHERE storage_ref = ?'
    )
    .get(storageRef) as WorkerStorageBindingRow | undefined;
  return row ? bindingFromRow(owner, row) : null;
}

/** Reads the sole association currently attached to one exact Sandbox binding. */
export function getWorkerStorageBindingForSandbox(
  owner: WorkerStorageBindingDb,
  input: { readonly sandboxBindingRef: string }
): WorkerStorageBinding | null {
  const sandboxBindingRef = requireIdentity(input.sandboxBindingRef, 'Sandbox binding');
  const row = owner.sqlite
    .prepare(
      'SELECT *, schema_version AS schemaVersion FROM worker_storage_bindings WHERE current_sandbox_binding_ref = ?'
    )
    .get(sandboxBindingRef) as WorkerStorageBindingRow | undefined;
  return row ? bindingFromRow(owner, row) : null;
}

/** Lists only Workspace associations whose complete contributor audience remains current. */
export function listWorkerStorageBindings(
  owner: WorkerStorageBindingDb,
  input: {
    readonly authorizeContributor: AuthorizeWorkerStorageContributor;
    readonly workspaceId: string;
  }
): WorkerStorageBinding[] {
  const workspaceId = requireIdentity(input.workspaceId, 'Workspace');
  return (
    owner.sqlite
      .prepare(
        `SELECT *, schema_version AS schemaVersion FROM worker_storage_bindings
         WHERE workspace_id = ? AND state <> 'purged'
         ORDER BY created_at, storage_ref`
      )
      .all(workspaceId) as WorkerStorageBindingRow[]
  )
    .map((row) => bindingFromRow(owner, row))
    .filter((binding) => binding.contributors.every(input.authorizeContributor));
}

/** Proves Workspace storage absence from the complete storage ledger, without audience filtering or Host discovery. */
export function isWorkspaceWorkerStorageProvedAbsent(
  owner: WorkerStorageBindingDb,
  workspaceId: string
): boolean {
  return readWorkspaceStorageCleanupCensus(owner, workspaceId)?.length === 0;
}

/** Reads the exact detached Volume scope W8 may retain for post-commit cleanup. */
export function readWorkspaceStorageCleanupCensus(
  owner: WorkerStorageBindingDb,
  workspaceId: string
): string[] | undefined {
  requireIdentity(workspaceId, 'Workspace');
  return owner.sqlite.transaction(() => {
    const rows = owner.sqlite
      .prepare(
        `SELECT *, schema_version AS schemaVersion FROM worker_storage_bindings
         WHERE workspace_id = ?`
      )
      .all(workspaceId) as WorkerStorageBindingRow[];
    const retained: string[] = [];
    for (const row of rows) {
      const binding = bindingFromRow(owner, row);
      if (
        binding.state === 'attached' ||
        row.writer_hold !== 0 ||
        binding.reservationLaunchId !== null ||
        binding.currentThreadId !== null ||
        binding.currentWorkSlotRef !== null ||
        binding.currentSandboxBindingRef !== null
      )
        return undefined;
      if (binding.state === 'purged') {
        if (!binding.purgedAt || !Number.isFinite(Date.parse(binding.purgedAt))) return undefined;
        continue;
      }
      if (
        binding.state === 'purge-pending' &&
        (!binding.deleteRequestId ||
          !binding.deleteDeadlineAt ||
          !Number.isFinite(Date.parse(binding.deleteDeadlineAt)))
      )
        return undefined;
      if (binding.state === 'unknown' && !binding.deleteLossReason) return undefined;
      retained.push(binding.storageRef);
    }
    // Orphaned or cross-Workspace lineage cannot make an incomplete census look empty.
    const orphan = owner.sqlite
      .prepare(
        `SELECT 1 FROM worker_storage_contributors AS contributor
         LEFT JOIN worker_storage_bindings AS binding ON binding.storage_ref = contributor.storage_ref
         WHERE contributor.workspace_id = ?
           AND (binding.storage_ref IS NULL OR binding.workspace_id <> ?)
         LIMIT 1`
      )
      .get(workspaceId, workspaceId);
    return orphan ? undefined : retained.sort();
  })();
}

/** Rechecks and returns one explicitly selected idle association. */
export function selectWorkerStorageBinding(
  owner: WorkerStorageBindingDb,
  input: WorkerStorageSelectionInput
): WorkerStorageBinding {
  const binding = requireWorkerStorageBinding(owner, input.storageRef);
  assertSelectable(binding, input);
  return binding;
}

/** Authorizes one selected association before its exact attached Sandbox is replaced. */
export function authorizeAttachedWorkerStorageReplacement(
  owner: WorkerStorageBindingDb,
  input: Omit<WorkerStorageSelectionInput, 'layout'> & {
    readonly reuseWorkSlotRef?: string;
    readonly sandboxBindingRef: string;
  }
): WorkerStorageBinding {
  const binding = requireWorkerStorageBinding(owner, input.storageRef);
  assertAdmission(binding, { ...input, layout: binding.layout });
  if (binding.revision !== input.expectedRevision) throw revisionConflict();
  if (
    binding.state !== 'attached' ||
    binding.currentSandboxBindingRef !== requireIdentity(input.sandboxBindingRef, 'Sandbox binding')
  ) {
    throw new WorkerStorageBindingError(
      'occupied',
      'Worker storage is not attached to the Sandbox being replaced.'
    );
  }
  resolveWorkerStorageWorkSlotRef(binding, input);
  return binding;
}

/** Attaches the Volume via V1 (Ready -> Attached) through one revision compare-and-set transaction. */
export function reserveWorkerStorageAttachment(
  owner: WorkerStorageBindingDb,
  input: WorkerStorageSelectionInput & {
    readonly launchId: string;
    readonly now?: string;
    readonly reuseWorkSlotRef?: string;
    readonly runtimeTargetId: string;
    readonly sandboxBindingRef: string;
  }
): WorkerStorageBinding {
  const now = input.now ?? new Date().toISOString();
  const sandboxBindingRef = requireIdentity(input.sandboxBindingRef, 'Sandbox binding');
  return commitInSingleFileTransaction(
    owner.sqlite,
    () => {
      const binding = selectWorkerStorageBinding(owner, input);
      if (binding.runtimeTargetId !== requireIdentity(input.runtimeTargetId, 'RuntimeTarget')) {
        throw new WorkerStorageBindingError(
          'layout_conflict',
          'Worker storage belongs to a different RuntimeTarget.'
        );
      }
      if (binding.attachmentGeneration >= Number.MAX_SAFE_INTEGER) {
        throw new WorkerStorageBindingError(
          'revision_conflict',
          'Worker storage attachment generation is exhausted.'
        );
      }
      const generation = binding.attachmentGeneration + 1;
      const workSlotRef = resolveWorkerStorageWorkSlotRef(binding, input);
      const nextLayout = normalizeWorkerStorageLayout(input.layout);
      const nextTargets = mergeWorkerStorageTargets(
        binding.storageRef,
        binding.targets,
        nextLayout
      );
      const contributor = prepareWorkerStorageContributor(binding, input, now, generation);
      const authorized = input.authorizeContributor(contributor);
      if (!authorized) {
        throw new WorkerStorageBindingError(
          'authorization_denied',
          'Worker storage contributor is not currently authorized.'
        );
      }
      return {
        kind: 'proceed',
        evidence: {
          binding,
          generation,
          workSlotRef,
          nextLayout,
          nextTargets,
          contributor,
          authorized,
        },
      };
    },
    ({ binding, authorized }) => {
      verifyLifecycleGate({
        ownerModule: 'Execution',
        object: 'Volume',
        edgeId: 'V1',
        originalKey: binding.storageRef,
        currentState: 'Ready',
        nextState: 'Attached',
        versionEvidence: {
          kind: 'revision',
          expected: input.expectedRevision,
          actual: binding.revision,
        },
        liveAuthority: authorized,
      });
    },
    (_, { binding, generation, workSlotRef, nextLayout, nextTargets, contributor }) => {
      const changed = owner.sqlite
        .prepare(
          `UPDATE worker_storage_bindings
           SET revision = revision + 1, attachment_generation = ?, state = 'attached',
               layout_digest = ?, layout_family = ?, layout_version = ?, platform_os = ?,
               platform_architecture = ?, owner_uid = ?, owner_gid = ?, working_directory = ?,
               targets_json = ?,
               current_work_slot_ref = ?,
               current_sandbox_binding_ref = ?, updated_at = ?
           WHERE storage_ref = ? AND revision = ? AND state = 'idle'`
        )
        .run(
          generation,
          workerStorageLayoutDigest(nextLayout),
          nextLayout.family,
          nextLayout.version,
          nextLayout.platform.os,
          nextLayout.platform.architecture,
          nextLayout.uid,
          nextLayout.gid,
          nextLayout.workingDirectory,
          JSON.stringify(nextTargets),
          workSlotRef,
          sandboxBindingRef,
          now,
          binding.storageRef,
          binding.revision
        );
      if (changed.changes !== 1) {
        throw new WorkerStorageBindingError(
          'revision_conflict',
          'Worker storage reservation changed concurrently.'
        );
      }
      insertContributor(owner, contributor, requireIdentity(input.launchId, 'AgentSession'));
      return requireWorkerStorageBinding(owner, input.storageRef);
    }
  );
}

/** Adds one authorized contributor to an already attached shared Sandbox generation. */
export function admitWorkerStorageContributor(
  owner: WorkerStorageBindingDb,
  input: WorkerStorageSelectionInput & { readonly now?: string }
): WorkerStorageBinding {
  const now = input.now ?? new Date().toISOString();
  return commitInSingleFileTransaction(
    owner.sqlite,
    () => {
      const binding = requireWorkerStorageBinding(owner, input.storageRef);
      assertAdmission(binding, input);
      if (binding.layoutDigest !== workerStorageLayoutDigest(input.layout)) {
        throw new WorkerStorageBindingError(
          'layout_conflict',
          'Attached Worker storage cannot change its active target set.'
        );
      }
      if (binding.revision !== input.expectedRevision) throw revisionConflict();
      if (binding.state !== 'attached') {
        throw new WorkerStorageBindingError('occupied', 'Worker storage is not attached.');
      }
      const contributor = prepareWorkerStorageContributor(
        binding,
        input,
        now,
        binding.attachmentGeneration
      );
      if (!input.authorizeContributor(contributor)) {
        throw new WorkerStorageBindingError(
          'authorization_denied',
          'Worker storage contributor is not currently authorized.'
        );
      }
      const existing = owner.sqlite
        .prepare(
          'SELECT contributor_ref FROM worker_storage_contributors WHERE contributor_ref = ?'
        )
        .get(contributor.contributorRef);
      if (existing) {
        return { kind: 'idempotent', value: binding };
      }
      return { kind: 'proceed', evidence: { binding, contributor } };
    },
    ({ binding }) => {
      verifyObjectFactGate({
        ownerModule: 'Execution',
        object: 'Volume',
        originalKey: binding.storageRef,
        versionEvidence: {
          kind: 'revision',
          expected: input.expectedRevision,
          actual: binding.revision,
        },
        liveAuthority: true,
      });
    },
    (_, { binding, contributor }) => {
      const changed = owner.sqlite
        .prepare(
          `UPDATE worker_storage_bindings SET revision = revision + 1, updated_at = ?
           WHERE storage_ref = ? AND revision = ? AND state = 'attached'`
        )
        .run(now, binding.storageRef, binding.revision);
      if (changed.changes !== 1) throw revisionConflict();
      insertContributor(owner, contributor);
      return requireWorkerStorageBinding(owner, input.storageRef);
    }
  );
}

/** Records exact host attachment and per-target initialization proof on an Attached Volume. */
export function activateWorkerStorageAttachment(
  owner: WorkerStorageBindingDb,
  input: {
    readonly attachmentGeneration: number;
    readonly expectedRevision: number;
    readonly now?: string;
    readonly sandboxBindingRef: string;
    readonly storageRef: string;
    readonly createOriginPhysicalEpoch?: string;
    readonly targets: readonly WorkerStorageTarget[];
  }
): WorkerStorageBinding {
  const expectedSandboxRef = requireIdentity(input.sandboxBindingRef, 'Sandbox binding');
  return commitInSingleFileTransaction(
    owner.sqlite,
    () => {
      const binding = requireWorkerStorageBinding(owner, input.storageRef);
      assertExactAttachment(
        binding,
        input.expectedRevision,
        input.attachmentGeneration,
        'attached'
      );
      if (binding.currentSandboxBindingRef !== expectedSandboxRef) {
        throw revisionConflict();
      }
      assertCurrentCreateStorageEpoch(owner, binding, input.createOriginPhysicalEpoch);
      const retainedTargets = verifiedInitializedTargets(binding, input.targets);
      if (JSON.stringify(binding.targets) === JSON.stringify(retainedTargets)) {
        return { kind: 'idempotent', value: binding };
      }
      return { kind: 'proceed', evidence: { binding, retainedTargets } };
    },
    ({ binding }) => {
      verifyObjectFactGate({
        ownerModule: 'Execution',
        object: 'Volume',
        originalKey: binding.storageRef,
        versionEvidence: {
          kind: 'revision',
          expected: input.expectedRevision,
          actual: binding.revision,
        },
        liveAuthority: true,
      });
    },
    (_, { binding, retainedTargets }) => {
      const changed = owner.sqlite
        .prepare(
          `UPDATE worker_storage_bindings
           SET revision = revision + 1, targets_json = ?, updated_at = ?
           WHERE storage_ref = ? AND revision = ? AND attachment_generation = ?
             AND state = 'attached' AND current_sandbox_binding_ref = ?`
        )
        .run(
          JSON.stringify(retainedTargets),
          input.now ?? new Date().toISOString(),
          binding.storageRef,
          binding.revision,
          binding.attachmentGeneration,
          expectedSandboxRef
        );
      if (changed.changes !== 1) throw revisionConflict();
      return requireWorkerStorageBinding(owner, input.storageRef);
    }
  );
}

/** Rechecks original same-Epoch Create authority in the Volume writer transaction. */
function assertCurrentCreateStorageEpoch(
  owner: WorkerStorageBindingDb,
  binding: WorkerStorageBinding,
  originPhysicalEpoch: string | undefined
): void {
  if (originPhysicalEpoch === undefined) return;
  const ready = owner.sqlite
    .prepare(`
      SELECT 1 FROM nanohost_runtime_targets
      WHERE target_id=? AND deployment_id=? AND ready=1
        AND predecessor_fenced=1 AND physical_epoch=?
    `)
    .get(binding.runtimeTargetId, binding.deploymentId, originPhysicalEpoch);
  if (!ready)
    throw new WorkerStorageBindingError(
      'storage_fenced',
      'Create Epoch changed before Volume write.'
    );
}

/** Applies exact active initialization proof while preserving all inactive retained targets. */
function verifiedInitializedTargets(
  binding: WorkerStorageBinding,
  inputTargets: readonly WorkerStorageTarget[]
): WorkerStorageTarget[] {
  const targets = normalizeStoredTargets(inputTargets);
  const activeTargets = binding.targets.filter((target) => target.active);
  if (
    targets.some((target) => !target.initialized) ||
    JSON.stringify(targets.map(withoutInitialization)) !==
      JSON.stringify(activeTargets.map(withoutInitialization))
  ) {
    throw new WorkerStorageBindingError(
      'layout_conflict',
      'Worker storage target initialization does not match the admitted layout.'
    );
  }
  const initializedByTarget = new Map(targets.map((target) => [target.target, target]));
  return binding.targets.map((target) => {
    const initialized = initializedByTarget.get(target.target);
    return initialized ? { ...target, initialized: initialized.initialized } : target;
  });
}

/** Releases one exact reservation or attachment only after ordinary cleanup proof. */
export function releaseWorkerStorageAttachment(
  owner: WorkerStorageBindingDb,
  input: {
    readonly attachmentGeneration: number;
    readonly cleanupProved: boolean;
    readonly expectedRevision: number;
    readonly now?: string;
    readonly sandboxBindingRef?: string | null;
    readonly storageRef: string;
    readonly createOriginPhysicalEpoch?: string;
    readonly initializedTargets?: readonly WorkerStorageTarget[];
  }
): WorkerStorageBinding {
  if (!input.cleanupProved) {
    throw new WorkerStorageBindingError('storage_fenced', 'Worker storage cleanup is not proved.');
  }
  return commitInSingleFileTransaction(
    owner.sqlite,
    () => {
      const binding = requireWorkerStorageBinding(owner, input.storageRef);
      // A9 / V2: Terminal Lost ('unknown') Volume can NEVER return to Ready ('idle').
      if (binding.state !== 'attached') {
        throw new WorkerStorageBindingError('storage_fenced', 'Worker storage is not releasable.');
      }
      assertExactAttachment(
        binding,
        input.expectedRevision,
        input.attachmentGeneration,
        'attached'
      );
      assertCurrentCreateStorageEpoch(owner, binding, input.createOriginPhysicalEpoch);
      if (binding.currentSandboxBindingRef !== (input.sandboxBindingRef ?? null)) {
        throw new WorkerStorageBindingError(
          'storage_fenced',
          'Worker storage Sandbox cleanup proof does not match.'
        );
      }
      const targets = input.initializedTargets
        ? verifiedInitializedTargets(binding, input.initializedTargets)
        : binding.targets;
      return { kind: 'proceed', evidence: { binding, targets } };
    },
    ({ binding }) => {
      verifyLifecycleGate({
        ownerModule: 'Execution',
        object: 'Volume',
        edgeId: 'V2',
        originalKey: binding.storageRef,
        currentState: 'Attached',
        nextState: 'Ready',
        versionEvidence: {
          kind: 'revision',
          expected: input.expectedRevision,
          actual: binding.revision,
        },
        liveAuthority: input.cleanupProved,
      });
    },
    (_, { binding, targets }) => {
      const changed = owner.sqlite
        .prepare(
          `UPDATE worker_storage_bindings
           SET revision = revision + 1, state = 'idle', writer_hold = 0,
               current_work_slot_ref = NULL,
               current_sandbox_binding_ref = NULL, targets_json = ?, updated_at = ?
           WHERE storage_ref = ? AND revision = ? AND attachment_generation = ?
             AND state = 'attached'`
        )
        .run(
          JSON.stringify(targets),
          input.now ?? new Date().toISOString(),
          binding.storageRef,
          binding.revision,
          binding.attachmentGeneration
        );
      if (changed.changes !== 1) throw revisionConflict();
      return requireWorkerStorageBinding(owner, input.storageRef);
    }
  );
}

/** Records V3 loss while preserving the exact writer of an unproved Sandbox Stop. */
export function markWorkerStorageAttachmentUnknown(
  owner: WorkerStorageBindingDb,
  input: {
    readonly attachmentGeneration: number;
    readonly clearOccupant?: boolean;
    readonly expectedRevision: number;
    readonly now?: string;
    readonly sandboxBindingRef?: string | null;
    readonly storageRef: string;
  }
): WorkerStorageBinding {
  return commitInSingleFileTransaction(
    owner.sqlite,
    () => {
      const binding = requireWorkerStorageBinding(owner, input.storageRef);
      if (binding.state !== 'attached' && (!input.clearOccupant || binding.state !== 'unknown')) {
        throw new WorkerStorageBindingError('storage_fenced', 'Worker storage is not attachable.');
      }
      assertExactAttachment(
        binding,
        input.expectedRevision,
        input.attachmentGeneration,
        binding.state
      );
      if (
        input.sandboxBindingRef !== undefined &&
        binding.currentSandboxBindingRef !== input.sandboxBindingRef
      ) {
        throw new WorkerStorageBindingError(
          'storage_fenced',
          'Worker storage Sandbox binding does not match.'
        );
      }
      // A failed Delete leaves the original Sandbox responsible for the writer.
      // Only S12/S13 can settle it or transfer the hold to post-Stop inspection.
      if (
        !input.clearOccupant &&
        binding.currentSandboxBindingRef &&
        (binding.writerHold ||
          drizzle(owner.sqlite).get(sql`
            SELECT 1 FROM sandbox_runtime_records
            WHERE sandbox_binding_ref = ${binding.currentSandboxBindingRef}
              AND lifecycle_state IN ('closing', 'lost')`))
      )
        return { kind: 'idempotent', value: binding };
      return { kind: 'proceed', evidence: { binding } };
    },
    ({ binding }) => {
      if (binding.state === 'attached') {
        verifyLifecycleGate({
          ownerModule: 'Execution',
          object: 'Volume',
          edgeId: 'V3',
          originalKey: binding.storageRef,
          currentState: 'Attached',
          nextState: 'Lost',
          versionEvidence: {
            kind: 'revision',
            expected: input.expectedRevision,
            actual: binding.revision,
          },
          liveAuthority: true,
        });
      } else {
        verifyObjectFactGate({
          ownerModule: 'Execution',
          object: 'Volume',
          originalKey: binding.storageRef,
          versionEvidence: {
            kind: 'revision',
            expected: input.expectedRevision,
            actual: binding.revision,
          },
          liveAuthority: true,
        });
      }
    },
    (_, { binding }) => {
      const changed = input.clearOccupant
        ? owner.sqlite
            .prepare(
              `UPDATE worker_storage_bindings
               SET revision = revision + 1, state = 'unknown',
                   current_work_slot_ref = NULL, current_sandbox_binding_ref = NULL, updated_at = ?
               WHERE storage_ref = ? AND revision = ? AND attachment_generation = ?
                 AND state = ?`
            )
            .run(
              input.now ?? new Date().toISOString(),
              binding.storageRef,
              binding.revision,
              binding.attachmentGeneration,
              binding.state
            )
        : owner.sqlite
            .prepare(
              `UPDATE worker_storage_bindings
               SET revision = revision + 1, state = 'unknown', updated_at = ?
               WHERE storage_ref = ? AND revision = ? AND attachment_generation = ?
                 AND state = ?`
            )
            .run(
              input.now ?? new Date().toISOString(),
              binding.storageRef,
              binding.revision,
              binding.attachmentGeneration,
              binding.state
            );
      if (changed.changes !== 1) throw revisionConflict();
      return requireWorkerStorageBinding(owner, input.storageRef);
    }
  );
}

/** Reserves an idle unreferenced Volume for Host erasure (V5) or direct hostless deletion (V6). */
export function markWorkerStoragePurgePending(
  owner: WorkerStorageBindingDb,
  input: {
    readonly authorizePurge: () => boolean;
    readonly deleteDeadlineAt?: string;
    readonly deleteRequestId?: string;
    readonly expectedRevision: number;
    readonly hasSurvivingReferences: () => boolean;
    readonly hostless?: boolean;
    readonly now?: string;
    readonly storageRef: string;
  }
): WorkerStorageBinding {
  return commitInSingleFileTransaction(
    owner.sqlite,
    () => {
      const binding = requireWorkerStorageBinding(owner, input.storageRef);
      const authorized = input.authorizePurge();
      if (!authorized) {
        throw new WorkerStorageBindingError(
          'authorization_denied',
          'Worker storage purge is not authorized.'
        );
      }
      if (binding.revision !== input.expectedRevision) throw revisionConflict();
      if (binding.state !== 'idle' || input.hasSurvivingReferences()) {
        throw new WorkerStorageBindingError(
          'purge_blocked',
          'Worker storage still has an attachment or surviving reference.'
        );
      }
      const isHostless = Boolean(input.hostless && binding.targets.every((t) => !t.initialized));
      return { kind: 'proceed', evidence: { binding, authorized, isHostless } };
    },
    ({ binding, authorized, isHostless }) => {
      if (isHostless) {
        // Frozen v3.1 (V6): unmaterialized/hostless Volume deletes directly Ready -> Deleted.
        verifyLifecycleGate({
          ownerModule: 'Execution',
          object: 'Volume',
          edgeId: 'V6',
          originalKey: binding.storageRef,
          currentState: 'Ready',
          nextState: 'Deleted',
          versionEvidence: {
            kind: 'revision',
            expected: input.expectedRevision,
            actual: binding.revision,
          },
          liveAuthority: authorized,
        });
      } else {
        verifyLifecycleGate({
          ownerModule: 'Execution',
          object: 'Volume',
          edgeId: 'V5',
          originalKey: binding.storageRef,
          currentState: 'Ready',
          nextState: 'Deleting',
          versionEvidence: {
            kind: 'revision',
            expected: input.expectedRevision,
            actual: binding.revision,
          },
          liveAuthority: authorized,
        });
      }
    },
    (_, { binding, isHostless }) => {
      const now = input.now ?? new Date().toISOString();
      const deleteRequestId =
        input.deleteRequestId ?? `purge:${binding.storageRef}:${binding.revision}`;
      const deleteDeadlineAt =
        input.deleteDeadlineAt ?? new Date(Date.parse(now) + 5 * 60_000).toISOString();
      const changed = owner.sqlite
        .prepare(
          `UPDATE worker_storage_bindings
           SET revision = revision + 1,
               state = ?,
               delete_request_id = ?,
               delete_deadline_at = ?,
               purged_at = ?,
               updated_at = ?
           WHERE storage_ref = ? AND revision = ? AND state = 'idle'`
        )
        .run(
          isHostless ? 'purged' : 'purge-pending',
          isHostless ? null : deleteRequestId,
          isHostless ? null : deleteDeadlineAt,
          isHostless ? now : null,
          now,
          binding.storageRef,
          binding.revision
        );
      if (changed.changes !== 1) throw revisionConflict();
      return requireWorkerStorageBinding(owner, input.storageRef);
    }
  );
}

/** Starts per-Volume deletion (V6 hostless, V5 materialized) for a Deleted Workspace after W8. */
export function wipeDeletedWorkspaceVolumes(
  owner: WorkerStorageBindingDb,
  input: {
    readonly workspaceId: string;
    readonly volumeRefs?: readonly string[];
    readonly now?: string;
  }
): number {
  const bindings = listWorkerStorageBindings(owner, {
    workspaceId: input.workspaceId,
    authorizeContributor: () => true,
  });
  let wiped = 0;
  for (const binding of bindings) {
    if (binding.state !== 'idle') continue;
    if (input.volumeRefs && !input.volumeRefs.includes(binding.storageRef)) continue;
    markWorkerStoragePurgePending(owner, {
      storageRef: binding.storageRef,
      expectedRevision: binding.revision,
      authorizePurge: () => true,
      hasSurvivingReferences: () => false,
      hostless: !binding.hostStoreId && binding.targets.every((target) => !target.initialized),
      ...(input.now ? { now: input.now } : {}),
    });
    wiped += 1;
  }
  return wiped;
}

/** Settles one exact purge result without widening an uncertain result to success. */
export function settleWorkerStoragePurge(
  owner: WorkerStorageBindingDb,
  input: {
    readonly expectedRevision: number;
    readonly now?: string;
    readonly outcome: 'purged' | 'retained' | 'unknown';
    readonly storageRef: string;
  }
): WorkerStorageBinding {
  return commitInSingleFileTransaction(
    owner.sqlite,
    () => {
      const binding = requireWorkerStorageBinding(owner, input.storageRef);
      if (binding.revision !== input.expectedRevision || binding.state !== 'purge-pending') {
        throw revisionConflict();
      }
      return { kind: 'proceed', evidence: { binding } };
    },
    ({ binding }) => {
      if (input.outcome === 'purged') {
        verifyLifecycleGate({
          ownerModule: 'Execution',
          object: 'Volume',
          edgeId: 'V7',
          originalKey: binding.storageRef,
          currentState: 'Deleting',
          nextState: 'Deleted',
          versionEvidence: {
            kind: 'revision',
            expected: input.expectedRevision,
            actual: binding.revision,
          },
          liveAuthority: true,
        });
      } else {
        // Frozen v3.1 (A10): Deleting never returns to Ready. Any non-erased outcome settles via V8 (Deleting -> Lost).
        verifyLifecycleGate({
          ownerModule: 'Execution',
          object: 'Volume',
          edgeId: 'V8',
          originalKey: binding.storageRef,
          currentState: 'Deleting',
          nextState: 'Lost',
          versionEvidence: {
            kind: 'revision',
            expected: input.expectedRevision,
            actual: binding.revision,
          },
          liveAuthority: true,
        });
      }
    },
    (_, { binding }) => {
      const now = input.now ?? new Date().toISOString();
      const state = input.outcome === 'purged' ? 'purged' : 'unknown';
      const changed = owner.sqlite
        .prepare(
          `UPDATE worker_storage_bindings
           SET revision = revision + 1, state = ?, purged_at = ?, updated_at = ?
           WHERE storage_ref = ? AND revision = ? AND state = 'purge-pending'`
        )
        .run(
          state,
          input.outcome === 'purged' ? now : null,
          now,
          binding.storageRef,
          binding.revision
        );
      if (changed.changes !== 1) throw revisionConflict();
      return requireWorkerStorageBinding(owner, input.storageRef);
    }
  );
}

/** Computes the exact host-verifiable canonical image storage-layout digest. */
export function workerStorageLayoutDigest(layoutInput: WorkerStorageLayout): string {
  const layout = normalizeWorkerStorageLayout(layoutInput);
  return sha256(
    JSON.stringify({
      family: layout.family,
      version: layout.version,
      uid: layout.uid,
      gid: layout.gid,
      workingDirectory: layout.workingDirectory,
      platform: {
        architecture: layout.platform.architecture,
        os: layout.platform.os,
      },
      targets: layout.targets,
    })
  );
}

/** Computes the opaque host scope identity without disclosing Workspace metadata. */
export function workerStorageScopeDigest(workspaceId: string): string {
  return sha256(JSON.stringify({ workspaceId: requireIdentity(workspaceId, 'Workspace') }));
}

/** Derives the default stable mutable-worktree slot for one Workspace Thread. */
export function workerStorageDefaultWorkSlotRef(workspaceId: string, threadId: string): string {
  return opaqueRef(
    'wsl',
    `${requireIdentity(workspaceId, 'Workspace')}\0${requireIdentity(threadId, 'Thread')}`
  );
}

/** Reads one required association. */
function requireWorkerStorageBinding(
  owner: WorkerStorageBindingDb,
  storageRef: string
): WorkerStorageBinding {
  const binding = getWorkerStorageBinding(owner, { storageRef });
  if (!binding) {
    throw new WorkerStorageBindingError('not_found', 'Worker storage association was not found.');
  }
  return binding;
}

/** Applies all current deterministic reuse gates to one explicit choice. */
function assertSelectable(binding: WorkerStorageBinding, input: WorkerStorageSelectionInput): void {
  assertAdmission(binding, input);
  if (binding.revision !== input.expectedRevision) throw revisionConflict();
  if (
    binding.state === 'unknown' ||
    binding.state === 'purge-pending' ||
    binding.state === 'purged'
  ) {
    throw new WorkerStorageBindingError('storage_fenced', 'Worker storage is fenced.');
  }
  if (binding.state !== 'idle') {
    throw new WorkerStorageBindingError('occupied', 'Worker storage already has an attachment.');
  }
}

/** Applies scope, layout, audience, and adjudication gates independent of occupancy. */
function assertAdmission(binding: WorkerStorageBinding, input: WorkerStorageSelectionInput): void {
  requireIdentity(input.responsibleUserId, 'responsible user');
  requireIdentity(input.threadId, 'Thread');
  if (binding.workspaceId !== requireIdentity(input.workspaceId, 'Workspace')) {
    throw new WorkerStorageBindingError(
      'cross_workspace_forbidden',
      'Worker storage cannot cross Workspaces.'
    );
  }
  if (!workerStorageLayoutsCompatible(binding.layout, input.layout)) {
    throw new WorkerStorageBindingError(
      'layout_conflict',
      'Worker storage layout is incompatible.'
    );
  }
  if (!binding.contributors.every(input.authorizeContributor)) {
    throw new WorkerStorageBindingError(
      'authorization_denied',
      'Worker storage contributor audience is no longer authorized.'
    );
  }
  // ponytail: until adjudication targets are server-derived, reviews reuse only review-only storage.
  const adjudicated = new Set(input.adjudicatedThreadIds ?? []);
  if (
    input.purpose === 'independent-review' &&
    binding.contributors.some(
      (contributor) => contributor.purpose === 'work' || adjudicated.has(contributor.threadId)
    )
  ) {
    throw new WorkerStorageBindingError(
      'independent_review_conflict',
      'Independent review cannot reuse contributor storage.'
    );
  }
}

/** Inserts one append-only contributor row. */
function insertContributor(
  owner: WorkerStorageBindingDb,
  contributor: WorkerStorageContributor,
  reservationLaunchId: string | null = null
): void {
  owner.sqlite
    .prepare(
      `INSERT INTO worker_storage_contributors (
         contributor_ref, storage_ref, attachment_generation, workspace_id, responsible_user_id,
         thread_id, goal_id, task_id, purpose, work_slot_ref, created_at, reservation_launch_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      contributor.contributorRef,
      contributor.storageRef,
      contributor.attachmentGeneration,
      contributor.workspaceId,
      contributor.responsibleUserId,
      contributor.threadId,
      contributor.goalId,
      contributor.taskId,
      contributor.purpose,
      contributor.workSlotRef,
      contributor.createdAt,
      reservationLaunchId
    );
}

/** Selects an existing authorized slot or derives one stable private slot for a new Thread. */
export function resolveWorkerStorageWorkSlotRef(
  binding: Pick<WorkerStorageBinding, 'workspaceId' | 'contributors'>,
  input: Pick<WorkerStorageSelectionInput, 'threadId' | 'responsibleUserId'> & {
    readonly reuseWorkSlotRef?: string;
  }
): string {
  if (input.reuseWorkSlotRef) {
    const selected = requireIdentity(input.reuseWorkSlotRef, 'work slot');
    if (!binding.contributors.some((contributor) => contributor.workSlotRef === selected)) {
      throw new WorkerStorageBindingError(
        'authorization_denied',
        'Selected Worker storage work slot is unavailable.'
      );
    }
    return selected;
  }
  const sameThread = [...binding.contributors]
    .reverse()
    .find(
      (contributor) =>
        contributor.threadId === input.threadId &&
        contributor.responsibleUserId === input.responsibleUserId
    );
  return (
    sameThread?.workSlotRef ?? workerStorageDefaultWorkSlotRef(binding.workspaceId, input.threadId)
  );
}

/** Projects one strict SQLite row and its append-only contributor rows. */
function bindingFromRow(
  owner: WorkerStorageBindingDb,
  row: WorkerStorageBindingRow
): WorkerStorageBinding {
  const targets = readRetainedV1(row, () =>
    normalizeStoredTargets(JSON.parse(row.targets_json) as unknown)
  );
  const layout: WorkerStorageLayout = normalizeWorkerStorageLayout({
    family: row.layout_family,
    version: row.layout_version,
    uid: row.owner_uid,
    gid: row.owner_gid,
    workingDirectory: row.working_directory,
    platform: { architecture: row.platform_architecture, os: row.platform_os },
    targets: targets.filter(({ active }) => active).map(({ target }) => ({ target })),
  });
  if (
    row.layout_digest !== workerStorageLayoutDigest(layout) ||
    row.scope_digest !== workerStorageScopeDigest(row.workspace_id)
  ) {
    throw new WorkerStorageBindingError('storage_fenced', 'Worker storage metadata is invalid.');
  }
  const rows = owner.sqlite
    .prepare(
      `SELECT * FROM worker_storage_contributors
       WHERE storage_ref = ? ORDER BY attachment_generation`
    )
    .all(row.storage_ref) as WorkerStorageContributorRow[];
  // A later contributor can reuse the same slot. Only the reservation row names the creator.
  const reservation =
    row.current_work_slot_ref === null
      ? undefined
      : rows.find(
          (item) =>
            item.attachment_generation === row.attachment_generation &&
            item.reservation_launch_id !== null
        );
  if (
    row.current_work_slot_ref !== null &&
    (!reservation?.reservation_launch_id || reservation.work_slot_ref !== row.current_work_slot_ref)
  )
    throw new WorkerStorageBindingError('storage_fenced', 'Worker storage reservation is invalid.');
  const contributors = rows.map(contributorFromRow);
  if (contributors.some((contributor) => contributor.workspaceId !== row.workspace_id)) {
    throw new WorkerStorageBindingError('storage_fenced', 'Worker storage lineage is invalid.');
  }
  return {
    attachmentGeneration: row.attachment_generation,
    contributors,
    createdAt: row.created_at,
    reservationLaunchId: reservation?.reservation_launch_id ?? null,
    currentSandboxBindingRef: row.current_sandbox_binding_ref,
    currentThreadId: reservation?.thread_id ?? null,
    currentWorkSlotRef: row.current_work_slot_ref,
    ...(row.delete_deadline_at && row.state === 'purge-pending'
      ? { deleteDeadlineAt: row.delete_deadline_at }
      : {}),
    ...(row.delete_request_id && row.state === 'purge-pending'
      ? { deleteRequestId: row.delete_request_id }
      : {}),
    ...(row.delete_loss_reason ? { deleteLossReason: row.delete_loss_reason } : {}),
    deploymentId: row.deployment_id,
    ...(row.host_store_id ? { hostStoreId: row.host_store_id } : {}),
    layout,
    layoutDigest: row.layout_digest,
    purgedAt: row.purged_at,
    revision: row.revision,
    runtimeTargetId: row.runtime_target_id,
    scopeDigest: row.scope_digest,
    state: row.state,
    storageRef: row.storage_ref,
    targets,
    updatedAt: row.updated_at,
    workspaceId: row.workspace_id,
    ...(row.state === 'attached' && row.writer_hold === 1 ? { writerHold: true } : {}),
  };
}

/** Projects one contributor row. */
function contributorFromRow(row: WorkerStorageContributorRow): WorkerStorageContributor {
  return {
    attachmentGeneration: row.attachment_generation,
    contributorRef: row.contributor_ref,
    createdAt: row.created_at,
    goalId: row.goal_id,
    purpose: row.purpose,
    responsibleUserId: row.responsible_user_id,
    storageRef: row.storage_ref,
    taskId: row.task_id,
    threadId: row.thread_id,
    workspaceId: row.workspace_id,
    workSlotRef: row.work_slot_ref,
  };
}

/** Validates and canonicalizes an image-derived storage layout. */
function normalizeWorkerStorageLayout(layout: WorkerStorageLayout): WorkerStorageLayout {
  const targets = layout.targets
    .map(({ target }) => ({ target: requireAbsolutePath(target, 'storage target') }))
    .sort((left, right) => compareCodeUnits(left.target, right.target));
  // Compare absolute directory identities without changing admitted target bytes.
  const targetPaths = new Set(targets.map(({ target }) => posix.resolve(target)));
  if (targets.length === 0 || targetPaths.size !== targets.length) {
    throw new WorkerStorageBindingError('layout_conflict', 'Worker storage targets are invalid.');
  }
  for (const { target } of targets) {
    // Punctuation can sort between a parent and child, so check every canonical ancestor.
    for (let parent = posix.dirname(target); parent !== '/'; parent = posix.dirname(parent)) {
      if (targetPaths.has(parent)) {
        throw new WorkerStorageBindingError('layout_conflict', 'Worker storage targets overlap.');
      }
    }
  }
  if (
    !Number.isSafeInteger(layout.uid) ||
    layout.uid < 0 ||
    !Number.isSafeInteger(layout.gid) ||
    layout.gid < 0
  ) {
    throw new WorkerStorageBindingError('layout_conflict', 'Worker storage ownership is invalid.');
  }
  return {
    family: layout.family === null ? null : requireIdentity(layout.family, 'storage family'),
    version: layout.version === null ? null : requireIdentity(layout.version, 'storage version'),
    uid: layout.uid,
    gid: layout.gid,
    workingDirectory: requireAbsolutePath(layout.workingDirectory, 'working directory'),
    platform: {
      architecture: requireIdentity(layout.platform.architecture, 'platform architecture'),
      os: requireIdentity(layout.platform.os, 'platform operating system'),
    },
    targets,
  };
}

/** Reads retained target facts without forwarding annotations or accepting unsupported required semantics. */
function normalizeStoredTargets(value: unknown): WorkerStorageTarget[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new WorkerStorageBindingError('storage_fenced', 'Worker storage targets are invalid.');
  }
  const targets = value.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new WorkerStorageBindingError('storage_fenced', 'Worker storage target is invalid.');
    }
    const record = entry as Record<string, unknown>;
    if (
      (record.requiredFeatures !== undefined &&
        (!Array.isArray(record.requiredFeatures) || record.requiredFeatures.length !== 0)) ||
      typeof record.active !== 'boolean' ||
      typeof record.initialized !== 'boolean'
    ) {
      throw new WorkerStorageBindingError('storage_fenced', 'Worker storage target is invalid.');
    }
    return {
      active: record.active,
      initialized: record.initialized,
      target: requireAbsolutePath(record.target, 'storage target'),
      volumeRef: requireIdentity(record.volumeRef, 'volume'),
    };
  });
  targets.sort((left, right) => compareCodeUnits(left.target, right.target));
  return targets;
}

/** Returns whether an image can reuse the same physical target identities. */
function workerStorageLayoutsCompatible(
  currentInput: WorkerStorageLayout,
  requestedInput: WorkerStorageLayout
): boolean {
  const current = normalizeWorkerStorageLayout(currentInput);
  const requested = normalizeWorkerStorageLayout(requestedInput);
  return (
    current.family === requested.family &&
    current.version === requested.version &&
    current.uid === requested.uid &&
    current.gid === requested.gid &&
    current.workingDirectory === requested.workingDirectory &&
    current.platform.architecture === requested.platform.architecture &&
    current.platform.os === requested.platform.os
  );
}

/** Retains removed volume identities and initializes only newly admitted targets. */
export function mergeWorkerStorageTargets(
  storageRef: string,
  current: readonly WorkerStorageTarget[],
  requestedLayout: WorkerStorageLayout
): WorkerStorageTarget[] {
  const currentByPath = new Map(current.map((target) => [target.target, target]));
  const requestedPaths = new Set(requestedLayout.targets.map((target) => target.target));
  const merged = current.map((target) => ({
    ...target,
    active: requestedPaths.has(target.target),
  }));
  for (const { target } of requestedLayout.targets) {
    if (!currentByPath.has(target)) {
      merged.push({
        active: true,
        initialized: false,
        target,
        volumeRef: opaqueRef('wsv', `${storageRef}\0${target}`),
      });
    }
  }
  return merged.sort((left, right) => compareCodeUnits(left.target, right.target));
}

/** Checks the complete exact attachment identity and expected CAS revision. */
function assertExactAttachment(
  binding: WorkerStorageBinding,
  expectedRevision: number,
  attachmentGeneration: number,
  state: 'attached' | 'unknown'
): void {
  if (
    binding.revision !== expectedRevision ||
    binding.attachmentGeneration !== attachmentGeneration ||
    binding.state !== state
  ) {
    throw revisionConflict();
  }
}

/** Drops only the initialization fact for exact target identity comparison. */
function withoutInitialization(target: WorkerStorageTarget): { target: string; volumeRef: string } {
  return { target: target.target, volumeRef: target.volumeRef };
}

/** Requires one canonical absolute POSIX path. */
function requireAbsolutePath(value: unknown, label: string): string {
  if (
    typeof value !== 'string' ||
    value.length < 2 ||
    value.length > 4096 ||
    !posix.isAbsolute(value) ||
    posix.normalize(value) !== value ||
    value === '/'
  ) {
    throw new WorkerStorageBindingError('layout_conflict', `Worker ${label} is invalid.`);
  }
  return value;
}

/** Requires one bounded non-empty identity. */
function requireIdentity(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 512) {
    throw new WorkerStorageBindingError('authorization_denied', `Worker ${label} is invalid.`);
  }
  return value;
}

/** Creates one opaque stable private reference. */
function opaqueRef(prefix: 'wsv' | 'wsl' | 'wsc', value: string): string {
  return `${prefix}_${createHash('sha256').update(value).digest('hex').slice(0, 32)}`;
}

/** Computes one lowercase canonical SHA-256 digest. */
function sha256(value: string): string {
  return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`;
}

/** Returns the stable stale-state refusal. */
function revisionConflict(): WorkerStorageBindingError {
  return new WorkerStorageBindingError('revision_conflict', 'Worker storage revision changed.');
}

/** Derives the exact proposed contributor for the post-open authority check and native CAS. */
export function prepareWorkerStorageContributor(
  binding: Pick<WorkerStorageBinding, 'storageRef' | 'workspaceId' | 'contributors'>,
  input: Omit<WorkerStorageSelectionInput, 'storageRef' | 'expectedRevision'> & {
    readonly reuseWorkSlotRef?: string;
  },
  now: string,
  generation: number
): WorkerStorageContributor {
  return {
    attachmentGeneration: generation,
    contributorRef: opaqueRef(
      'wsc',
      `${binding.storageRef}\0${generation}\0${input.responsibleUserId}\0${input.threadId}\0${input.goalId ?? ''}\0${input.taskId ?? ''}\0${input.purpose}`
    ),
    createdAt: now,
    goalId: input.goalId ?? null,
    purpose: input.purpose,
    responsibleUserId: requireIdentity(input.responsibleUserId, 'responsible user'),
    storageRef: binding.storageRef,
    taskId: input.taskId ?? null,
    threadId: requireIdentity(input.threadId, 'Thread'),
    workspaceId: binding.workspaceId,
    workSlotRef: resolveWorkerStorageWorkSlotRef(binding, input),
  };
}

/** Exact active Scheduler facts; changed Core references refuse the existing purge admission. */
export function workerStorageSchedulerRows(db: CoreDb, storageRef: string, workspaceId: string) {
  return (
    db.sqlite
      .prepare(`SELECT queue_entry_id AS queueEntryId, status, turn_id AS turnId,
    worker_storage_choice_json AS choice FROM scheduler_admission_entries
    WHERE workspace_id = ?
      AND status IN ('queued','denied','admitted') ORDER BY queue_entry_id`)
      .all(workspaceId) as {
      queueEntryId: string;
      status: string;
      turnId: string;
      choice: string | null;
    }[]
  ).filter((row) => {
    if (row.choice === null) return false;
    const choice: unknown = JSON.parse(row.choice);
    return (
      typeof choice === 'object' &&
      choice !== null &&
      'kind' in choice &&
      choice.kind === 'selected' &&
      'storageRef' in choice &&
      choice.storageRef === storageRef
    );
  });
}
