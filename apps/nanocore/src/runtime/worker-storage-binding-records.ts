import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { compareCodeUnits, readRetainedV1 } from '@openkit/protocol';
import type Database from 'better-sqlite3';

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

/** Stable typed refusal code from the private storage owner. */
export type WorkerStorageBindingErrorCode =
  | 'authorization_denied'
  | 'cross_workspace_forbidden'
  | 'independent_review_conflict'
  | 'layout_conflict'
  | 'not_found'
  | 'occupied'
  | 'purge_blocked'
  | 'revision_conflict'
  | 'storage_fenced';

/** Stable typed refusal from the private storage owner. */
export class WorkerStorageBindingError extends Error {
  public constructor(
    public readonly code: WorkerStorageBindingErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'WorkerStorageBindingError';
  }
}

/** Input shared by explicit selection and attachment reservation. */
export interface WorkerStorageSelectionInput {
  readonly adjudicatedThreadIds?: readonly string[] | undefined;
  readonly authorizeContributor: AuthorizeWorkerStorageContributor;
  readonly expectedRevision: number;
  readonly goalId?: string | null | undefined;
  readonly layout: WorkerStorageLayout;
  readonly purpose: 'work' | 'independent-review';
  readonly responsibleUserId: string;
  readonly storageRef: string;
  readonly taskId?: string | null | undefined;
  readonly threadId: string;
  readonly workspaceId: string;
}

/** Raw SQLite row shape for `worker_storage_bindings`. */
export interface WorkerStorageBindingRow {
  readonly schemaVersion: unknown;
  readonly attachment_generation: number;
  readonly created_at: string;
  readonly current_sandbox_binding_ref: string | null;
  readonly current_work_slot_ref: string | null;
  readonly delete_deadline_at: string | null;
  readonly delete_loss_reason: string | null;
  readonly delete_request_id: string | null;
  readonly deployment_id: string;
  readonly host_store_id: string | null;
  readonly layout_digest: string;
  readonly layout_family: string | null;
  readonly layout_version: string | null;
  readonly owner_gid: number;
  readonly owner_uid: number;
  readonly platform_architecture: string;
  readonly platform_os: string;
  readonly purged_at: string | null;
  readonly revision: number;
  readonly runtime_target_id: string;
  readonly scope_digest: string;
  readonly state: WorkerStorageBinding['state'];
  readonly storage_ref: string;
  readonly targets_json: string;
  readonly updated_at: string;
  readonly working_directory: string;
  readonly workspace_id: string;
  readonly writer_hold?: 0 | 1;
}

/** Raw SQLite row shape for `worker_storage_contributors`. */
export interface WorkerStorageContributorRow {
  readonly attachment_generation: number;
  readonly contributor_ref: string;
  readonly created_at: string;
  readonly goal_id: string | null;
  readonly purpose: WorkerStorageContributor['purpose'];
  readonly reservation_launch_id: string | null;
  readonly responsible_user_id: string;
  readonly storage_ref: string;
  readonly task_id: string | null;
  readonly thread_id: string;
  readonly workspace_id: string;
  readonly work_slot_ref: string;
}

/** Reads one exact private association without performing audience admission. */
export function getWorkerStorageBinding(
  owner: WorkerStorageBindingDb,
  input: { readonly storageRef: string }
): WorkerStorageBinding | null {
  const storageRef = requireWorkerStorageIdentity(input.storageRef, 'storage');
  const row = owner.sqlite
    .prepare(
      'SELECT *, schema_version AS schemaVersion FROM worker_storage_bindings WHERE storage_ref = ?'
    )
    .get(storageRef) as WorkerStorageBindingRow | undefined;
  return row ? bindingFromDbRow(owner, row) : null;
}

/** Reads the sole association currently attached to one exact Sandbox binding. */
export function getWorkerStorageBindingForSandbox(
  owner: WorkerStorageBindingDb,
  input: { readonly sandboxBindingRef: string }
): WorkerStorageBinding | null {
  const sandboxBindingRef = requireWorkerStorageIdentity(
    input.sandboxBindingRef,
    'Sandbox binding'
  );
  const row = owner.sqlite
    .prepare(
      'SELECT *, schema_version AS schemaVersion FROM worker_storage_bindings WHERE current_sandbox_binding_ref = ?'
    )
    .get(sandboxBindingRef) as WorkerStorageBindingRow | undefined;
  return row ? bindingFromDbRow(owner, row) : null;
}

