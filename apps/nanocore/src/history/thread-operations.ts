import type {
  HumanAttentionRow,
  OperationInput,
  SERVER_THREAD_OPERATION_DEFINITIONS,
  THREAD_OPERATION_DEFINITIONS,
  ThreadEarlierDirectory,
} from '@openkit/app-api-schemas';
import { responsibleUserIdForActor, type Thread } from '@openkit/protocol';
import type { AttentionSource } from '../entry/attention.js';
import { StoreRecordNotFoundError } from '../lib/store-errors.js';
import type { AdmittedOperationContext, FamilyImplementations } from '../operation-contract.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import type { ActorNameFacts } from './actor-names.js';
import { appendThreadMessage, changeThread, openThread } from './thread-commands.js';
import { isThreadItemSourceType } from './thread-item-body.js';
import {
  isReadableMessage,
  markItemsSeen,
  readAllSeenItemIds,
  readSeenItemIds,
} from './thread-read-receipts.js';
import { readThreadTimeline } from './thread-timeline.js';
import type { WaitingDecision } from './thread-timeline-news.js';
import type { ReferenceAudience } from './turn-event-routes.js';
import { foundRecord } from './turn-operations.js';
import {
  getItem,
  getThread,
  listThreadItems,
  listThreads,
  listThreadTurns,
  serverHistory,
  type WorkspaceHistoryScope,
  workspaceHistory,
} from './work-history.js';
import { previewCascadeImpact } from './work-lineage.js';

/** The person on whose authority a call runs; Core itself reads and marks no messages. */
function person(context: AdmittedOperationContext) {
  if (context.caller.kind === 'user') return context.caller;
  throw new OperationError(
    WORKSPACE_ACCESS_DENIED.code,
    WORKSPACE_ACCESS_DENIED.message,
    WORKSPACE_ACCESS_DENIED.status
  );
}

/** What the Thread operations ask of other owners and of the Policy. */
export interface ThreadOperationPorts {
  readonly mayReadReference: ReferenceAudience;
  /** Reads what waits for a decision of this person in one Thread. */
  readonly attention: AttentionSource;
  /** The Items of the instructions whose delivery to a Worker is still awaited. */
  readonly itemsOnTheirWay: () => readonly string[];
  readonly mayRead: (
    context: AdmittedOperationContext,
    workspaceId: string,
    policyOperation: 'artifact.read' | 'audit.read' | 'workspace.read'
  ) => boolean;
  /** The Agents of the current configuration, for their names. */
  readonly configuredAgents: () => ActorNameFacts['agents'];
  /** Derives the optional post-restore earlier-directory offer for `thread.read`. */
  readonly readEarlierDirectory?: (
    context: AdmittedOperationContext,
    workspaceId: string,
    thread: Thread
  ) => Promise<ThreadEarlierDirectory | undefined>;
  /** Reads confirmed Channel IDs attached to one Workspace from the Channel extension owner. */
  readonly readWorkspaceConnectedChannels?:
    | ((workspaceId: string) => Promise<readonly string[] | null>)
    | undefined;
}

