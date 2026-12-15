import { createSchedulerExecutionAttempt } from '../runtime/execution-attempt-records.js';
import {
  CORE_IDLE_CLEANUP_EXECUTION_DEFINITION,
  executionJournalProcessWitness,
} from '../runtime/execution-journal.js';
import type { ExecutionJournalIntent } from '../runtime/execution-step-journal.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import { commandInputHash } from '../storage/control-store-input.js';
import type { CoreDb } from '../storage/db.js';
import { ensureLocalUser } from './local-user.js';
import { sandboxFixture } from './sandbox-fixture.js';
import { createTestStore } from './store.js';
import { recordWorkspaceOwnerMembership } from './workspace-membership.js';

export async function writeOpenCoreIdleDeleteIntent(
  coreDb: CoreDb,
  input: {
    readonly physicalEpoch: string;
    readonly targetId: string;
    readonly deploymentId: string;
    readonly incarnationId: string;
    readonly deleteRequestId: string;
    readonly attemptId: string;
    readonly sandboxBindingRef: string;
  }
) {
  const ownerUserId = ensureLocalUser(coreDb);
  const store = createTestStore({ dataRoot: coreDb.dataRoot });
  const workspace = await store.createWorkspace('U3 idle delete witness');
  const thread = await store.createThread(workspace.id, 'U3 idle delete thread');
  recordWorkspaceOwnerMembership({ coreDb, workspaceId: workspace.id, ownerUserId });
  const turnId = 'tu_01950000-0000-7000-8000-000000000301';
  const queueEntryId = 'q_01950000-0000-7000-8000-000000000301';
  const entry = createSchedulerAdmissionEntry(coreDb, {
    queueEntryId,
    requestId: 'req_u3_test',
    workspaceId: workspace.id,
    threadId: thread.id,
    turnId,
    backendId: 'nanohost',
    requestedAgentId: 'agent_u3_test',
    inputRef: {
      owner: { kind: 'workspace', workspaceId: workspace.id },
      inputId: 'in_u3_test',
      digest: '1'.repeat(64),
    },
    triggerActor: { kind: 'user', id: ownerUserId },
  });
  createSchedulerExecutionAttempt(coreDb, {
    entry,
    attemptId: input.attemptId,
    preparationInput: { admission: entry },
  });
  const nowNs = BigInt(Date.now()) * 1_000_000n;
  const makeSpan = (spanId: string, name: string, parentSpanId?: string) => ({
    traceId: '1'.repeat(32),
    spanId,
    ...(parentSpanId ? { parentSpanId } : {}),
    flags: 0,
    name,
    kind: 'INTERNAL' as const,
    startTimeUnixNano: nowNs,
    endTimeUnixNano: null,
    status: { code: 'UNSET' as const },
    attributes: [],
    droppedAttributesCount: 0,
    events: [],
    droppedEventsCount: 0,
    links: [],
    droppedLinksCount: 0,
    instrumentationScope: {
      name: 'openkit.execution',
      version: CORE_IDLE_CLEANUP_EXECUTION_DEFINITION,
      attributes: [],
      droppedAttributesCount: 0,
    },
    resource: { attributes: [], droppedAttributesCount: 0 },
  });
  const intent: ExecutionJournalIntent = {
    execution: {
      ref: { owner: { kind: 'server' }, executionId: `idle-cleanup:${input.deleteRequestId}` },
      definitionVersion: CORE_IDLE_CLEANUP_EXECUTION_DEFINITION,
      workId: input.deleteRequestId,
      fingerprint: commandInputHash({
        operation: 'sandbox.delete',
        requestId: input.deleteRequestId,
        incarnationId: input.incarnationId,
      }),
      exclusionRefs: [],
      span: makeSpan('2'.repeat(16), 'Core idle cleanup'),
    },
    stepId: `effect:${input.deleteRequestId}`,
    parentStepId: null,
    parent: null,
    inspectedStep: null,
    carriage: {
      operation: 'sandbox.delete',
      requestId: input.deleteRequestId,
      sequence: null,
      bindingRef: input.sandboxBindingRef,
    },
    control: {
      definitionVersion: CORE_IDLE_CLEANUP_EXECUTION_DEFINITION,
      kind: 'release',
      target: {
        backendKind: 'nanohost',
        targetId: input.targetId,
        allocationRef: input.sandboxBindingRef,
      },
      workId: input.deleteRequestId,
      operationId: input.deleteRequestId,
      attemptId: input.attemptId,
      invocationId: `inv:${input.deleteRequestId}`,
      actor: { kind: 'user', id: ownerUserId },
      inputRefs: [commandInputHash({ attemptId: input.attemptId, sandboxId: input.incarnationId })],
      outputRefs: [],
      fingerprint: commandInputHash({
        operation: 'sandbox.delete',
        requestId: input.deleteRequestId,
        incarnationId: input.incarnationId,
      }),
      permittingDecisionRef: null,
      authorityRefs: [
        `nanohost-target/v1:${input.deploymentId}:${input.targetId}:1:${input.physicalEpoch}`,
      ],
      retryDeclarationRef: CORE_IDLE_CLEANUP_EXECUTION_DEFINITION,
      retryPermitted: false,
      deadlineUnixNano: nowNs + 900_000_000_000n,
      physicalFenceRefs: [input.physicalEpoch],
    },
    span: makeSpan('3'.repeat(16), 'sandbox.delete', '2'.repeat(16)),
  };
  sandboxFixture(coreDb.sqlite.name)('intent', {
    dataRoot: coreDb.dataRoot,
    intent,
    witness: executionJournalProcessWitness(),
  });
  return intent;
}
