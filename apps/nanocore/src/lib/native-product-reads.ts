import { lstatSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { WorkspaceConfigSchema } from '@openkit/config-schema';
import {
  type PolicyDocumentV1,
  type Thread,
  ThreadSchema,
  type Turn,
  TurnSchema,
  type WorkOwner,
  type WorkspaceRecordSchema,
} from '@openkit/protocol';
import type { KnowledgeSource } from '@openkit/protocol/retained';
import { assertCanonicalDirectory, assertCanonicalRegularFile } from '@openkit/storage';
import { parse as parseJsonc } from 'jsonc-parser';
import type { z } from 'zod';
import {
  assertScopeAdmitted,
  isScopeAdmitted,
  refuseScope,
  type ScopeAdmissionFailure,
  scopeAdmissionFailures,
} from '../bootstrap/readiness.js';
import {
  getWorkspaceProductReadHandle,
  openControlStoreProductReadHandle,
  readProductSelector,
} from '../storage/control-store-product-records.js';
import { openCoreReadDb } from '../storage/db.js';
import { workspaceDbPath, workspaceProductStatus } from '../storage/fs-layout.js';
import { closeWorkspaceProductReadHandles } from '../storage/main-read-handles.js';
import {
  listDirectoryNames,
  type NativeProductScope,
  nativeProductScope,
  readCanonicalTextFile,
  readNativeProduct,
  readNativeProductPages,
  readNativeThreadTurnPages,
  readNativeTurnHistorySteps,
  refuseWorkspaceIdentityConflicts,
  TurnReaderSchema,
  WorkspaceSystemRecordSchema,
} from '../storage/workspace-file-records.js';
import { getWorkspaceRegistryLifecycleFact } from '../workspace-sharing.js';
import { StoreRecordNotFoundError } from './store-errors.js';

type WorkspaceRecord = z.infer<typeof WorkspaceRecordSchema>;

/** Workspace metadata projected by native reads without eager or lazy aggregate counts. */
export type NativeWorkspaceMetadata = Omit<WorkspaceRecord, 'counts'>;

/** Narrow borrowed-read capability shared by Knowledge, Supply, and History native consumers. */
export interface NativeProductReads {
  getDataRoot(): string | null;
  getWorkspace(workspaceId: string): NativeWorkspaceMetadata;
  getWorkspaceResourceAccess(workspaceId: string): PolicyDocumentV1;
  getThread(workspaceId: string, threadId: string): Thread;
  listKnowledgeSources(workspaceId: string): KnowledgeSource[];
  getKnowledgeSource(workspaceId: string, sourceId: string): KnowledgeSource;
  getTurnByIdSteps(turnId: string): Generator<void, Turn, void>;
  getTurnSteps(workspaceId: string, threadId: string, turnId: string): Generator<void, Turn, void>;
  listThreadTurnsSteps(workspaceId: string, threadId: string): Generator<void, Turn[], void>;
  listWorkspacesSteps(): Generator<void, NativeWorkspaceMetadata[], void>;
  listThreadsSteps(workspaceId: string): Generator<void, Thread[], void>;
}

/** Borrowed native-scope inputs for one read capability; the caller retains Core and Workspace ownership. */
export interface CreateNativeProductReadsOptions {
  readonly dataRoot: string;
  readonly nativeProductScope: NativeProductScope;
  readonly scopeRefusals?: readonly ScopeAdmissionFailure[] | undefined;
  /** Current effective Workspace policy selector; borrowed callers never fall back to unconfigured files. */
  readonly readWorkspaceResourceAccess: (workspaceId: string) => PolicyDocumentV1;
  /** Caller-bound Knowledge Source reader for the admitted Workspace scope without a Workspace -> Knowledge import. */
  readonly readWorkspaceKnowledgeSources: (input: {
    readonly dataRoot: string;
    readonly workspaceId: string;
    readonly workspaceRoot: string;
    readonly scope: NativeProductScope;
    readonly sqlite: NonNullable<NativeProductScope['sqlite']>;
  }) => KnowledgeSource[];
  readonly createRecoveryRequiredError?: (() => Error) | undefined;
}

/** Shared context for durable native product reads executed by both FsStore and NativeProductReads. */
export interface NativeProductReadContext {
  readonly dataRoot: string;
  readonly borrowedProductScope?: NativeProductScope | undefined;
  readonly suppliedScopeRefusals?: readonly ScopeAdmissionFailure[] | undefined;
  readonly assertWorkspaceAdmitted: (workspaceId: string) => void;
  readonly resolveWorkspaceScope: (workspaceId: string) => NativeProductScope;
  readonly hasKnownWorkspace?: ((workspaceId: string) => boolean) | undefined;
}

function defaultRecoveryRequiredError(): Error {
  return Object.assign(new Error('Native product scope requires recovery.'), {
    code: 'recovery_required',
  });
}

/** Validates path, owner, contentMount, and live borrowed SQLite handle without replacing or closing it. */
export function validateBorrowedNativeProductScope(
  dataRoot: string | null,
  scope: NativeProductScope,
  createRecoveryRequiredError: () => Error = defaultRecoveryRequiredError
): NativeProductScope {
  if (
    !dataRoot ||
    scope.owner.kind !== 'workspace' ||
    !scope.sqlite ||
    resolve(scope.path) !== resolve(workspaceDbPath(dataRoot, scope.owner.workspaceId)) ||
    !isDeepStrictEqual(scope.contentMount, nativeProductScope(dataRoot, scope.owner).contentMount)
  ) {
    throw createRecoveryRequiredError();
  }
  // The physical owner admitted the scope and retains its connection and transaction.
  const reader = openControlStoreProductReadHandle(scope.path, scope.owner, scope.sqlite);
  reader.close();
  return scope;
}

/** Reads durable Workspace metadata and config name without aggregate counts or Notebook reads. */
export function readNativeWorkspaceMetadata(
  context: NativeProductReadContext,
  workspaceId: string
): NativeWorkspaceMetadata {
  context.assertWorkspaceAdmitted(workspaceId);
  const root = join(context.dataRoot, 'workspaces', workspaceId);
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) {
    // An unpublished target has no Workspace authority; known identity still requires recovery.
    const core = openCoreReadDb(context.dataRoot);
    try {
      if (
        context.hasKnownWorkspace?.(workspaceId) ||
        getWorkspaceRegistryLifecycleFact(core, workspaceId)
      ) {
        refuseScope(context.dataRoot, { scope: 'workspace', id: workspaceId, check: 'database' });
        context.assertWorkspaceAdmitted(workspaceId);
      }
    } finally {
      core.sqlite.close();
    }
    throw new StoreRecordNotFoundError(`Workspace not found: ${workspaceId}`);
  }
  const scope = context.resolveWorkspaceScope(workspaceId);
  const native = readNativeProduct(
    scope,
    'workspace',
    workspaceId,
    scope.sqlite
      ? undefined
      : getWorkspaceProductReadHandle(scope.path, { kind: 'workspace', workspaceId })
  );
  if (!native) throw new StoreRecordNotFoundError(`Workspace not found: ${workspaceId}`);
  const system = WorkspaceSystemRecordSchema.parse(native.record);
  const config = WorkspaceConfigSchema.parse(
    parseJsonc(readCanonicalTextFile(join(root, 'config', 'workspace.jsonc')))
  );
  return {
    ...system,
    status: workspaceProductStatus(root, workspaceId),
    name: config.workspace.name,
  };
}

