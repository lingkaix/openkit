import {
  type ActorRef,
  responsibleUserIdForActor,
  type Turn,
  workspaceIdForOwner,
} from '@openkit/protocol';
import type { NativeProductReads, NativeWorkspaceMetadata } from '../lib/native-product-reads.js';
import type { FsStore } from '../lib/store.js';
import {
  assistantPendingHandoffIds,
  assistantPendingHandoffResultItemId,
  assistantPendingOutcomeSource,
  assistantPendingOutcomeSourceHash,
  listThreadPendingRequests,
  readThreadPendingRequestPages,
  requireUsablePendingRequest,
  requireUsablePendingRequestSteps,
} from '../runtime/pending-requests.js';
import { commandInputHash } from '../storage/control-store-input.js';
import { openWorkspaceReadDb, type WorkspaceDb } from '../storage/db.js';

/** Verifies receipt-free Task provenance from existing canonical owners; this grants no current execution authority. */
export function readAssistantTaskHandoffSource(
  store: FsStore,
  workspaceDb: WorkspaceDb,
  receiving: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly requestId: string | null;
    readonly requestInputHash?: string;
    readonly modelId?: string | null;
    readonly triggerActor?: ActorRef;
    readonly turnInput?: string;
  }
) {
  const steps = assistantHandoffSourceSteps(
    store,
    workspaceDb,
    receiving,
    true,
    function* (sourceDb, requestId, sourceWorkspaceId, parentThreadId) {
      requireUsablePendingRequest(
        sourceDb.sqlite,
        requestId,
        sourceWorkspaceId,
        parentThreadId,
        () =>
          store
            .listThreads(sourceWorkspaceId)
            .flatMap((thread) => store.listThreadTurns(sourceWorkspaceId, thread.id))
      );
    }
  );
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** Shares the exact original live Assistant proof, yielding only after released owner contributions. */
export function* readAssistantTaskHandoffSourceSteps(
  store: NativeProductReads,
  workspaceDb: WorkspaceDb,
  receiving: Parameters<typeof readAssistantTaskHandoffSource>[2]
): Generator<
  void,
  { readonly sourceInputHash: string; readonly sourceTurnId: string } | null,
  void
> {
  return yield* assistantHandoffSourceSteps(
    store,
    workspaceDb,
    receiving,
    false,
    function* (sourceDb, requestId, sourceWorkspaceId, parentThreadId) {
      yield* requireUsablePendingRequestSteps(
        sourceDb.sqlite,
        requestId,
        sourceWorkspaceId,
        parentThreadId,
        function* () {
          const turns: Turn[] = [];
          for (const thread of yield* store.listThreadsSteps(sourceWorkspaceId))
            turns.push(...(yield* store.listThreadTurnsSteps(sourceWorkspaceId, thread.id)));
          return turns;
        }
      );
    }
  );
}

/** Keeps original synchronous Pending and receipt cuts local to their owning reads. */
function* assistantHandoffSourceSteps(
  store: NativeProductReads,
  workspaceDb: WorkspaceDb,
  receiving: Parameters<typeof readAssistantTaskHandoffSource>[2],
  synchronousLeafReads: boolean,
  requireUsableRequest: (
    sourceDb: WorkspaceDb,
    requestId: string,
    sourceWorkspaceId: string,
    parentThreadId: string
  ) => Generator<void, void, void>
): Generator<
  void,
  { readonly sourceInputHash: string; readonly sourceTurnId: string } | null,
  void
> {
  let sourceDb: WorkspaceDb | undefined;
  try {
    if (!receiving.requestId) return null;
    const thread = store.getThread(receiving.workspaceId, receiving.threadId);
    const worker = yield* store.getTurnByIdSteps(receiving.turnId);
    const userId = responsibleUserIdForActor(worker.triggerActor);
    if (
      !userId ||
      workspaceIdForOwner(worker.owner) !== receiving.workspaceId ||
      worker.threadId !== receiving.threadId ||
      thread.threadSource !== 'worker' ||
      !thread.parentThreadId ||
      thread.visibility !== 'workspace' ||
      (receiving.triggerActor &&
        commandInputHash(receiving.triggerActor) !== commandInputHash(worker.triggerActor))
    )
      return null;
    let sourceWorkspace: NativeWorkspaceMetadata | undefined;
    for (const workspace of yield* store.listWorkspacesSteps()) {
      const threads = yield* store.listThreadsSteps(workspace.id);
      if (threads.some((candidate) => candidate.id === thread.parentThreadId)) {
        sourceWorkspace = workspace;
        break;
      }
    }
    if (!sourceWorkspace) return null;
    sourceDb =
      sourceWorkspace.id === receiving.workspaceId
        ? workspaceDb
        : openWorkspaceReadDb(workspaceDb.dataRoot, sourceWorkspace.id);
    const records: ReturnType<typeof listThreadPendingRequests> = [];
    const pages = synchronousLeafReads
      ? [listThreadPendingRequests(sourceDb.sqlite, sourceWorkspace.id, thread.parentThreadId)]
      : readThreadPendingRequestPages(sourceDb.sqlite, sourceWorkspace.id, thread.parentThreadId);
    for (const page of pages) {
      records.push(...page);
      yield;
    }
    for (const record of records) {
      const proposed = record.assistantHandoff;
      if (
        record.requesterKind !== 'assistant' ||
        record.delivery !== 'delivered' ||
        record.deliveryCause !== 'outcome' ||
        proposed?.kind !== 'task' ||
        proposed.targetWorkspaceId !== receiving.workspaceId ||
        record.resolution !== 'answered' ||
        record.answerMap?.handoff?.[0] !== 'Confirm exact handoff' ||
        !record.deliveryTurnId ||
        record.responsibleUserId !== userId
      )
        continue;
      const source = yield* store.getTurnSteps(
        sourceWorkspace.id,
        thread.parentThreadId,
        record.deliveryTurnId
      );
      const result = source.items.find(
        (item) => item.id === assistantPendingHandoffResultItemId(source.id, 'task')
      );
      if (
        source.status !== 'completed' ||
        source.agentId !== 'quick-chat' ||
        responsibleUserIdForActor(source.triggerActor) !== userId ||
        result?.type !== 'status' ||
        result.status !== 'completed' ||
        result.causationId !== receiving.turnId ||
        (proposed.agentId && proposed.agentId !== worker.agentId) ||
        (proposed.modelId &&
          receiving.modelId !== undefined &&
          proposed.modelId !== receiving.modelId)
      )
        continue;
      const associated = records.filter(
        (candidate) =>
          candidate.deliveryTurnId === source.id && candidate.requesterKind === 'assistant'
      );
      for (const candidate of associated) {
        yield* requireUsableRequest(
          sourceDb,
          candidate.requestId,
          sourceWorkspace.id,
          thread.parentThreadId
        );
      }
      const sourceInputHash = assistantPendingOutcomeSourceHash(source, associated, userId);
      const ids = assistantPendingHandoffIds(
        assistantPendingOutcomeSource(source, associated, userId)
      );
      if (
        receiving.requestId !== ids.requestId ||
        receiving.threadId !== ids.threadId ||
        receiving.turnId !== ids.turnId ||
        (receiving.requestInputHash && receiving.requestInputHash !== sourceInputHash)
      )
        continue;
      if (
        receiving.turnInput &&
        (JSON.parse(receiving.turnInput) as { objective?: unknown }).objective !== proposed.input
      )
        continue;
      return { sourceInputHash, sourceTurnId: source.id };
    }
    return null;
  } catch {
    return null;
  } finally {
    if (sourceDb && sourceDb !== workspaceDb) sourceDb.sqlite.close();
  }
}
