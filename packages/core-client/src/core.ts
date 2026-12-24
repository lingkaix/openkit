import type { OperationOutput } from '@openkit/app-api-schemas';
import {
  MetaResponseSchema,
  type ProductTurnSchema,
  type ThreadSchema,
  type WorkspaceRecordSchema,
} from '@openkit/protocol';
import type { z } from 'zod';
import {
  type SseEventEnvelope,
  subscribeTurnEvents,
  subscribeWorkspaceTurnOutcomes,
  type TurnOutcomeStreamEvent,
} from './events.js';
import type { EventSourceConstructor } from './sse.js';
import type { ClientTransport } from './transport.js';

/** Metadata response used for discovery and capability flags. */
export type MetaResponse = z.infer<typeof MetaResponseSchema>;
/** Workspace record returned by the definition-derived read. */
export type WorkspaceRecord = z.infer<typeof WorkspaceRecordSchema>;
/** Thread record. */
export type Thread = z.infer<typeof ThreadSchema>;
/** Turn record. */
export type Turn = z.infer<typeof ProductTurnSchema>;
/** Definition-derived Artifact inventory result. */
export type ListArtifactsResponse = OperationOutput<'artifact.list'>;
/** Definition-derived exact Artifact read result. */
export type GetArtifactResponse = OperationOutput<'artifact.read'>;
/** Exact Artifact record projected by its definition-derived read. */
export type Artifact = GetArtifactResponse;
/** Core metadata and Thread SSE projection client. */
export interface CoreProjectionClient {
  /** Reads server metadata and protocol capability flags. */
  meta(): Promise<MetaResponse>;
  /** Subscribes to one validated turn event stream. */
  subscribeTurnEvents(options: {
    workspaceId: string;
    threadId: string;
    turnId: string;
    since?: number;
  }): AsyncIterable<SseEventEnvelope>;
  /** Subscribes to authorized Turn outcomes (failed and completed) for one Workspace. */
  subscribeWorkspaceTurnOutcomes(options: {
    workspaceId: string;
    since?: number;
    signal?: AbortSignal;
  }): AsyncIterable<TurnOutcomeStreamEvent>;
}

/** Creates the Core metadata and Thread SSE projection client. */
export function createCoreProjectionClient(
  transport: ClientTransport,
  eventSource?: EventSourceConstructor
): CoreProjectionClient {
  return {
    meta: () => transport.getJson('/api/meta', MetaResponseSchema),
    subscribeTurnEvents: (subscribeOptions) =>
      subscribeTurnEvents({
        ...subscribeOptions,
        baseUrl: transport.baseUrl,
        ...(transport.headers === undefined ? {} : { headers: transport.headers }),
        ...(eventSource === undefined ? { fetch: transport.fetch } : { eventSource }),
      }),
    subscribeWorkspaceTurnOutcomes: (subscribeOptions) =>
      subscribeWorkspaceTurnOutcomes({
        ...subscribeOptions,
        baseUrl: transport.baseUrl,
        ...(transport.headers === undefined ? {} : { headers: transport.headers }),
        fetch: transport.fetch,
      }),
  };
}
