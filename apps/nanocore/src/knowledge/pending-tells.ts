import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { KnowledgeTellRequestSchema } from '@openkit/app-api-schemas';
import {
  compareCodeUnits,
  type KernelAuditEvent,
  type KnowledgeOwnerScope,
  responsibleUserIdForActor,
} from '@openkit/protocol';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import {
  readTellEvents,
  recordServerKnowledgeAuditEvent,
  recordUserAuditEvent,
  recordWorkspaceAuditEvent,
} from '../audit-events.js';
import { evaluateOpenKitAccessTokenUsability } from '../auth/access-token.js';
import type { Actor } from '../auth/identity.js';
import { readCoreAuthorityOffMain } from '../auth/identity-storage.js';
import type { CoreServices } from '../composition/core-module.js';
import { MAX_PENDING_TELL_SOURCES } from '../history/retained-work-metadata-v1.js';
import { readSourcesOpenToEveryMember } from '../history/source-lineage-read.js';
import {
  type HistoryScope,
  listThreads,
  type WorkspaceHistoryScope,
} from '../history/work-history.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { StorageOperationRefusalError } from '../storage/core-write-operation-table.js';
import { fileWorkerReadVerifiedText } from '../storage/file-worker-client.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { readMaintenancePriorState, retryInputs } from './knowledge-learning-read.js';
import {
  KNOWLEDGE_MAINTENANCE,
  MEMORY_MAINTENANCE,
  SERVER_KNOWLEDGE_MAINTENANCE,
} from './knowledge-work-operations.js';
import type { NotebookPages } from './notebook-pages.js';
import { parseScopeKnowledgeSchema } from './okf.js';
import { loadReadOnly } from './server-knowledge-service.js';
import { decodeSourcePointer, type SourcePointer } from './source-pointers.js';
import { loadExistingUserMemoryAsync } from './user-memory-service.js';
import { loadNotebookForHead, readHeadOffMain } from './workspace-knowledge-service.js';

type Tell = 'knowledge.tell' | 'memory.tell' | 'knowledge.server.tell';

/** Only the busy path already holds the notebook gate across the limit check and capture. */
export type SourceRegistrationContext = AdmittedOperationContext & {
  readonly toldFromInfluencedTurn?: boolean;
  readonly busyTell?: { readonly command: Tell; readonly references: readonly string[] };
};

type Waiting = {
  id: string;
  event: KernelAuditEvent;
  bytes: number;
  threadId: string | null;
  turnId: string | null;
};
export interface DamagedWaitingTell {
  readonly id: string;
  readonly reason: 'pointer_unreadable' | 'missing_teller_audit';
}
/** Only the exact pointer inspected during selection can be withheld from a maintenance edit. */
export type WithheldSources = ReadonlyMap<
  string,
  { reason: DamagedWaitingTell['reason']; content: string }
>;
interface FollowUp {
  requestId: string;
  denied?: boolean;
  closed?: Waiting[];
  threadId: string;
  lastRun: string | undefined;
  sources: Waiting[];
  skip?: Waiting | undefined;
  revision: string;
  pending: string[];
  withheldSources: WithheldSources;
}
// A public request with the same id never joins Core's invocation.
const followUps = new AsyncLocalStorage<FollowUp>();
export function followUpFor(id: string) {
  const follow = followUps.getStore();
  return follow?.requestId === id ? follow : undefined;
}

export const permissionDenied = (error: unknown) =>
  error instanceof OperationError && (error.status === 401 || error.status === 403);

export const tellCommand = (owner: KnowledgeOwnerScope): Tell =>
  owner.kind === 'workspace'
    ? 'knowledge.tell'
    : owner.kind === 'user'
      ? 'memory.tell'
      : 'knowledge.server.tell';

export async function maintenanceThread(history: HistoryScope, owner: KnowledgeOwnerScope) {
  const name =
    owner.kind === 'workspace'
      ? KNOWLEDGE_MAINTENANCE
      : owner.kind === 'user'
        ? MEMORY_MAINTENANCE
        : SERVER_KNOWLEDGE_MAINTENANCE;
  return (await listThreads(history)).find(
    (thread) =>
      thread.entryPath === 'knowledge-manager' &&
      thread.name === name &&
      (owner.kind === 'user'
        ? thread.privateOwnerUserId === owner.userId
        : thread.visibility === owner.kind)
  );
}

