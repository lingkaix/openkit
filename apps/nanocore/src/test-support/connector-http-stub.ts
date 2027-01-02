import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { serve } from '@hono/node-server';
import { endsWhenItsCaseEnds } from './core-process.js';
import { localRouteEnv } from './mcp-action-fixture.js';

/**
 * Starts the outside service of an HTTP connector.
 *
 * Give `endpoint` to the connector and `env` to `startCore`: that Core reaches this service with its own
 * HTTP client. `answer` sees each request as the service receives it. Core waits until it returns.
 */
export async function startConnectorService(
  answer: (request: Request) => Response | Promise<Response>
) {
  /** Every request that reached the service, in order. */
  const received: Request[] = [];
  let http!: Server;
  await new Promise<void>((resolve) => {
    http = serve(
      {
        fetch: (request) => {
          received.push(request.clone());
          return answer(request);
        },
        hostname: '127.0.0.1',
        port: 0,
      },
      () => resolve()
    ) as Server;
  });
  const { port } = http.address() as AddressInfo;
  const endpoint = `https://connector-${randomUUID()}.test/api`;
  const close = async () => {
    if (!http.listening) return;
    const closed = new Promise<void>((resolve) => http.close(() => resolve()));
    http.closeAllConnections();
    await closed;
  };
  endsWhenItsCaseEnds('connector service', () => http.listening, close);
  return {
    endpoint,
    env: localRouteEnv([{ endpoint, url: `http://127.0.0.1:${port}/api` }]),
    received: received as readonly Request[],
    close,
  };
}