/** Enumerates admitted Workspaces cooperatively, yielding after each admission check and record read. */
export function* listNativeWorkspacesSteps<TWorkspace>(
  context: Pick<NativeProductReadContext, 'dataRoot' | 'suppliedScopeRefusals'>,
  readWorkspace: (workspaceId: string) => TWorkspace
): Generator<void, TWorkspace[], void> {
  const ids = listDirectoryNames(join(context.dataRoot, 'workspaces')).filter(
    (id) => id !== '.staging'
  );
  const admittedIds: string[] = [];
  for (const id of ids) {
    if (isScopeAdmitted(context.dataRoot, 'workspace', id, context.suppliedScopeRefusals)) {
      admittedIds.push(id);
    }
    yield;
  }
  const records: TWorkspace[] = [];
  for (const id of admittedIds) {
    records.push(readWorkspace(id));
    yield;
  }
  return records;
}

/** Reads committed native Thread metadata pages cooperatively with no SQL held across yields. */
export function* listNativeThreadsSteps(
  context: NativeProductReadContext,
  workspaceId: string
): Generator<void, Thread[], void> {
  context.assertWorkspaceAdmitted(workspaceId);
  const result: Thread[] = [];
  for (const page of readNativeProductPages(context.resolveWorkspaceScope(workspaceId), 'thread')) {
    result.push(...page.map((row) => ThreadSchema.parse(row.record)));
    yield;
  }
  return result;
}

