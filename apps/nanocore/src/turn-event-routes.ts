import {
  type Item,
  ProductItemPreviewEventSchema,
  ProductSseEventEnvelopeSchema,
} from '@openkit/protocol';
import type { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { asApiError, asOperationError } from './api-errors.js';
import type { Actor } from './auth/identity.js';
import type { AuthVariables } from './auth/middleware.js';
import { previewUtf8 } from './bounded-read-text.js';
import { StoreRecordNotFoundError } from './lib/store-errors.js';
import { admitRequest, type OperationAdmissionOwner } from './operation-admission.js';
import { projectOperationError } from './operation-error.js';
import { requireRouteOn } from './route-exposure.js';
import type { RetainedTurnEvent } from './runtime/history-records.js';
import {
  getItem,
  getTurnEvents,
  getTurnMetadata,
  type HistoryScope,
  watchTurnEvents,
  workspaceHistory,
} from './runtime/work-history.js';
import type { StorageCaller } from './storage/storage-caller.js';
import { isThreadItemSourceType, itemBodyText } from './thread-item-body.js';
import { projectProductTurn } from './turn-error-presentation.js';

/** Larger event data goes out as a preview; the Item read gives the complete text. */
const PREVIEW_BYTES = 4096;

/** Where one stream reads, and for whom. */
export interface TurnStreamScope {
  readonly actor: Actor;
  readonly caller: StorageCaller;
  readonly workspaceId: string;
  readonly threadId: string;
}

/**
 * Tells whether the reader may see an Item that names another record, such as an Artifact.
 * Without this check the stream leaves such Items out.
 */
export type ReferenceAudience = (
  item: Item,
  scope: Omit<TurnStreamScope, 'actor'>
) => Promise<boolean>;

/** Registers the replay and live stream of one Turn's events. */
export function registerTurnEventRoutes(input: {
  readonly app: Hono<{ Variables: AuthVariables }>;
  readonly owner: OperationAdmissionOwner;
  readonly mayReadReference?: ReferenceAudience | undefined;
}): void {
  const { app, owner, mayReadReference } = input;
  app.get('/api/workspaces/:workspaceId/threads/:threadId/events', async (c) => {
    const turnId = c.req.query('turnId');
    if (!turnId) return asApiError('turnId is required', 'missing_turn_id', 400);
    const since = Number(c.req.query('since') ?? '0');
    if (!Number.isInteger(since) || since < 0)
      return asApiError('since must be a nonnegative integer', 'invalid_since', 400);

    const { workspaceId, threadId } = c.req.param();
    const actor = c.get('actor');
    const admit = <T>(use: (caller: StorageCaller) => Promise<T> | T): Promise<T> =>
      admitRequest(
        owner,
        actor,
        { workspaceId, threadId, policyOperation: 'thread.read', mutating: false },
        async (caller) => {
          await requireRouteOn(owner, 'GET /api/workspaces/:workspaceId/threads/:threadId/events');
          return use(caller);
        }
      );

    // Watch before the first read, so that no event falls between the past and the live ones.
    const watch = watchTurnEvents(owner.dataRoot, turnId);
    const read = (caller: StorageCaller, after: number) =>
      getTurnEvents(workspaceHistory(owner.dataRoot, workspaceId, caller), turnId, {
        after,
        withoutTurnItems: true,
      });
    try {
      const { turn, past } = await admit(async (caller) => {
        const turn = await getTurnMetadata(
          workspaceHistory(owner.dataRoot, workspaceId, caller),
          turnId
        );
        if (turn.threadId !== threadId)
          throw new StoreRecordNotFoundError(`Turn not found: ${turnId}`);
        return { turn, past: await read(caller, since) };
      });
      const first = past[0]?.sequence;
      if (since > 0 && first !== undefined && first > since + 1) {
        watch.end();
        return asApiError(
          'The requested turn event cursor is older than the retained stream window.',
          'core.stream.cursor_expired',
          410
        );
      }
      if (turn.completedAt && past.length === 0) {
        watch.end();
        return c.body(null, 204);
      }

      return streamSSE(c, async (stream) => {
        let last = since;
        let unsent: readonly RetainedTurnEvent[] | null = past;
        stream.onAbort(watch.end);
        try {
          while (!stream.aborted) {
            // One current check covers the events that it reads and sends, never later ones.
            const ended = await admit(async (caller) => {
              const scope: TurnStreamScope = { actor, caller, workspaceId, threadId };
              const history = workspaceHistory(owner.dataRoot, workspaceId, caller);
              const events = unsent ?? (await read(caller, last));
              unsent = null;
              for (const event of events) {
                if (stream.aborted) return true;
                last = event.sequence;
                const shown = await productEvent(history, scope, event, mayReadReference);
                if (shown) await stream.writeSSE({ data: JSON.stringify(shown) });
                if (event.event === 'turn.completed') return true;
              }
              return false;
            });
            if (ended) return;
            await watch.added();
          }
        } catch (error) {
          // The status is already sent. Closing tells the client to ask again and learn the reason.
          if (!projectOperationError(error)) console.error('Turn event stream failed.', error);
        } finally {
          watch.end();
        }
      });
    } catch (error) {
      watch.end();
      if (error instanceof StoreRecordNotFoundError)
        return asApiError('Turn not found.', 'not_found', 404);
      return asOperationError(error, projectOperationError(error), actor);
    }
  });
}

/** Projects one stored event for a person, or null when this reader must not see it. */
async function productEvent(
  history: HistoryScope,
  scope: TurnStreamScope,
  event: RetainedTurnEvent,
  mayReadReference: ReferenceAudience | undefined
): Promise<unknown> {
  const { data } = event;
  let outward: unknown = event;
  if (data.type === 'turn-updated' || data.type === 'turn-completed') {
    // The stream shows the Turn's state. A client reads Items from their own events.
    outward = {
      ...event,
      data: { ...data, turn: { ...projectProductTurn(data.turn), items: [] } },
    };
  } else if (
    data.type === 'item-created' ||
    data.type === 'item-completed' ||
    data.type === 'item-delta'
  ) {
    const large = Buffer.byteLength(JSON.stringify(data)) > PREVIEW_BYTES;
    if (data.type !== 'item-delta' || large || isThreadItemSourceType(data.itemType)) {
      const item = 'item' in data ? data.item : await getItem(history, data.itemId);
      if (isThreadItemSourceType(item.type) && !(await mayReadReference?.(item, scope)))
        return null;
      if (large) outward = { ...event, data: previewOf(item, scope) };
    }
  }
  const projected = ProductSseEventEnvelopeSchema.safeParse(outward);
  return projected.success ? projected.data : null;
}

function previewOf(item: Item, { workspaceId, threadId }: TurnStreamScope): unknown {
  const body = itemBodyText(item);
  const bytes = Buffer.from(body.text);
  const text = previewUtf8(bytes, body.side, PREVIEW_BYTES);
  return ProductItemPreviewEventSchema.parse({
    type: 'item-preview',
    itemId: item.id,
    itemType: item.type,
    preview: {
      text,
      field: body.field,
      side: body.side,
      sizeBytes: bytes.length,
      truncated: text !== body.text,
    },
    body: { workspaceId, threadId, turnId: item.turnId, itemId: item.id },
  });
}
