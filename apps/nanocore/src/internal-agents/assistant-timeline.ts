import type { Thread } from '@openkit/protocol';
import type { FsStore } from '../lib/store.js';
import type { ControlAdmission } from '../storage/control-store-admission-codecs.js';
import { threadSegmentHead } from '../storage/thread-segmentation.js';

function completeThreadList(steps: Generator<void, Thread[], void>): Thread[] {
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/**
 * Resolves the user's single ordinary Assistant Timeline from canonical Threads.
 *
 * Existing conversations retain their identities and history. The earliest private conversation is the continuing Timeline; administration uses a separate entry. No pointer or second conversation store is required.
 *
 * @param store Canonical Thread owner after current Workspace admission.
 * @param workspaceId Exact authorized Workspace.
 * @param userId Authenticated Timeline owner.
 * @returns The existing Timeline, including its archived state, or undefined.
 */
export function findAssistantTimeline(
  store: {
    listThreads?(workspaceId: string): Thread[];
    getThreadSegmentHead?(workspaceId: string, threadId: string): Thread;
    listThreadsSteps(workspaceId: string): Generator<void, Thread[], void>;
  },
  workspaceId: string,
  userId: string
) {
  const threads = store.listThreads
    ? store.listThreads(workspaceId)
    : completeThreadList(store.listThreadsSteps(workspaceId));
  const initial = threads
    .filter(
      (thread) =>
        thread.entryPath === 'conversation' &&
        thread.visibility === 'private' &&
        thread.privateOwnerUserId === userId
    )
    .sort((left, right) => {
      const chronological = Date.parse(left.createdAt) - Date.parse(right.createdAt);
      return chronological || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
    })[0];
  if (!initial) return undefined;
  return store.getThreadSegmentHead
    ? store.getThreadSegmentHead(workspaceId, initial.id)
    : threadSegmentHead(threads, initial);
}

/**
 * Opens the Timeline without renaming, reopening, or replacing existing history.
 *
 * Native command admission selects existing history and commits its original receipt in the same SQL transaction. The enclosing command owner retains request replay and conflicts.
 *
 * @param store Canonical Thread owner after current Workspace admission.
 * @param workspaceId Exact authorized Workspace.
 * @param userId Authenticated Timeline owner.
 * @param initialName Name used only when creating the first Timeline.
 * @param admission Original command receipt and admitted Audit when opening the Timeline is a native command.
 * @returns Existing or newly committed private Assistant Thread after acknowledgement.
 */
export async function openAssistantTimeline(
  store: FsStore,
  workspaceId: string,
  userId: string,
  initialName: string,
  admission?: Pick<ControlAdmission, 'receipt' | 'audit'>
) {
  const existing = findAssistantTimeline(store, workspaceId, userId);
  if (existing && (!admission || !store.getDataRoot())) return existing;
  return store.createThread(
    workspaceId,
    initialName,
    admission?.receipt.response.id,
    'conversation',
    { visibility: 'private', privateOwnerUserId: userId },
    admission
  );
}
