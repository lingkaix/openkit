import { RequestIdSchema, WorkspaceIdSchema } from '@openkit/protocol';
import { z } from 'zod';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import {
  findArchiveStoppedChatAgents,
  reopenArchiveStoppedChatAgent,
} from '../runtime/agent-turns.js';
import { readThreadRow } from '../runtime/history-records.js';
import {
  ANSWERS_NO_RECORD,
  compareWithEarlier,
  defineOwnerStorageOperations,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
} from '../storage/core-write-operation-table.js';
import { agentScopeKey, chatAgentKey, readAgent } from '../storage/lifecycle-bindings-agents.js';
import { runLifecycleTransition } from '../storage/lifecycle-commit-p03.js';
import {
  authorizeWorkspaceCaller,
  mayReadThreadRecord,
  parseStorageCaller,
} from '../storage/storage-caller.js';

const request = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  scopeKey: z.string().min(1).max(1024),
  requestId: RequestIdSchema,
  expectedRevision: z.int().positive(),
  caller: z.unknown().transform(parseStorageCaller),
});
type Start = z.output<typeof request>;
const result = request
  .pick({ scopeKey: true })
  .extend({ state: z.literal('Active'), revision: z.int().positive() });
function conflict(): never {
  throw new StorageOperationRefusalError('agent_start_conflict');
}
function key(input: Start) {
  return chatAgentKey(input.workspaceId, input.scopeKey) ?? conflict();
}
function actor(input: Start) {
  if (input.caller.kind !== 'user') throw new StorageOperationRefusalError('forbidden');
  return input.caller.userId;
}
function original(input: Start) {
  return `agent-start:${actor(input)}:${input.requestId}`;
}
function authorize(ctx: StorageReadContext, input: Start) {
  const { workspaceId, caller } = input;
  const grant = authorizeWorkspaceCaller(ctx, workspaceId, caller);
  if (!grant.allowed) return grant;
  const { threadId } = key(input);
  const thread = readThreadRow(ctx.tx, { kind: 'workspace', workspaceId }, threadId)?.thread;
  if (
    !thread ||
    thread.status !== 'active' ||
    !mayReadThreadRecord(thread, caller) ||
    (thread.visibility === 'private' && thread.privateOwnerUserId !== actor(input))
  )
    throw new StorageOperationRefusalError(WORKSPACE_ACCESS_DENIED.code);
  if (
    !ctx.generation ||
    agentScopeKey(workspaceId, ctx.generation, 'chat', threadId) !== input.scopeKey
  )
    conflict();
  return grant;
}

const reopenRequest = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  requestId: RequestIdSchema.nullable().optional(),
  caller: z.unknown().transform(parseStorageCaller),
});
type ReopenUnarchived = z.output<typeof reopenRequest>;
const reopenResult = z.int().nonnegative();

