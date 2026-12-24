import { TurnOutcomeStreamEventSchema } from '@openkit/protocol';
import type { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { asApiError, asOperationError } from './api-errors.js';
import type { AuthVariables } from './auth/middleware.js';
import { admitRequest, type OperationAdmissionOwner } from './operation-admission.js';
import { projectOperationError } from './operation-error.js';
import { requireRouteOn } from './route-exposure.js';
import { readViewerTurnOutcomes, watchWorkspaceTurnGrowth } from './runtime/work-lineage.js';
import type { StorageCaller } from './storage/storage-caller.js';

/**
 * Registers the authorized Workspace-scoped Turn-outcome SSE stream (`#644`).
 * Re-checks Workspace admission on connect and on every wakeup so revoked access
 * immediately closes the stream without emitting further notifications.
 */
export function registerTurnOutcomeRoutes(input: {
  readonly app: Hono<{ Variables: AuthVariables }>;
  readonly owner: OperationAdmissionOwner;
}): void {
  const { app, owner } = input;
  app.get('/api/workspaces/:workspaceId/turn-outcomes', async (c) => {
    const rawSince = c.req.query('since');
    let since: number | null = null;
    if (rawSince !== undefined) {
      const parsed = Number(rawSince);
      if (!Number.isInteger(parsed) || parsed < 0) {
        return asApiError('since must be a nonnegative integer', 'invalid_since', 400);
      }
      since = parsed;
    }

    const { workspaceId } = c.req.param();
    const actor = c.get('actor');
    const admit = <T>(use: (caller: StorageCaller) => Promise<T> | T): Promise<T> =>
      admitRequest(
        owner,
        actor,
        { workspaceId, policyOperation: 'thread.read', mutating: false },
        async (caller) => {
          await requireRouteOn(owner, 'GET /api/workspaces/:workspaceId/turn-outcomes');
          return use(caller);
        }
      );

    // Watch before the initial read so no completion falls between prime/replay and live events.
    const watch = watchWorkspaceTurnGrowth(owner.dataRoot);
    try {
      const initial = await admit((caller) =>
        readViewerTurnOutcomes(owner.dataRoot, { workspaceId, afterCursor: since }, caller)
      );

      return streamSSE(c, async (stream) => {
        let cursor = initial.cursor;
        let pending = initial.events;
        let hasMore = initial.hasMore;
        const sendPrimed = since === null || initial.cursor < since;
        stream.onAbort(watch.end);

        try {
          if (sendPrimed && !stream.aborted) {
            const primed = TurnOutcomeStreamEventSchema.parse({ type: 'primed', cursor });
            await stream.writeSSE({ data: JSON.stringify(primed) });
          }

          while (!stream.aborted) {
            if (pending.length > 0) {
              for (const event of pending) {
                if (stream.aborted) return;
                const validated = TurnOutcomeStreamEventSchema.parse(event);
                await stream.writeSSE({ data: JSON.stringify(validated) });
                if (event.cursor > cursor) cursor = event.cursor;
              }
              pending = [];
            }

            let reason: 'growth' | 'keepalive' | 'closed' = 'growth';
            if (!hasMore) {
              reason = await watch.wait();
              if (reason === 'closed' || stream.aborted) return;
            }

            // Re-admit on every batch, wakeup, and keepalive so revoked membership closes immediately.
            const next = await admit((caller) =>
              readViewerTurnOutcomes(owner.dataRoot, { workspaceId, afterCursor: cursor }, caller)
            );
            const reset = next.cursor < cursor;
            cursor = next.cursor;
            hasMore = next.hasMore;
            pending = next.events;
            if (reset && !stream.aborted) {
              const primed = TurnOutcomeStreamEventSchema.parse({ type: 'primed', cursor });
              await stream.writeSSE({ data: JSON.stringify(primed) });
            } else if (
              pending.length === 0 &&
              !hasMore &&
              reason === 'keepalive' &&
              !stream.aborted
            ) {
              await stream.write(': keepalive\n\n');
            }
          }
        } catch (error) {
          if (!projectOperationError(error)) {
            console.error('Workspace turn-outcome stream failed.', error);
          }
        } finally {
          watch.end();
        }
      });
    } catch (error) {
      watch.end();
      return asOperationError(error, projectOperationError(error), actor);
    }
  });
}
