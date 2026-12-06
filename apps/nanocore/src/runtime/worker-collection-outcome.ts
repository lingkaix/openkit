import { canonicalJsonText } from '@openkit/protocol';
import { z } from 'zod';
import { commandInputHash } from '../storage/control-store-input.js';
import type { ExecutionStepRef } from './execution-step-journal.js';

export const workerCollectionLossKind = 'output-not-collected-sandbox-cleaned-first' as const;
export const workerCollectionOperations = [
  'worker.collect.publication',
  'worker.collect.transcript',
  'worker.collect.capture',
] as const;
const lossSchema = z.strictObject({
  kind: z.literal(workerCollectionLossKind),
  operation: z.enum(workerCollectionOperations),
  fenceRef: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  coverDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
});
export type WorkerCollectionLoss = z.output<typeof lossSchema>;
export type WorkerCollectionOperation = WorkerCollectionLoss['operation'];

export function workerCollectionLossStepId(
  retirementRef: ExecutionStepRef,
  operation: WorkerCollectionOperation
): string {
  return `${workerCollectionLossKind}:${commandInputHash({ retirementRef, operation }).slice(7)}`;
}

export function encodeWorkerCollectionLoss(value: WorkerCollectionLoss): string {
  return `${workerCollectionLossKind}:${canonicalJsonText(lossSchema.parse(value))}`;
}

/** Only a local loss proof has this projection. It never asserts bytes or a collect result. */
export function readWorkerCollectionLoss(refs: readonly string[]): WorkerCollectionLoss | null {
  const prefix = `${workerCollectionLossKind}:`;
  if (refs.length !== 1 || !refs[0]!.startsWith(prefix)) return null;
  try {
    const loss = lossSchema.parse(JSON.parse(refs[0]!.slice(prefix.length)));
    return encodeWorkerCollectionLoss(loss) === refs[0] ? loss : null;
  } catch {
    return null;
  }
}
