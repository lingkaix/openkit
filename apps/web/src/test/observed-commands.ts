import { type ApiCallError, createCoreClient } from '@openkit/core-client';
import { PROTOCOL_VERSION } from '@openkit/protocol';
import type { QueryClient } from '@tanstack/react-query';
import { bindObservedCommands } from '../app/core-client';

/** Return a denial at the HTTP boundary so the real command observer sees the request. */
export function deniedCommands(
  queries: QueryClient,
  refusal: ApiCallError | Promise<ApiCallError>
) {
  return createCoreClient({
    baseUrl: location.origin,
    fetch: bindObservedCommands(async (url) => {
      if (String(url).endsWith('/api/meta'))
        return Response.json({
          protocolVersion: PROTOCOL_VERSION,
          capabilities: [],
          eventFamilies: [],
        });
      const { message, status, code, coreMessage, details } = await refusal;
      if (code && coreMessage !== undefined) {
        return Response.json(
          { protocolVersion: PROTOCOL_VERSION, code, message: coreMessage, details },
          { status }
        );
      }
      return new Response(message, { status });
    }, queries),
  }).operations;
}