/** Reads one committed native Thread with its unchanged admission, owner, and missing-parent checks. */
export function readNativeThreadRecord(
  context: NativeProductReadContext,
  workspaceId: string,
  threadId: string,
  readWorkspace: (id: string) => unknown
): Thread {
  context.assertWorkspaceAdmitted(workspaceId);
  let thread: Thread | undefined;
  try {
    const scope = context.resolveWorkspaceScope(workspaceId);
    thread = readNativeProduct(
      scope,
      'thread',
      threadId,
      scope.sqlite
        ? undefined
        : getWorkspaceProductReadHandle(scope.path, { kind: 'workspace', workspaceId })
    )?.record as Thread | undefined;
  } catch (error) {
    if (
      !lstatSync(join(context.dataRoot, 'workspaces', workspaceId), {
        throwIfNoEntry: false,
      })?.isDirectory()
    ) {
      // Only an unpublished parent is absence; missing registered authority still refuses recovery.
      try {
        readWorkspace(workspaceId);
      } catch (workspaceError) {
        if (!(workspaceError instanceof StoreRecordNotFoundError)) throw workspaceError;
        throw new StoreRecordNotFoundError(`Thread not found: ${threadId}`, {
          cause: workspaceError,
        });
      }
    }
    throw error;
  }
  if (!thread || thread.owner.kind !== 'workspace' || thread.owner.workspaceId !== workspaceId) {
    throw new StoreRecordNotFoundError(`Thread not found: ${threadId}`);
  }
  return thread;
}

/** Reads one committed Turn and its complete immutable Item history cooperatively. */
export function* getNativeTurnSteps(
  context: NativeProductReadContext,
  workspaceId: string,
  threadId: string,
  turnId: string
): Generator<void, Turn, void> {
  context.assertWorkspaceAdmitted(workspaceId);
  const owner = { kind: 'workspace', workspaceId } as const;
  const scope = context.resolveWorkspaceScope(workspaceId);
  // Borrow only the existing connection; every native snapshot and immutable proof still ends normally.
  const readScope = !scope.sqlite
    ? { ...scope, sqlite: getWorkspaceProductReadHandle(scope.path, owner).sqlite }
    : scope;
  const turn = (yield* readNativeTurnHistorySteps(readScope, turnId))?.turn;
  if (
    !turn ||
    turn.owner.kind !== 'workspace' ||
    turn.owner.workspaceId !== workspaceId ||
    turn.threadId !== threadId
  ) {
    throw new StoreRecordNotFoundError(`Turn not found: ${turnId}`);
  }
  return TurnSchema.parse(TurnReaderSchema.parse(turn));
}

/** Discovers the sole admitted native owner of an opaque product identity across healthy Workspaces. */
export function* findNativeProductOwnerSteps(
  context: Pick<
    NativeProductReadContext,
    'dataRoot' | 'borrowedProductScope' | 'suppliedScopeRefusals'
  >,
  kind: 'thread' | 'turn' | 'item',
  id: string,
  excludedWorkspaceId?: string,
  creatingWorkspaceId?: string,
  server?: ReturnType<typeof readProductSelector>
): Generator<
  void,
  { owner: WorkOwner; threadId: string | null; turnId?: string } | undefined,
  void
