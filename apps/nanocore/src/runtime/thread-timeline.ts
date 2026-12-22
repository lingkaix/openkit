import {
  THREAD_TIMELINE_LIMITS,
  THREAD_TIMELINE_PLACEMENT,
  type ThreadTimelineInput,
  type ThreadTimelineResponse,
} from '@openkit/app-api-schemas';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { type TimelineFacts, threadTimelineOperations } from './thread-timeline-read.js';
import type { WorkspaceHistoryScope } from './work-history.js';

const SHAPE = { placement: THREAD_TIMELINE_PLACEMENT, limits: THREAD_TIMELINE_LIMITS };

/**
 * Reads one page of a Thread as a person follows it: its runs, or the Items of one run.
 *
 * The whole answer comes from one read transaction, so that its parts agree. The byte limits keep
 * the work of one call small.
 */
export async function readThreadTimeline(
  scope: WorkspaceHistoryScope,
  input: ThreadTimelineInput,
  facts: TimelineFacts
): Promise<ThreadTimelineResponse> {
  const { dataRoot, owner, signal } = scope;
  return getCoreStorageClient(dataRoot).read(
    await workspaceTarget(dataRoot, owner.workspaceId, { access: 'read', signal }),
    threadTimelineOperations.ops.read,
    { owner, caller: scope.caller, input, facts, shape: SHAPE },
    { signal }
  );
}
