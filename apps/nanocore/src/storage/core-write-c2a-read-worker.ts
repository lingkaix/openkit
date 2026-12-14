import { lstatSync } from 'node:fs';
import { isMainThread, parentPort } from 'node:worker_threads';
import type { OpeningGeneration, ReaderGeneration } from './core-write-lifecycle.js';
import type { CoreWriteOriginalKey, CoreWriteReadbackEvidence } from './core-write-original-key.js';
import type {
  AsyncReadResult,
  BoundedSnapshotReadRequest,
  CaptureGateReadRequest,
  CoreWriteReadQueryMap,
  CoreWriteReadQueryName,
} from './core-write-reads.js';
import {
  executeBoundedSnapshotRead,
  executeCaptureGateRead,
  executeProductReadback,
  type VerifiedReadOpening,
} from './nanohost-core-reads.js';

/** Maximum concurrent in-flight bounded reads tracked by one read worker before returning `reader-pool-exhausted`. */
export const CORE_WRITE_READ_WORKER_MAX_INFLIGHT = 64;

/** Private request messages accepted by the dedicated off-Main bounded snapshot read worker (W6). */
export type CoreWriteReadWorkerRequest =
  | {
      readonly kind: 'read-register-opening';
      readonly id: number;
      readonly opening: VerifiedReadOpening;
    }
  | {
      readonly kind: 'read-unregister-opening';
      readonly id: number;
      readonly databaseKey: string;
      readonly openingGeneration: OpeningGeneration;
    }
  | {
      readonly kind: 'read-snapshot';
      readonly id: number;
      readonly request: BoundedSnapshotReadRequest;
    }
  | {
      readonly kind: 'read-capture-gate';
      readonly id: number;
      readonly request: CaptureGateReadRequest;
    }
  | {
      readonly kind: 'read-product-readback';
      readonly id: number;
      readonly databaseKey: string;
      readonly fallbackPath?: string | undefined;
      readonly originalKey: CoreWriteOriginalKey;
      readonly inputDigest: string;
      readonly frozenCommand?: unknown;
      readonly expectedProductDigest?: string | undefined;
      readonly writerRealEndObserved?: boolean | undefined;
    }
  | {
      readonly kind: 'read-drain';
      readonly id: number;
      readonly databaseKey?: string | undefined;
    }
  | {
      readonly kind: 'read-shutdown';
      readonly id: number;
    };

/** Private reply messages emitted by the dedicated off-Main bounded snapshot read worker (W6). */
export type CoreWriteReadWorkerReply =
  | {
      readonly kind: 'read-register-opening-ok';
      readonly id: number;
      readonly databaseKey: string;
      readonly openingGeneration: OpeningGeneration;
    }
  | {
      readonly kind: 'read-unregister-opening-ok';
      readonly id: number;
      readonly databaseKey: string;
      readonly drainedReaderGeneration: ReaderGeneration;
    }
  | {
      readonly kind: 'read-snapshot-reply';
      readonly id: number;
      readonly result: AsyncReadResult<CoreWriteReadQueryMap[CoreWriteReadQueryName]['result']>;
    }
  | {
      readonly kind: 'read-capture-gate-reply';
      readonly id: number;
      readonly result: AsyncReadResult<CoreWriteReadQueryMap['nanohost.capture-gate']['result']>;
    }
  | {
      readonly kind: 'read-product-readback-reply';
      readonly id: number;
      readonly evidence: CoreWriteReadbackEvidence;
    }
  | {
      readonly kind: 'read-drain-ok';
      readonly id: number;
      readonly drainedReaderGeneration: ReaderGeneration;
    }
  | {
      readonly kind: 'read-shutdown-ok';
      readonly id: number;
    };

/**
 * Stateful in-worker dispatcher for bounded WAL snapshot reads.
 * Exported for unit testing and embedded inside the dedicated read worker entrypoint below.
 */