> {
  const owners = listDirectoryNames(join(context.dataRoot, 'workspaces'))
    // Match startup readers: refused scopes cannot participate in another owner's discovery.
    .filter(
      (workspaceId) =>
        workspaceId !== '.staging' &&
        workspaceId !== excludedWorkspaceId &&
        // The creating Workspace answers for itself through its own scoped read.
        workspaceId !== creatingWorkspaceId &&
        isScopeAdmitted(context.dataRoot, 'workspace', workspaceId, context.suppliedScopeRefusals)
    )
    .map((workspaceId) => ({ kind: 'workspace' as const, workspaceId }));
  let result: { owner: WorkOwner; threadId: string | null; turnId?: string } | undefined =
    server && { owner: { kind: 'server' }, ...server };
  for (const owner of owners) {
    const root = join(context.dataRoot, 'workspaces', owner.workspaceId);
    const path = workspaceDbPath(context.dataRoot, owner.workspaceId);
    let reader: ReturnType<typeof getWorkspaceProductReadHandle>;
    try {
      assertCanonicalDirectory(root);
      assertCanonicalDirectory(dirname(path));
      assertCanonicalRegularFile(path);
      reader = getWorkspaceProductReadHandle(
        path,
        owner,
        context.borrowedProductScope && isDeepStrictEqual(owner, context.borrowedProductScope.owner)
          ? context.borrowedProductScope.sqlite
          : undefined
      );
      if (!reader.get('workspace', owner.workspaceId)) {
        throw new Error('The native Workspace identity is unavailable.');
      }
    } catch {
      closeWorkspaceProductReadHandles(path);
      refuseScope(context.dataRoot, {
        scope: 'workspace',
        id: owner.workspaceId,
        check: 'database',
      });
      yield;
      continue;
    }
    try {
      let selector: ReturnType<typeof readProductSelector>;
      try {
        selector = readProductSelector(reader.sqlite, kind, id);
      } catch (error) {
        if (!creatingWorkspaceId) throw error;
        closeWorkspaceProductReadHandles(path);
        refuseScope(context.dataRoot, {
          scope: 'workspace',
          id: owner.workspaceId,
          check: 'database',
        });
      }
      if (selector) {
        if (result) {
          if (excludedWorkspaceId) {
            const identity = `${kind}:${id}`;
            const claims: Array<readonly [string, readonly string[]]> = [
              [excludedWorkspaceId, [identity]],
            ];
            for (const peer of [result.owner, owner]) {
              if (peer.kind === 'workspace') claims.push([peer.workspaceId, [identity]]);
            }
            refuseWorkspaceIdentityConflicts(context.dataRoot, claims);
          }
          throw new Error('Conflicting native product owner; recovery_required.');
        }
        result = { owner, ...selector };
      }
    } catch (error) {
      closeWorkspaceProductReadHandles(path);
      throw error;
    } finally {
      if (reader.sqlite === context.borrowedProductScope?.sqlite) reader.close();
    }
    yield;
  }
  return result;
}

/** Resolves an opaque Turn ID across admitted Workspaces and refuses absence if any peer is quarantined. */
export function* getNativeTurnByIdSteps(
  context: NativeProductReadContext,
  turnId: string
): Generator<void, Turn, void> {
  const selected = yield* findNativeProductOwnerSteps(context, 'turn', turnId);
  const lineage =
    selected?.owner.kind === 'workspace' && selected.threadId
      ? { workspaceId: selected.owner.workspaceId, threadId: selected.threadId }
      : null;
  if (!lineage) {
    // An opaque miss cannot prove absence while part of its search domain is quarantined.
    // Never open that authority to distinguish absence; known healthy owners still resolve above.
    for (const failure of context.suppliedScopeRefusals ??
      scopeAdmissionFailures(context.dataRoot)) {
      if (failure.scope === 'workspace') {
        assertScopeAdmitted(
          context.dataRoot,
          'workspace',
          failure.id,
          context.suppliedScopeRefusals
        );
      }
    }
    throw new StoreRecordNotFoundError(`Turn not found: ${turnId}`);
  }
  return yield* getNativeTurnSteps(context, lineage.workspaceId, lineage.threadId, turnId);
}

