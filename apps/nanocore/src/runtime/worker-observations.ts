import type { WorkerCanonicalEventRecord } from '@openkit/worker-protocol';
import {
  type ObservationIntake,
  recordObservationContent,
  recordTurnObservations,
} from './turn-observations.js';
import type { HistoryScope } from './work-history.js';
import { createSecretCheck } from './worker-file-secrets.js';

type WorkerEvent = WorkerCanonicalEventRecord['event'];
/** What a Worker reports about its native runtime, and the content that belongs to it. */
export type WorkerObservationEvent = Extract<
  WorkerEvent,
  { readonly type: 'observation.recorded' | 'observation.content.chunk' }
>;

export function isWorkerObservation(event: WorkerEvent): event is WorkerObservationEvent {
  return event.type === 'observation.recorded' || event.type === 'observation.content.chunk';
}

/** Keeps the observations of one running Worker with its Turn. The Worker may forget them after that. */
export type WorkerObservationKeeper = (event: WorkerObservationEvent) => Promise<ObservationIntake>;

/**
 * Creates the keeper of one Worker. `secrets` are the credentials that this Worker holds. Content
 * with one of them is not kept, also not in part, and a gap says so.
 */
export function createWorkerObservationKeeper(
  history: HistoryScope,
  turnId: string,
  secrets: readonly string[]
): WorkerObservationKeeper {
  // A Worker sends the content of one observation in order and finishes it before the next.
  let content: {
    readonly id: string;
    readonly check: ReturnType<typeof createSecretCheck>;
  } | null = null;
  return async ({ type, data }) => {
    const id = `worker:${data.observationId}`;
    if (type === 'observation.recorded')
      return recordTurnObservations(history, turnId, [
        {
          id,
          type: 'runtime.observed',
          ts: data.observedAt,
          obs: 'worker-shim',
          // The content that the Worker announced earlier and does not send.
          ...('expectedObservationId' in data.content && data.content.expectedObservationId
            ? { parent: `worker:${data.content.expectedObservationId}` }
            : {}),
          payload: { ...data },
        },
      ]);
    if (content?.id !== id) content = { id, check: createSecretCheck(secrets) };
    let isWithheld = false;
    try {
      content.check(Buffer.from(data.data, 'base64'));
    } catch {
      isWithheld = true;
    }
    return recordObservationContent(history, turnId, {
      observationId: id,
      index: data.chunkIndex,
      byteOffset: data.byteOffset,
      data: isWithheld ? null : data.data,
    });
  };
}
