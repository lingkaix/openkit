import { createChannelHost } from '@openkit/channels';
import { CHANNEL_FRAME_BYTES } from '@openkit/protocol/channel';
import type { ExtensionKeys } from '../auth/credential-operations.js';
import { OperationError } from '../operation-error.js';
import { isRouteOn, requireRouteOn } from '../route-exposure.js';
import { createChannelManagementModule } from './channel-management.js';
import type { CoreModule, CoreServices } from './core-module.js';

const route = 'POST /api/channels/program';

/** Read at most one byte past the limit. The worker gives the protocol error for an oversized frame. */
async function readFrame(request: Request, signal: AbortSignal) {
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const cancel = () => void reader.cancel().catch(() => undefined);
  signal.addEventListener('abort', cancel, { once: true });
  const frame = new Uint8Array(CHANNEL_FRAME_BYTES + 1);
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return frame.subarray(0, size);
      const part = value.subarray(0, frame.length - size);
      frame.set(part, size);
      size += part.length;
      if (size === frame.length) {
        cancel();
        return frame;
      }
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

/** One extension worker owns the records and sessions for both the App and the program address. */
export function createChannelsModule(
  services: CoreServices
): CoreModule & { readonly keys: ExtensionKeys } {
  const { admission, dataRoot, shutdown } = services;
  const host = createChannelHost(dataRoot, {
    reconcile: (): Promise<void> => management.reconcile(),
    allowed: async (connection): Promise<boolean> =>
      (await management.allowed(connection)) &&
      !shutdown.aborted &&
      (await isRouteOn(admission, route)),
  });
  const management = createChannelManagementModule(services, host.manage);
  return {
    ...management,
    stop: host.close,
    routes(app) {
      app.post('/api/channels/program', async (c) => {
        const request = c.req.raw;
        const key = /^Bearer +([^\s,]+)$/iu.exec(request.headers.get('authorization') ?? '')?.[1];
        if (!key) return c.body(null, 401);
        const signal = AbortSignal.any([request.signal, shutdown, AbortSignal.timeout(29_000)]);
        const stopped = Promise.withResolvers<Response>();
        const stop = () => stopped.resolve(new Response(null, { status: 503 }));
        signal.addEventListener('abort', stop, { once: true });
        const serve = async () => {
          signal.throwIfAborted();
          await requireRouteOn(admission, route);
          if (await host.authenticate(key)) {
            signal.throwIfAborted();
            const frame = await readFrame(request, signal);
            signal.throwIfAborted();
            // The worker checks the key and holder again after the body read, and before release.
            const answer = await host.request(key, frame, signal);
            if (answer) return c.json(answer);
          }
          // A switch that closed during a wait did not end the key.
          await requireRouteOn(admission, route);
          return c.body(null, 401);
        };
        try {
          return await Promise.race([serve(), stopped.promise]);
        } catch (error) {
          if (error instanceof OperationError) throw error;
          // An unavailable worker cannot establish that a key has ended.
          return c.body(null, 503);
        } finally {
          signal.removeEventListener('abort', stop);
        }
      });
    },
  };
}
