import type {
  OperationInput,
  SERVER_THREAD_OPERATION_DEFINITIONS,
  THREAD_OPERATION_DEFINITIONS,
} from '@openkit/app-api-schemas';
import { responsibleUserIdForActor } from '@openkit/protocol';
import { StoreRecordNotFoundError } from './lib/store-errors.js';
import type { AdmittedOperationContext, FamilyImplementations } from './operation-contract.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from './operation-error.js';
import { changeThread, openThread } from './runtime/thread-commands.js';
import {
  isReadableMessage,
  markItemsSeen,
  readSeenItemIds,
} from './runtime/thread-read-receipts.js';
import {
  getItem,
  getThread,
  type HistoryScope,
  listThreadItems,
  listThreads,
  listThreadTurns,
  serverHistory,
  workspaceHistory,
} from './runtime/work-history.js';
import { isThreadItemSourceType } from './thread-item-body.js';
import type { ReferenceAudience } from './turn-event-routes.js';
import { foundRecord } from './turn-operations.js';

/** The person on whose authority a call runs; Core itself reads and marks no messages. */
function person(context: AdmittedOperationContext) {
  if (context.caller.kind === 'user') return context.caller;
  throw new OperationError(
    WORKSPACE_ACCESS_DENIED.code,
    WORKSPACE_ACCESS_DENIED.message,
    WORKSPACE_ACCESS_DENIED.status
  );
}

/** Thread commands and reads over History. Every read and write runs with the caller's authority. */
export function createThreadOperations(dataRoot: string, mayReadReference?: ReferenceAudience) {
  const historyOf = (workspaceId: string, context: AdmittedOperationContext): HistoryScope => ({
    ...workspaceHistory(dataRoot, workspaceId, context.caller),
    signal: context.signal,
  });
  const sender = (context: AdmittedOperationContext) => ({
    actor: context.actorRef,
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
    'thread.archive': ({ workspaceId, threadId, requestId }, context) =>
      changeThread(historyOf(workspaceId, context), 'archive', {
        ...sender(context),
        threadId,
        requestId,
        status: 'archived',
      }),
    'thread.list': async (input, context) => ({
      items: await listThreads(historyOf(input.workspaceId, context)),
    }),
    'thread.read': (input, context) =>
      foundRecord(getThread(historyOf(input.workspaceId, context), input.threadId)),
    'thread.items': async (input, context) => {
      const scope = historyOf(input.workspaceId, context);
      const items = await foundRecord(listThreadItems(scope, input.threadId));
      const from = Number(input.cursor ?? '0');
      const page = items.slice(from, input.limit === undefined ? undefined : from + input.limit);
      const next = from + page.length;
      return { items: page, nextCursor: next < items.length ? String(next) : null };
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
          (await mayReadReference?.(item, { workspaceId, threadId, caller: context.caller })));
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