/** Start changes one retained chat scope. It never creates an Agent definition or a new Thread. */
export const agentOperations = defineOwnerStorageOperations('History', {
  start: {
    kind: 'write',
    op: 'history.agent.start',
    families: ['workspace'],
    lifecycleObjects: ['Agent'],
    bindSubject: (input: Start) => `workspace:${input.workspaceId}`,
    validateInput: (v: unknown) => {
      const parsed = request.safeParse(v);
      if (!parsed.success) throw new StorageOperationRefusalError('invalid_request');
      return parsed.data;
    },
    validateOutput: (v: unknown) => result.parse(v),
    authorize,
    effects: (_ctx, input: Start) => [
      {
        object: 'Agent',
        subjectKey: key(input),
        endsIn: ['Active'],
        expectedVersion: input.expectedRevision,
      },
    ],
    answer: {
      requested: (_ctx, input: Start) => input.scopeKey,
      key: (out: z.output<typeof result>) => out.scopeKey,
      project: (tx, input: Start) => {
        const prior = tx.get<{ intent: string }>(
          "SELECT intent_json AS intent FROM lifecycle_original_commits WHERE original_key=? AND object_name='Agent' AND edge_id='A4' AND committed_state='Active'",
          original(input)
        );
        if (
          !prior ||
          prior.intent !==
            JSON.stringify({ scopeKey: input.scopeKey, expectedRevision: input.expectedRevision })
        )
          throw new StorageOperationRefusalError('recovery_required');
        return {
          scopeKey: input.scopeKey,
          state: 'Active' as const,
          revision: input.expectedRevision + 1,
        };
      },
    },
    receipt: {
      mode: 'required',
      commandName: 'agent.start',
      keyFromInput: (input: Start) => ({
        requestId: input.requestId,
        scope: { workspaceId: input.workspaceId, actorId: actor(input) },
        semanticInput: { scopeKey: input.scopeKey, expectedRevision: input.expectedRevision },
        responseKind: 'agent',
        responseId: input.scopeKey,
      }),
      authorizeReplay: authorize,
      checkPriorEffectOnMiss: (tx: StorageReadTx, input: Start) => {
        const earlier = tx.get<{ intent: string }>(
          'SELECT intent_json AS intent FROM lifecycle_original_commits WHERE original_key=?',
          original(input)
        );
        if (!earlier) return 'never-happened';
        const { scopeKey, expectedRevision } = input;
        return compareWithEarlier(scopeKey, JSON.parse(earlier.intent), {
          scopeKey,
          expectedRevision,
        });
      },
    },
    handler: (ctx: StorageWriteContext, input: Start) => {
      const subjectKey = key(input);
      const { workspaceId, scopeKey, expectedRevision, requestId } = input;
      const current = readAgent(ctx.tx, subjectKey);
      if (
        !ctx.generation ||
        !current ||
        current.fact.state !== 'Stopped' ||
        current.fact.revision !== expectedRevision
      )
        conflict();
      runLifecycleTransition(ctx.tx, {
        object: 'Agent',
        ownerModule: 'History',
        edgeId: 'A4',
        subjectKey,
        expectedVersion: expectedRevision,
        originalKey: original(input),
        requestId,
        committedAt: ctx.now,
        evidence: { workspaceId, generation: ctx.generation, scopeKey, permitted: true },
        decide: () => ({ authorized: true, patch: null }),
        intent: () => ({ scopeKey, expectedRevision }),
        audit: (tx) =>
          appendAuditEvent(
            tx,
            prepareAuditEvent({
              actor: { kind: 'user', id: actor(input) },
              workspaceId,
              category: 'command',
              action: 'agent.start',
              requestId,
              resource: subjectKey.threadId,
              summary: 'Started a retained chat Agent.',
              outcome: 'succeeded',
              now: new Date(ctx.now),
            })
          ),
      });
    },
  },
  /**
   * Moves retained chat Agents that were stopped by a W4 Workspace archive back to idle `Active`
   * through `A4` after the Workspace returns to `Active` (`W6`/`W9`). Leaves non-chat Agents and
   * Agents stopped outside W4 untouched and starts no Turns.
   */
  reopenUnarchived: {
    kind: 'write',
    op: 'history.agent.reopen-unarchived',
    families: ['workspace'],
    readsCore: true,
    lifecycleObjects: ['Agent'],
    bindSubject: (input: ReopenUnarchived) => `workspace:${input.workspaceId}`,
    validateInput: (v: unknown) => {
      const parsed = reopenRequest.safeParse(v);
      if (!parsed.success) throw new StorageOperationRefusalError('invalid_request');
      return parsed.data;
    },
    validateOutput: (v: unknown) => reopenResult.parse(v),
    authorize: (_ctx: StorageReadContext, input: ReopenUnarchived) =>
      input.caller.kind === 'core'
        ? { allowed: true as const, grant: input.caller }
        : { allowed: false as const, refusal: 'forbidden' as const },
    receipt: { mode: 'none' },
    answer: ANSWERS_NO_RECORD,
    effects: (ctx: StorageReadContext, input: ReopenUnarchived) =>
      findArchiveStoppedChatAgents(ctx.tx, ctx.coreTx, input.workspaceId, ctx.generation).map(
        ({ agent }) => ({
          object: 'Agent' as const,
          subjectKey: { threadId: agent.threadId, scopeKey: agent.scopeKey },
          expectedVersion: agent.fact.revision,
          endsIn: ['Active'] as const,
        })
      ),
    handler: (ctx: StorageWriteContext, input: ReopenUnarchived): number => {
      if (!ctx.generation) return 0;
      const targets = findArchiveStoppedChatAgents(
        ctx.tx,
        ctx.coreTx,
        input.workspaceId,
        ctx.generation
      );
      for (const target of targets) {
        reopenArchiveStoppedChatAgent(ctx.tx, {
          workspaceId: input.workspaceId,
          generation: ctx.generation,
          now: ctx.now,
          requestId: input.requestId ?? null,
          target,
        });
      }
      return targets.length;
    },
  },
});
