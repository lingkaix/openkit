import type { Http2ServerResponse } from 'node:http2';
import { RESPONSE_ALREADY_SENT } from '@hono/node-server/utils/response';
import { expect, it, vi } from 'vitest';
import {
  type AdmittedNanoHostTransportStorage,
  NanoHostClassifiedWriteError,
} from '../storage/nanohost-transport-owner.js';
import { projectClassifiedRouteError } from './nanohost-session-dispatch.js';

// Contract: projectClassifiedRouteError never sends a late status (route no-late-status rule) and
// answers an unknown outcome only after its original-key readback (W8).

it('a stream that closes during the readback gets no late status', async () => {
  const stream = { closed: false, destroyed: false, close: vi.fn() };
  const outgoing = {
    headersSent: false,
    destroyed: false,
    stream,
  } as unknown as Http2ServerResponse;
  const readbackByOriginalKey = vi.fn(async () => {
    stream.closed = true;
    return { kind: 'still-unknown' as const, reason: 'worker-alive' as const };
  });
  const storage = {
    v2: {
      client: { reconciler: { readbackByOriginalKey } },
      coreOpening: { databaseKey: 'core:test' },
    },
  } as unknown as AdmittedNanoHostTransportStorage;
  const error = new NanoHostClassifiedWriteError({
    outcomeClass: 'unknown',
    reason: 'lost-ack',
    originalKey: { kind: 'host-desired-object', scope: 'target-1', key: 'b'.repeat(64) },
    stages: [],
    productWritten: 'unknown',
    auditWritten: 'unknown',
  });

  const response = await projectClassifiedRouteError('objects-exchange', error, outgoing, storage);

  expect(readbackByOriginalKey).toHaveBeenCalledOnce();
  expect(response).toBe(RESPONSE_ALREADY_SENT);
});