/** Thread commands and reads over History. Every read and write runs with the caller's authority. */
export function createThreadOperations(dataRoot: string, ports: ThreadOperationPorts) {
  const historyOf = (
    workspaceId: string,
    context: AdmittedOperationContext
  ): WorkspaceHistoryScope => ({
    ...workspaceHistory(dataRoot, workspaceId, context.caller),
    signal: context.signal,
  });
  const sender = (context: AdmittedOperationContext) => ({
    actor: context.actorRef,
    ...(context.delegatedBy === undefined ? {} : { delegatedBy: context.delegatedBy }),
    authentication: context.authentication ?? null,
  });
  const messages = async (
    input: { readonly workspaceId: string; readonly threadId: string },
    itemIds: readonly string[],
    context: AdmittedOperationContext
  ) => {
    const scope = historyOf(input.workspaceId, context);
    await getThread(scope, input.threadId);
    const items = await Promise.all(
      [...new Set(itemIds)].map(async (id) => {
        const item = await getItem(scope, id).catch((error: unknown) => {
          if (error instanceof StoreRecordNotFoundError) return null;
          throw error;
        });
        // An Item of another Thread is not one of this Thread's messages.
        return item?.threadId === input.threadId ? item : null;
      })
    );
    if (items.includes(null)) throw notMessages();
    return items.filter((item) => item !== null);
  };

  return {
    'thread.create': (input, context) =>
      openThread(historyOf(input.workspaceId, context), {
        ...sender(context),
        requestId: input.requestId,
        userId: responsibleUserIdForActor(context.actorRef) ?? person(context).userId,
        name: input.name,
        visibility: input.visibility ?? 'private',
      }),
    'thread.update': (input, context) => {
      const { workspaceId, ...change } = input;
      return changeThread(historyOf(workspaceId, context), 'update', {
        ...sender(context),
        ...change,
      });
    },
    'thread.archive': async ({ workspaceId, threadId, requestId }, context) => {
      const preview = await previewCascadeImpact(
        dataRoot,
        { workspaceId, action: 'thread.archive', threadId },
        context.caller,
        context.signal
      );
      const archived = await changeThread(historyOf(workspaceId, context), 'archive', {
        ...sender(context),
        threadId,
        requestId,
      });
      return { ...archived, affected: preview.affected };
    },
    'work.cascade-preview': async (input, context) => {
      const isWorkspaceAction =
        input.action === 'workspace.archive' || input.action === 'workspace.delete';
      const connectedChannelIds = isWorkspaceAction
        ? ports.readWorkspaceConnectedChannels
          ? await ports.readWorkspaceConnectedChannels(input.workspaceId)
          : null
        : undefined;
      return previewCascadeImpact(
        dataRoot,
        input,
        context.caller,
        context.signal,
        isWorkspaceAction ? { connectedChannelIds: connectedChannelIds ?? null } : undefined
      );
    },
    'thread.message-append': ({ workspaceId, threadId, requestId, text }, context) =>
      appendThreadMessage(historyOf(workspaceId, context), {
        ...sender(context),
        ingress: context.ingress,
        threadId,
        requestId,
        text,
      }),
    'thread.list': async (input, context) => ({
      items: await listThreads(historyOf(input.workspaceId, context)),
    }),
    'thread.read': async (input, context) => {
      const thread = await foundRecord(
        getThread(historyOf(input.workspaceId, context), input.threadId)
      );
      const earlierDirectory = await ports.readEarlierDirectory?.(
        context,
        input.workspaceId,
        thread
      );
      return earlierDirectory ? { ...thread, earlierDirectory } : thread;
    },
    'thread.items': async (input, context) => {
      const scope = historyOf(input.workspaceId, context);
      const items = await foundRecord(listThreadItems(scope, input.threadId));
      const from = Number(input.cursor ?? '0');
      const page = items.slice(from, input.limit === undefined ? undefined : from + input.limit);
      const next = from + page.length;
      return { items: page, nextCursor: next < items.length ? String(next) : null };
    },
    'thread.timeline': async (input, context) => {
      const { workspaceId, threadId } = input;
      const { caller } = context;
      const itemsOnTheirWay = { asOf: new Date().toISOString(), itemIds: ports.itemsOnTheirWay() };
      const [rows, seenItemIds] = await Promise.all([
        ports.attention({ workspaceId, threadIds: [threadId], context }),
        caller.kind === 'user' ? readAllSeenItemIds(dataRoot, caller, threadOf(input)) : [],
      ]);
      const mayRead = (policyOperation: Parameters<typeof ports.mayRead>[2]) =>
        ports.mayRead(context, workspaceId, policyOperation);
      return readThreadTimeline(historyOf(workspaceId, context), input, {
        seenItemIds,
        decisions: rows.flatMap(waitingDecision),
        mayReadArtifacts: mayRead('artifact.read'),
        mayReadAudit: mayRead('audit.read'),
        itemsOnTheirWay,
        actorNames: { agents: ports.configuredAgents(), seesWorkspace: mayRead('workspace.read') },
      });
    },
    'thread.read-state': async (input, context) => {
      const reader = person(context);
      const eligible = (await foundRecord(messages(input, input.itemIds, context)))
        .filter((item) => isReadableMessage(item, reader.userId))
        .map((item) => item.id);
      const seen = new Set(
        await readSeenItemIds(dataRoot, reader, { ...threadOf(input), itemIds: eligible })
      );
      return {
        scope: 'window' as const,
        readItemIds: eligible.filter((id) => seen.has(id)),
        unreadItemIds: eligible.filter((id) => !seen.has(id)),
      };
    },
    'thread.mark-read': async (input, context) => {
      const reader = person(context);
      const readable = (item: Parameters<typeof isReadableMessage>[0]) =>
        isReadableMessage(item, reader.userId);
      if (input.itemIds) {
        const items = await foundRecord(messages(input, input.itemIds, context));
        if (!items.every(readable)) throw notMessages();
        const itemIds = items.map((item) => item.id);
        await markItemsSeen(dataRoot, reader, { ...threadOf(input), itemIds });
        return { scope: 'window' as const, acknowledgedItemIds: itemIds };
      }
      const all = await foundRecord(
        listThreadItems(historyOf(input.workspaceId, context), input.threadId)
      );
      const itemIds = all.filter(readable).map((item) => item.id);
      await markItemsSeen(dataRoot, reader, { ...threadOf(input), itemIds });
      return { scope: 'thread' as const, acknowledgedCount: itemIds.length };
    },
    'thread.item-body': async ({ workspaceId, threadId, turnId, itemId }, context) => {
      const item = await foundRecord(getItem(historyOf(workspaceId, context), itemId));
      const readable =
        item.threadId === threadId &&
        item.turnId === turnId &&
        (!isThreadItemSourceType(item.type) ||
          (await ports.mayReadReference(item, { workspaceId, threadId, caller: context.caller })));
      if (!readable) throw new OperationError('not_found', `Item not found: ${itemId}`, 404);
      return { workspaceId, threadId, turnId, item };
    },
    'thread.server.list': async (_input, context) => ({
      items: await listThreads(serverHistory(dataRoot, context.caller)),
    }),
    'thread.server.read': async ({ threadId }, context) => {
      const scope = serverHistory(dataRoot, context.caller);
      const thread = await foundRecord(getThread(scope, threadId));
      return { thread, turns: await listThreadTurns(scope, threadId) };
    },
  } satisfies Partial<
    FamilyImplementations<
      typeof THREAD_OPERATION_DEFINITIONS & typeof SERVER_THREAD_OPERATION_DEFINITIONS
    >
  >;
}

/** Actions that settle what an attention row asks. */
export const DECIDING_ACTIONS: ReadonlySet<HumanAttentionRow['actions'][number]['kind']> = new Set([
  'grant_approval',
  'answer_question',
] as const);

/** Keeps the facts that place an attention row in its Thread. */
function waitingDecision(row: HumanAttentionRow): WaitingDecision[] {
  if (!row.turnId) return [];
  const { source } = row;
  return [
    {
      rowId: row.id,
      turnId: row.turnId,
      itemId: row.itemId ?? null,
      artifact:
        source.type === 'artifact_review'
          ? { artifactId: source.artifactId, version: source.artifactVersion }
          : null,
      open: row.actions.some(({ kind, disabled }) => !disabled && DECIDING_ACTIONS.has(kind)),
    },
  ];
}

function threadOf({ workspaceId, threadId }: OperationInput<'thread.read'>) {
  return { workspaceId, threadId };
}

function notMessages(): OperationError {
  return new OperationError(
    'invalid_input',
    'Read receipts require completed messages in this Thread.',
    400
  );
}