export function createCoreWriteReadWorkerState(
  maxInFlight: number = CORE_WRITE_READ_WORKER_MAX_INFLIGHT
) {
  const openings = new Map<string, VerifiedReadOpening>();
  let nextReaderGeneration = 0;
  let activeReads = 0;

  const allocateReaderGeneration = (): ReaderGeneration => {
    nextReaderGeneration += 1;
    return nextReaderGeneration as ReaderGeneration;
  };

  function handleMessage(message: CoreWriteReadWorkerRequest): CoreWriteReadWorkerReply {
    switch (message.kind) {
      case 'read-register-opening': {
        openings.set(message.opening.databaseKey, { ...message.opening, closing: false });
        return {
          kind: 'read-register-opening-ok',
          id: message.id,
          databaseKey: message.opening.databaseKey,
          openingGeneration: message.opening.openingGeneration,
        };
      }
      case 'read-unregister-opening': {
        const current = openings.get(message.databaseKey);
        if (current && current.openingGeneration === message.openingGeneration) {
          openings.delete(message.databaseKey);
        }
        return {
          kind: 'read-unregister-opening-ok',
          id: message.id,
          databaseKey: message.databaseKey,
          drainedReaderGeneration: nextReaderGeneration as ReaderGeneration,
        };
      }
      case 'read-snapshot': {
        if (activeReads >= maxInFlight) {
          return {
            kind: 'read-snapshot-reply',
            id: message.id,
            result: {
              state: 'unavailable',
              kind: 'reader-pool-exhausted',
              reason: `Bounded read worker exceeded max in-flight limit (${maxInFlight}).`,
            },
          };
        }
        const opening = openings.get(message.request.databaseKey);
        if (!opening) {
          return {
            kind: 'read-snapshot-reply',
            id: message.id,
            result: {
              state: 'unavailable',
              kind: 'not-open',
              reason: `Database opening ${message.request.databaseKey} is not registered on read worker.`,
            },
          };
        }
        activeReads += 1;
        const rg = allocateReaderGeneration();
        try {
          const result = executeBoundedSnapshotRead(opening, message.request, rg);
          return {
            kind: 'read-snapshot-reply',
            id: message.id,
            result,
          };
        } finally {
          activeReads -= 1;
        }
      }
      case 'read-capture-gate': {
        if (activeReads >= maxInFlight) {
          return {
            kind: 'read-capture-gate-reply',
            id: message.id,
            result: {
              state: 'unavailable',
              kind: 'reader-pool-exhausted',
              reason: `Bounded read worker exceeded max in-flight limit (${maxInFlight}).`,
            },
          };
        }
        const opening = openings.get(message.request.databaseKey);
        if (!opening) {
          return {
            kind: 'read-capture-gate-reply',
            id: message.id,
            result: {
              state: 'unavailable',
              kind: 'not-open',
              reason: `Database opening ${message.request.databaseKey} is not registered on read worker.`,
            },
          };
        }
        activeReads += 1;
        const rg = allocateReaderGeneration();
        try {
          const result = executeCaptureGateRead(opening, message.request, rg);
          return {
            kind: 'read-capture-gate-reply',
            id: message.id,
            result,
          };
        } finally {
          activeReads -= 1;
        }
      }
      case 'read-product-readback': {
        let opening = openings.get(message.databaseKey);
        if (!opening && message.fallbackPath) {
          const stat = lstatSync(message.fallbackPath, { bigint: true, throwIfNoEntry: false });
          if (stat?.isFile() && !stat.isSymbolicLink() && stat.nlink === 1n) {
            opening = {
              databaseKey: message.databaseKey,
              path: message.fallbackPath,
              identity: `${stat.dev}:${stat.ino}`,
              openingGeneration: 0 as OpeningGeneration,
            };
          }
        }
        if (!opening) {
          return {
            kind: 'read-product-readback-reply',
            id: message.id,
            evidence: {
              kind: 'still-unknown',
              originalKey: message.originalKey,
              reason: 'reattach-failed',
            },
          };
        }
        const rawEvidence = executeProductReadback(opening, {
          originalKey: message.originalKey,
          inputDigest: message.inputDigest,
          ...(message.frozenCommand !== undefined ? { frozenCommand: message.frozenCommand } : {}),
          ...(message.expectedProductDigest !== undefined
            ? { expectedProductDigest: message.expectedProductDigest }
            : {}),
          writerRealEndObserved: message.writerRealEndObserved ?? false,
        });
        const evidence: CoreWriteReadbackEvidence =
          rawEvidence.kind === 'committed'
            ? { ...rawEvidence, inputDigest: message.inputDigest }
            : rawEvidence;
        return {
          kind: 'read-product-readback-reply',
          id: message.id,
          evidence,
        };
      }
      case 'read-drain': {
        if (message.databaseKey !== undefined) {
          const existing = openings.get(message.databaseKey);
          if (existing) {
            openings.set(message.databaseKey, { ...existing, closing: true });
          }
        }
        return {
          kind: 'read-drain-ok',
          id: message.id,
          drainedReaderGeneration: nextReaderGeneration as ReaderGeneration,
        };
      }
      case 'read-shutdown': {
        openings.clear();
        return {
          kind: 'read-shutdown-ok',
          id: message.id,
        };
      }
    }
  }

  return {
    handleMessage,
    openings,
  };
}

// Run as dedicated off-Main read worker only when launched as a worker thread entrypoint.
if (!isMainThread && parentPort !== null) {
  const port = parentPort;
  const state = createCoreWriteReadWorkerState();
  port.on('message', (value: CoreWriteReadWorkerRequest) => {
    const reply = state.handleMessage(value);
    port.postMessage(reply);
    if (value.kind === 'read-shutdown') {
      port.close();
    }
  });
}