/** Lists all Turns in one Thread cooperatively, checking Thread ownership before reading pages. */
export function* listNativeThreadTurnsSteps(
  context: NativeProductReadContext,
  workspaceId: string,
  threadId: string,
  readThread: (targetWorkspaceId: string, targetThreadId: string) => Thread
): Generator<void, Turn[], void> {
  readThread(workspaceId, threadId);
  const selected: string[] = [];
  for (const page of readNativeThreadTurnPages(
    context.resolveWorkspaceScope(workspaceId),
    threadId
  )) {
    for (const row of page) selected.push(row.record.id as string);
    yield;
  }
  const turns: Turn[] = [];
  for (const id of selected) {
    turns.push(yield* getNativeTurnSteps(context, workspaceId, threadId, id));
  }
  return turns;
}

/**
 * Builds a borrowed read-only product capability over an already admitted native Workspace scope.
 *
 * The caller retains ownership of Core and Workspace databases; this capability never replaces,
 * migrates, commits, writes, or closes the borrowed handle.
 */
export function createNativeProductReads(
  options: CreateNativeProductReadsOptions
): NativeProductReads {
  const borrowedProductScope = validateBorrowedNativeProductScope(
    options.dataRoot,
    options.nativeProductScope,
    options.createRecoveryRequiredError
  );
  const { dataRoot, scopeRefusals } = options;

  const assertWorkspaceAdmitted = (workspaceId: string): void => {
    assertScopeAdmitted(dataRoot, 'workspace', workspaceId, scopeRefusals);
  };

  const resolveWorkspaceScope = (workspaceId: string): NativeProductScope => {
    assertWorkspaceAdmitted(workspaceId);
    const owner = { kind: 'workspace', workspaceId } as const;
    if (isDeepStrictEqual(borrowedProductScope.owner, owner)) return borrowedProductScope;
    return nativeProductScope(dataRoot, owner);
  };

  const context: NativeProductReadContext = {
    dataRoot,
    borrowedProductScope,
    suppliedScopeRefusals: scopeRefusals,
    assertWorkspaceAdmitted,
    resolveWorkspaceScope,
  };

  const getWorkspace = (workspaceId: string): NativeWorkspaceMetadata =>
    readNativeWorkspaceMetadata(context, workspaceId);

  const getThread = (workspaceId: string, threadId: string): Thread =>
    ThreadSchema.parse(readNativeThreadRecord(context, workspaceId, threadId, getWorkspace));

  const listKnowledgeSources = (workspaceId: string): KnowledgeSource[] => {
    getWorkspace(workspaceId);
    const scope = resolveWorkspaceScope(workspaceId);
    const sqlite =
      scope.sqlite ??
      getWorkspaceProductReadHandle(scope.path, { kind: 'workspace', workspaceId }).sqlite;
    return options.readWorkspaceKnowledgeSources({
      dataRoot,
      workspaceId,
      workspaceRoot: join(dataRoot, 'workspaces', workspaceId),
      scope,
      sqlite,
    });
  };

  const getKnowledgeSource = (workspaceId: string, sourceId: string): KnowledgeSource => {
    const source = listKnowledgeSources(workspaceId).find((candidate) => candidate.id === sourceId);
    if (!source) throw new StoreRecordNotFoundError(`Knowledge source not found: ${sourceId}`);
    return source;
  };

  return {
    getDataRoot: () => dataRoot,
    getWorkspace,
    getWorkspaceResourceAccess: (workspaceId) => options.readWorkspaceResourceAccess(workspaceId),
    getThread,
    listKnowledgeSources,
    getKnowledgeSource,
    getTurnByIdSteps: (turnId) => getNativeTurnByIdSteps(context, turnId),
    getTurnSteps: (workspaceId, threadId, turnId) =>
      getNativeTurnSteps(context, workspaceId, threadId, turnId),
    listThreadTurnsSteps: (workspaceId, threadId) =>
      listNativeThreadTurnsSteps(context, workspaceId, threadId, getThread),
    listWorkspacesSteps: () => listNativeWorkspacesSteps(context, getWorkspace),
    listThreadsSteps: (workspaceId) => listNativeThreadsSteps(context, workspaceId),
  };
}
