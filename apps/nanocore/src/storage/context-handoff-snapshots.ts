import { OperationError } from '../operation-error.js';
import { getControlStoreWorkerClient } from './control-store-worker-client.js';

async function readBackendSessionSnapshot(dataRoot: string, attemptId: string) {
  const result = await getControlStoreWorkerClient().readNanoHostSnapshot(
    dataRoot,
    'nanohost.backend-session',
    { attemptId }
  );
  if (result.state !== 'ready')
    throw new OperationError(
      'operation_storage_unavailable',
      'NanoHost runtime storage is unavailable.',
      503
    );
  return result.value;
}

/** Resolved NanoHost backend-session handoff fact for one attempt. */
export type WorkerContextHandoffSession = Awaited<ReturnType<typeof readBackendSessionSnapshot>>;

/** Suspended step reader used inside `withWorkerContextHandoffs` generators. */
export type WorkerContextHandoffStepRead = (
  attemptId: string
) => Generator<void, WorkerContextHandoffSession, void>;

/** Synchronous single-use lookup over handoffs freshly observed by `withWorkerContextHandoffsAndReader`. */
export type RecordedWorkerContextHandoffRead = (attemptId: string) => WorkerContextHandoffSession;

/**
 * Suspend only at the selected strict handoff and record each observed session for an
 * immediately-following synchronous admission step in the same turn (no fallback on misses).
 */
export async function withWorkerContextHandoffsAndReader<T>(
  dataRoot: string,
  verify: (read: WorkerContextHandoffStepRead) => Generator<void, T, void>
): Promise<{
  readonly value: T;
  readonly readNativeBackendHandoff: RecordedWorkerContextHandoffRead;
}> {
  const observed = new Map<string, WorkerContextHandoffSession>();
  let pending: (() => Promise<void>) | undefined;
  const steps = verify(function* (attemptId) {
    let session: WorkerContextHandoffSession = null;
    pending = async () => {
      session = await readBackendSessionSnapshot(dataRoot, attemptId);
      observed.set(attemptId, session);
    };
    yield;
    return session;
  });
  let step = steps.next();
  while (!step.done) {
    if (pending) {
      const read = pending;
      pending = undefined;
      try {
        await read();
      } catch (error) {
        step = steps.throw(error);
        continue;
      }
    }
    step = steps.next();
  }
  return {
    value: step.value,
    readNativeBackendHandoff: (attemptId) => observed.get(attemptId) ?? null,
  };
}

/** Suspend only at the selected strict handoff. No Native read for an imported trace or an earlier refusal. */
export async function withWorkerContextHandoffs<T>(
  dataRoot: string,
  verify: (read: WorkerContextHandoffStepRead) => Generator<void, T, void>
): Promise<T> {
  return (await withWorkerContextHandoffsAndReader(dataRoot, verify)).value;
}

/**
 * Fetches off-Main NanoHost backend-session snapshots for a Workspace's referenced Turns without
 * running synchronous Main SQLite queries, returning an attempt-keyed lookup for the immediately
 * following synchronous admission step (no fallback on misses).
 */
export async function readWorkspaceTurnContextHandoffs(
  dataRoot: string,
  workspaceId: string,
  turnIds: readonly string[]
): Promise<RecordedWorkerContextHandoffRead | undefined> {
  const uniqueTurnIds = [...new Set(turnIds)];
  if (uniqueTurnIds.length === 0) return undefined;
  const result = await getControlStoreWorkerClient().readNanoHostSnapshot(
    dataRoot,
    'nanohost.workspace-turn-backend-sessions',
    { workspaceId, turnIds: uniqueTurnIds }
  );
  if (result.state !== 'ready') return undefined;
  const observed = new Map<string, WorkerContextHandoffSession>();
  for (const session of result.value) {
    observed.set(session.attemptId, session);
  }
  return (attemptId) => observed.get(attemptId) ?? null;
}