/** Lists only Workspace associations whose complete contributor audience remains current. */
export function listWorkerStorageBindings(
  owner: WorkerStorageBindingDb,
  input: {
    readonly authorizeContributor: AuthorizeWorkerStorageContributor;
    readonly workspaceId: string;
  }
): WorkerStorageBinding[] {
  const workspaceId = requireWorkerStorageIdentity(input.workspaceId, 'Workspace');
  return (
    owner.sqlite
      .prepare(
        `SELECT *, schema_version AS schemaVersion FROM worker_storage_bindings
         WHERE workspace_id = ? AND state <> 'purged'
         ORDER BY created_at, storage_ref`
      )
      .all(workspaceId) as WorkerStorageBindingRow[]
  )
    .map((row) => bindingFromDbRow(owner, row))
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
  requireWorkerStorageIdentity(workspaceId, 'Workspace');
  const rows = owner.sqlite
    .prepare(
      `SELECT *, schema_version AS schemaVersion FROM worker_storage_bindings
       WHERE workspace_id = ?`
    )
    .all(workspaceId) as WorkerStorageBindingRow[];
  const retained: string[] = [];
  for (const row of rows) {
    const binding = bindingFromDbRow(owner, row);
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
  return authorizeReplacementSnapshot(requireWorkerStorageBinding(owner, input.storageRef), input);
}

/** Use only a verified selection snapshot. Contributor authorization stays in the calling process. */
export function authorizeReplacementSnapshot(
  binding: WorkerStorageBinding,
  input: Parameters<typeof authorizeAttachedWorkerStorageReplacement>[1]
): WorkerStorageBinding {
  if (binding.storageRef !== input.storageRef) throw workerStorageRevisionConflict();
  assertWorkerStorageAdmission(binding, { ...input, layout: binding.layout });
  if (binding.revision !== input.expectedRevision) throw workerStorageRevisionConflict();
  if (
    binding.state !== 'attached' ||
    binding.currentSandboxBindingRef !==
      requireWorkerStorageIdentity(input.sandboxBindingRef, 'Sandbox binding')
  ) {
    throw new WorkerStorageBindingError(
      'occupied',
      'Worker storage is not attached to the Sandbox being replaced.'
    );
  }
  resolveWorkerStorageWorkSlotRef(binding, input);
  return binding;
}

/** Applies exact active initialization proof while preserving all inactive retained targets. */
export function verifiedInitializedWorkerStorageTargets(
  binding: WorkerStorageBinding,
  inputTargets: readonly WorkerStorageTarget[]
): WorkerStorageTarget[] {
  const targets = normalizeStoredWorkerStorageTargets(inputTargets);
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
  return sha256(
    JSON.stringify({ workspaceId: requireWorkerStorageIdentity(workspaceId, 'Workspace') })
  );
}

/** Derives the default stable mutable-worktree slot for one Workspace Thread. */
export function workerStorageDefaultWorkSlotRef(workspaceId: string, threadId: string): string {
  return workerStorageOpaqueRef(
    'wsl',
    `${requireWorkerStorageIdentity(workspaceId, 'Workspace')}\0${requireWorkerStorageIdentity(threadId, 'Thread')}`
  );
}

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
export function assertSelectable(
  binding: WorkerStorageBinding,
  input: WorkerStorageSelectionInput
): void {
  if (binding.storageRef !== input.storageRef) throw workerStorageRevisionConflict();
  assertWorkerStorageAdmission(binding, input);
  if (binding.revision !== input.expectedRevision) throw workerStorageRevisionConflict();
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
export function assertWorkerStorageAdmission(
  binding: WorkerStorageBinding,
  input: WorkerStorageSelectionInput
): void {
  requireWorkerStorageIdentity(input.responsibleUserId, 'responsible user');
  requireWorkerStorageIdentity(input.threadId, 'Thread');
  if (binding.workspaceId !== requireWorkerStorageIdentity(input.workspaceId, 'Workspace')) {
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

/** Selects an existing authorized slot or derives one stable private slot for a new Thread. */
export function resolveWorkerStorageWorkSlotRef(
  binding: Pick<WorkerStorageBinding, 'workspaceId' | 'contributors'>,
  input: Pick<WorkerStorageSelectionInput, 'threadId' | 'responsibleUserId'> & {
    readonly reuseWorkSlotRef?: string | undefined;
  }
): string {
  if (input.reuseWorkSlotRef) {
    const selected = requireWorkerStorageIdentity(input.reuseWorkSlotRef, 'work slot');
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

/** Pure projection from one `worker_storage_bindings` row and its ordered contributor rows. */
export function projectWorkerStorageBindingRow(
  row: WorkerStorageBindingRow,
  contributorRows: readonly WorkerStorageContributorRow[]
): WorkerStorageBinding {
  const targets = readRetainedV1(row, () =>
    normalizeStoredWorkerStorageTargets(JSON.parse(row.targets_json) as unknown)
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
  // A later contributor can reuse the same slot. Only the reservation row names the creator.
  const reservation =
    row.current_work_slot_ref === null
      ? undefined
      : contributorRows.find(
          (item) =>
            item.attachment_generation === row.attachment_generation &&
            item.reservation_launch_id !== null
        );
  if (
    row.current_work_slot_ref !== null &&
    (!reservation?.reservation_launch_id || reservation.work_slot_ref !== row.current_work_slot_ref)
  ) {
    throw new WorkerStorageBindingError('storage_fenced', 'Worker storage reservation is invalid.');
  }
  const contributors = contributorRows.map(contributorFromRow);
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

function bindingFromDbRow(
  owner: WorkerStorageBindingDb,
  row: WorkerStorageBindingRow
): WorkerStorageBinding {
  const rows = owner.sqlite
    .prepare(
      `SELECT * FROM worker_storage_contributors
       WHERE storage_ref = ? ORDER BY attachment_generation`
    )
    .all(row.storage_ref) as WorkerStorageContributorRow[];
  return projectWorkerStorageBindingRow(row, rows);
}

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
export function normalizeWorkerStorageLayout(layout: WorkerStorageLayout): WorkerStorageLayout {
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
    family:
      layout.family === null ? null : requireWorkerStorageIdentity(layout.family, 'storage family'),
    version:
      layout.version === null
        ? null
        : requireWorkerStorageIdentity(layout.version, 'storage version'),
    uid: layout.uid,
    gid: layout.gid,
    workingDirectory: requireAbsolutePath(layout.workingDirectory, 'working directory'),
    platform: {
      architecture: requireWorkerStorageIdentity(
        layout.platform.architecture,
        'platform architecture'
      ),
      os: requireWorkerStorageIdentity(layout.platform.os, 'platform operating system'),
    },
    targets,
  };
}

/** Reads retained target facts without forwarding annotations or accepting unsupported required semantics. */
export function normalizeStoredWorkerStorageTargets(value: unknown): WorkerStorageTarget[] {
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
      volumeRef: requireWorkerStorageIdentity(record.volumeRef, 'volume'),
    };
  });
  targets.sort((left, right) => compareCodeUnits(left.target, right.target));
  return targets;
}

/** Returns whether an image can reuse the same physical target identities. */
export function workerStorageLayoutsCompatible(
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
        volumeRef: workerStorageOpaqueRef('wsv', `${storageRef}\0${target}`),
      });
    }
  }
  return merged.sort((left, right) => compareCodeUnits(left.target, right.target));
}