/** This read never creates a notebook and never gives its contents to the model. */
async function current({ dataRoot, signal }: HistoryScope, owner: KnowledgeOwnerScope) {
  const caller = CORE_CALLER;
  if (owner.kind === 'user') {
    const memory = await loadExistingUserMemoryAsync(
      dataRoot,
      owner.userId,
      { kind: 'user', userId: owner.userId, isDeploymentAdministrator: false },
      signal
    );
    return memory && { ...memory, revision: memory.notebookRevision };
  }
  if (owner.kind === 'server') {
    const loaded = await loadReadOnly({ dataRoot, caller, signal });
    return (
      loaded && {
        ...loaded,
        knowledgeBaseId: loaded.head.knowledgeBaseId,
        revision: loaded.head.notebookCommit,
      }
    );
  }
  const { workspaceId } = owner;
  const { head } = await readHeadOffMain(dataRoot, workspaceId, caller, { signal });
  if (!head) return null;
  const loaded = await loadNotebookForHead(
    workspaceId,
    join(dataRoot, 'workspaces', workspaceId),
    head,
    signal
  );
  return { ...loaded, knowledgeBaseId: head.knowledgeBaseId, revision: head.notebookCommit };
}

export async function waitingTells(
  history: HistoryScope,
  owner: KnowledgeOwnerScope,
  threadId: string
) {
  const state = await readMaintenancePriorState(history, threadId);
  const prior = state.lastCompleted?.knowledgeMaintenance;
  const head = await current(history, owner);
  if (!head)
    throw new OperationError(
      'recovery_required',
      'The maintenance notebook could not be read.',
      409
    );
  const { notebook, revision, knowledgeBaseId, scopeSchemaText } = head;
  const added = await notebook.addedSources(prior?.settledThroughRevision, revision);
  const ids = added && [...new Set([...(prior?.pendingTellSourceIds ?? []), ...added])];
  const waiting: Waiting[] = [];
  const damaged: DamagedWaitingTell[] = [];
  let withheldSources: WithheldSources = new Map();
  if (!ids || ids.length) {
    const pointers = await notebook.readSourcePointersAsync(revision, ids ?? undefined);
    const parsedSchema = parseScopeKnowledgeSchema(scopeSchemaText);
    const items: SourcePointer[] = [];
    let read = 0;
    for (const [id, content] of Object.entries(pointers)) {
      if (++read % 8 === 0) await setImmediate(undefined, { signal: history.signal });
      let pointer: SourcePointer;
      try {
        pointer = decodeSourcePointer({
          id,
          content,
          ownerScope: owner,
          knowledgeBaseId,
          scopeSchemaText,
          parsedSchema,
        });
      } catch (error) {
        if (history.signal?.aborted) throw error;
        damaged.push({ id, reason: 'pointer_unreadable' });
        logRedactedErrorCause('knowledge_damaged_tell_isolated', error, {
          sourceId: id,
          reason: 'pointer_unreadable',
        });
        continue;
      }
      // Workspace imports retain the capture channel but have no local conversation.
      // Even a direct tell here always names at least the maintenance Thread.
      if (owner.kind === 'workspace' && !pointer.source.originatingThreadId) continue;
      if (pointer.fields.captureChannel === tellCommand(owner)) items.push(pointer);
    }
    if (!ids) items.sort((a, b) => compareCodeUnits(a.source.capturedAt, b.source.capturedAt));
    for (let i = 0; i < items.length; i += MAX_PENDING_TELL_SOURCES) {
      const page = items.slice(i, i + MAX_PENDING_TELL_SOURCES);
      const events = await readTellEvents(
        history.dataRoot,
        owner,
        page.map((p) => p.source.id),
        history.signal
      );
      for (const {
        source: { id, originatingThreadId: threadIdOfSource, originatingTurnId: turnId },
        fields,
      } of page) {
        const resource = `knowledge-source:${id}`;
        const event = events.find(
          (e) => e.resource === resource && e.action === 'knowledge.source.register'
        );
        if (!event?.actor) {
          damaged.push({ id, reason: 'missing_teller_audit' });
          logRedactedErrorCause(
            'knowledge_damaged_tell_isolated',
            new OperationError(
              'recovery_required',
              'A kept Source has no record of its teller.',
              409
            ),
            { sourceId: id, reason: 'missing_teller_audit' }
          );
          continue;
        }
        if (events.some((e) => e.resource === resource && e.outcome === 'denied')) continue;
        if (
          !ids &&
          prior?.settledThroughRevision &&
          (await readMaintenancePriorState(history, threadId, undefined, id)).settled
        )
          continue;
        waiting.push({ id, event, bytes: fields.byteLength, threadId: threadIdOfSource, turnId });
      }
    }
    withheldSources = new Map(
      damaged.map(({ id, reason }) => [id, { reason, content: pointers[id]! }])
    );
  }
  return { waiting, damaged, withheldSources, revision, state };
}

