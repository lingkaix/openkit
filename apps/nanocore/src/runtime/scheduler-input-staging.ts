import { deriveEntityId } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import {
  stageWorkspaceWorkInputOffMain,
  type WorkInputRef,
  type WorkspaceQueueInputScope,
} from '../storage/workspace-work-inputs-storage-ops.js';

/** Commits original start text off-Main before the caller posts its Core scheduler admission. */
export async function stageSchedulerStartInput(
  dataRoot: string,
  scope: Omit<WorkspaceQueueInputScope, 'originalInvocationId'>,
  originalInvocationId: string,
  text: string
): Promise<WorkInputRef> {
  const input: WorkInputRef = {
    owner: { kind: 'workspace', workspaceId: scope.workspaceId },
    inputId: deriveEntityId('it', ['task-user', scope.turnId]),
    digest: sha256Hex(text),
  };
  return stageWorkspaceWorkInputOffMain(dataRoot, {
    workspaceId: scope.workspaceId,
    threadId: scope.threadId,
    turnId: scope.turnId,
    originalInvocationId,
    input,
    text,
  });
}