/** Checks the complete exact attachment identity and expected CAS revision. */
export function assertExactWorkerStorageAttachment(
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
    throw workerStorageRevisionConflict();
  }
}

function withoutInitialization(target: WorkerStorageTarget): { target: string; volumeRef: string } {
  return { target: target.target, volumeRef: target.volumeRef };
}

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
export function requireWorkerStorageIdentity(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 512) {
    throw new WorkerStorageBindingError('authorization_denied', `Worker ${label} is invalid.`);
  }
  return value;
}

/** Creates one opaque stable private reference. */
export function workerStorageOpaqueRef(prefix: 'wsv' | 'wsl' | 'wsc', value: string): string {
  return `${prefix}_${createHash('sha256').update(value).digest('hex').slice(0, 32)}`;
}

function sha256(value: string): string {
  return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`;
}

/** Returns the stable stale-state refusal. */
export function workerStorageRevisionConflict(): WorkerStorageBindingError {
  return new WorkerStorageBindingError('revision_conflict', 'Worker storage revision changed.');
}

/** Derives the exact proposed contributor for the post-open authority check and native CAS. */
export function prepareWorkerStorageContributor(
  binding: Pick<WorkerStorageBinding, 'storageRef' | 'workspaceId' | 'contributors'>,
  input: Omit<
    WorkerStorageSelectionInput,
    'storageRef' | 'expectedRevision' | 'authorizeContributor'
  > & {
    readonly reuseWorkSlotRef?: string | undefined;
  },
  now: string,
  generation: number
): WorkerStorageContributor {
  return {
    attachmentGeneration: generation,
    contributorRef: workerStorageOpaqueRef(
      'wsc',
      `${binding.storageRef}\0${generation}\0${input.responsibleUserId}\0${input.threadId}\0${input.goalId ?? ''}\0${input.taskId ?? ''}\0${input.purpose}`
    ),
    createdAt: now,
    goalId: input.goalId ?? null,
    purpose: input.purpose,
    responsibleUserId: requireWorkerStorageIdentity(input.responsibleUserId, 'responsible user'),
    storageRef: binding.storageRef,
    taskId: input.taskId ?? null,
    threadId: requireWorkerStorageIdentity(input.threadId, 'Thread'),
    workspaceId: binding.workspaceId,
    workSlotRef: resolveWorkerStorageWorkSlotRef(binding, input),
  };
}