/** Reconstruct only the credential presented at capture. Ordinary operation admission decides the rights. */
async function presenter(
  { dataRoot, mode }: CoreServices,
  { actor, authentication }: KernelAuditEvent
): Promise<Actor | null> {
  const userId = actor && responsibleUserIdForActor(actor);
  if (!userId || !authentication) return null;
  const { credentialId: id, credentialKind: kind } = authentication;
  const { authority } = await readCoreAuthorityOffMain(dataRoot, {
    dataRoot,
    mode: 'none',
    extraUserIds: [userId],
    ...(id && kind === 'token' ? { extraTokenIds: [id] } : {}),
    ...(kind === 'session' ? { includeAdminTokensForUserIds: [userId] } : {}),
  });
  if (kind === 'local')
    return mode === 'local' && authority.users[userId]?.kind === 'local' ? { kind, userId } : null;
  if (!id) return null;
  if (kind === 'token') {
    const token = authority.tokensById[id];
    return token?.ownerUserId === userId
      ? {
          kind,
          userId,
          tokenId: id,
          tokenScope: token.scope,
          tokenWorkspaceIds: [...token.workspaceIds],
        }
      : null;
  }
  if (kind !== 'session') return null;
  const admin = authority.users[userId]?.ownedServerAdminTokens?.find(
    (token) => evaluateOpenKitAccessTokenUsability(token, new Date()).usable
  );
  return { kind, userId, sessionId: id, ...(admin && { adminTokenId: admin.tokenId }) };
}

export async function recordTellDecision(
  dataRoot: string,
  owner: KnowledgeOwnerScope,
  source: Waiting,
  reason: 'passed-over' | 'not-permitted' | 'closed'
) {
  const skip = reason === 'passed-over';
  const event = {
    action: skip ? 'knowledge.maintenance.skip' : tellCommand(owner),
    actor: source.event.actor,
    resource: `knowledge-source:${source.id}`,
    outcome: skip ? ('succeeded' as const) : ('denied' as const),
    summary: skip
      ? 'The Source was passed over after repeated failures.'
      : reason === 'closed'
        ? 'This Source was kept. Its conversation is no longer open to everyone who reads the notebook.'
        : 'This Source was kept. The person who gave it no longer has permission to use it in maintenance.',
  };
  if (owner.kind === 'workspace')
    return recordWorkspaceAuditEvent(dataRoot, { ...event, workspaceId: owner.workspaceId });
  if (owner.kind === 'user') return recordUserAuditEvent(dataRoot, owner.userId, event);
  return recordServerKnowledgeAuditEvent(dataRoot, event);
}

// A change of audience affects only the Sources from that conversation, including a
// Source that the run would otherwise name as passed over.
export async function assertFollowUpOpen(history: WorkspaceHistoryScope, follow: FollowUp) {
  const batch = follow.skip ? [...follow.sources, follow.skip] : follow.sources;
  const open = await readSourcesOpenToEveryMember(history, {
    threadIds: batch.flatMap(({ threadId }) => (threadId ? [threadId] : [])),
    turnIds: batch.flatMap(({ turnId }) => (turnId ? [turnId] : [])),
    itemIds: [],
  });
  const closed = batch.filter(
    ({ threadId, turnId }) =>
      (threadId && !open.threadIds.includes(threadId)) || (turnId && !open.turnIds.includes(turnId))
  );
  if (closed.length) {
    follow.closed = closed;
    throw new OperationError('access_changed', 'A Source is no longer open to these readers.', 409);
  }
}

export async function readFollowUp(notebook: NotebookPages, follow: FollowUp, signal: AbortSignal) {
  const given: Array<{
    id: string;
    contentDigest: string;
    information: { reference: string; content: string; references: string[] };
  }> = [];
  for (const source of follow.sources) {
    const { id } = source;
    const pointer = notebook.sources.get(id);
    if (!pointer) {
      follow.closed = [source];
      throw new OperationError(
        'access_changed',
        'The Source is no longer open to this notebook.',
        409
      );
    }
    const { contentRef, byteLength } = pointer.fields;
    if (!contentRef.locator)
      throw new OperationError('recovery_required', 'The Source is unavailable.', 409);
    const contentDigest = pointer.source.contentDigest;
    const content = await fileWorkerReadVerifiedText(
      {
        root: notebook.rawRoot,
        relativePath: contentRef.locator.path,
        expectedByteLength: byteLength,
        expectedDigest: contentDigest,
        maxBytes: 2 * 1024 * 1024,
      },
      signal
    );
    // A Source summary can be edited later. Only a list of references has this meaning.
    const summary = pointer.content.slice(pointer.content.indexOf('\n---\n', 3) + 5).trim();
    let references: string[] = [];
    if (summary.startsWith('[')) {
      try {
        references = KnowledgeTellRequestSchema.shape.sources.parse(JSON.parse(summary));
      } catch {
        // An edited summary does not change the verified text.
      }
    }
    given.push({
      id,
      contentDigest,
      information: { reference: `source:${id}@${contentDigest}`, content, references },
    });
  }
  return given;
}

/** Re-enter through the ordinary command with exactly one present credential. A busy Thread already has a run to follow. */
export async function followTells(
  services: CoreServices,
  history: HistoryScope,
  owner: KnowledgeOwnerScope
) {
  const { dataRoot, shutdown } = services;
  const scope = { ...history, caller: CORE_CALLER, signal: shutdown };
  const thread = await maintenanceThread(scope, owner);
  if (!thread || thread.status !== 'active') return;
  const command =
    owner.kind === 'user'
      ? 'memory.maintain'
      : owner.kind === 'workspace'
        ? 'knowledge.maintain'
        : 'knowledge.server.maintain';
  const tried = new Set<string>();
  for (let left = MAX_PENDING_TELL_SOURCES; left > 0 && !shutdown.aborted; left--) {
    const { waiting, withheldSources, revision, state } = await waitingTells(
      scope,
      owner,
      thread.id
    );
    if (state.busy) return;
    const first = waiting.find((entry) => !tried.has(entry.id));
    if (!first) return;
    const actor = await presenter(services, first.event);
    const same = waiting.filter(
      ({ event }) =>
        JSON.stringify(event.authentication) === JSON.stringify(first.event.authentication) &&
        event.actor?.id === first.event.actor?.id
    );
    const { alone, suspect } = retryInputs(state.recentFailures, 'toldSourceIds');
    const skip = same.length > 1 && first.id === suspect ? first : undefined;
    const sources: Waiting[] = [];
    let bytes = 0;
    for (const entry of same) {
      if (entry === skip) continue;
      if (
        sources.length &&
        (skip || alone.length || bytes + entry.bytes > 65536 || sources.length === 16)
      )
        break;
      sources.push(entry);
      bytes += entry.bytes;
    }
    const requestId = randomUUID();
    const pending = waiting
      .filter((entry) => entry !== skip && !sources.includes(entry))
      .map((entry) => entry.id);
    // The next revision scan finds additions only. A repaired pointer or Audit is not an addition.
    pending.push(...withheldSources.keys());
    if (actor) {
      const follow: FollowUp = {
        requestId,
        withheldSources,
        sources,
        skip,
        pending,
        revision,
        threadId: thread.id,
        lastRun: state.lastCompleted?.turnId,
      };
      try {
        const result = await followUps.run(follow, () =>
          services.invoke(
            command,
            {
              requestId,
              ...(scope.owner.kind === 'workspace' && { workspaceId: scope.owner.workspaceId }),
              sourceIds: sources.map((s) => s.id),
              instruction: 'Work the information into the notebook and cite its Sources.',
            },
            {
              kind: 'public',
              actor,
              signal: shutdown,
              // Memory must still be admitted in this person's private Thread.
              ...(owner.kind === 'user' && { queryContext: { threadId: thread.id } }),
            }
          )
        );
        if (result.outcome !== 'failed') continue;
        if (!follow.denied && !follow.closed) {
          const latest = await readMaintenancePriorState(scope, thread.id);
          const retry = retryInputs(latest.recentFailures, 'toldSourceIds');
          // Retry now only if the input will change. A failed single retry can leave an
          // earlier batch failure in the history, even during a general outage.
          if (
            !skip &&
            same.length > 1 &&
            (retry.suspect === first.id || (sources.length > 1 && retry.alone.includes(first.id)))
          )
            continue;
          // Leave this person's messages for a later pass without holding up the next person.
          for (const source of same) tried.add(source.id);
          continue;
        }
      } catch (error) {
        if (
          (error instanceof OperationError || error instanceof StorageOperationRefusalError) &&
          error.code === 'thread_busy'
        )
          return;
        if (
          !follow.closed &&
          !permissionDenied(error) &&
          error instanceof OperationError &&
          error.code === 'recovery_required'
        ) {
          for (const source of same) tried.add(source.id);
          reportFollowUpError(error);
          continue;
        }
        if (!follow.closed && !permissionDenied(error)) throw error;
      }
      if (follow.closed) {
        for (const source of follow.closed)
          await recordTellDecision(dataRoot, owner, source, 'closed');
        continue;
      }
    }
    for (const source of same) await recordTellDecision(dataRoot, owner, source, 'not-permitted');
  }
}

export function reportFollowUpError(error: unknown) {
  logRedactedErrorCause('knowledge_follow_up_failed', error);
}
