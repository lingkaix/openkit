/**
 * Shared steps of a Task case on the Turn seam: the Task accepted through `task.start`, the Worker's final status
 * as the outside Worker reports it.
 */
import { createHash, randomUUID } from 'node:crypto';
import { buildWorkerCanonicalTerminalEventRecord } from '@openkit/worker-protocol';
import {
  createTestTaskThread,
  runTestSandboxTurn,
  settledTestTurn,
  TEST_WORKER_IMAGE,
  type TestSandboxScript,
  type TestSandboxTurn,
  type TestTaskApp,
} from './native-turn.js';
import { invoke } from './operation-request.js';

/** The terminal data a Worker reports with its final status. */
export interface TestFinalStatus {
  readonly status:
    | 'blocked'
    | 'cancelled'
    | 'completed'
    | 'degraded'
    | 'failed'
    | 'interrupted'
    | 'lost';
  readonly stopReason: string;
  readonly diagnostics?: Record<string, string>;
  readonly evidenceManifestDigests?: Record<string, string>;
}

/** The Worker's terminal transcript record for one final status. */
function terminalTranscript(turn: TestSandboxTurn, data: TestFinalStatus): Buffer {
  const record = buildWorkerCanonicalTerminalEventRecord({
    lineage: turn.lineage as never,
    sequence: 1,
    data: { evidenceManifestDigests: {}, ...data },
  });
  return Buffer.from(`${JSON.stringify(record)}\n`);
}

/**
 * Posts one Worker-control request as the Worker does and returns what Core answered. The `final_status`
 * request carries the lineage the Host imported with the Turn's package.
 */
async function reportFinalStatus(
  turn: TestSandboxTurn,
  data: TestFinalStatus,
  sequence = 1
): Promise<{ status: number; body: string }> {
  return turn.workerControl('/worker-control/final-status', {
    body: { evidenceManifestDigests: {}, ...data },
    lineage: turn.lineage,
    operation: 'final_status',
    schemaVersion: 2,
    sequence,
  });
}

/** A starting heartbeat as the Worker sends it. */
async function reportStarting(turn: TestSandboxTurn): Promise<{ status: number; body: string }> {
  return turn.workerControl('/worker-control/heartbeat', {
    body: {
      message: null,
      processKeyHash: createHash('sha256').update('test-worker').digest('base64url'),
      status: 'starting',
    },
    lineage: turn.lineage,
    operation: 'heartbeat',
    schemaVersion: 2,
    sequence: 0,
  });
}

/** The script of a Worker that starts and then reports exactly `data` as its final status. */
export function finalStatusScript(
  data: TestFinalStatus,
  more: Partial<TestSandboxScript> = {}
): TestSandboxScript {
  return {
    image: TEST_WORKER_IMAGE,
    worker: async (turn) => {
      const starting = await reportStarting(turn);
      if (starting.status !== 200) throw new Error(`Worker heartbeat refused ${starting.status}`);
      const final = await reportFinalStatus(turn, data);
      if (final.status !== 200)
        throw new Error(`Worker final status refused ${final.status}: ${final.body}`);
    },
    exportBytes: (path, turn) =>
      !path.endsWith('events.jsonl') || !turn ? Buffer.alloc(0) : terminalTranscript(turn, data),
    ...more,
  };
}

/** What a case chooses about the Task it starts. */
export interface TestTaskRequest {
  readonly input?: string;
  readonly requestId?: string;
  readonly ids?: { readonly workspaceId: string; readonly threadId: string };
  readonly agentId?: string;
}

/**
 * Accepts one Task, plays the outside Host and Worker with `script` until the Sandbox is absent, and returns
 * the settled Turn together with what the Host retained.
 */
export async function runTask(
  fixture: TestTaskApp,
  script: TestSandboxScript,
  request: TestTaskRequest = {}
) {
  const ids = request.ids ?? (await createTestTaskThread(fixture));
  const requestId = request.requestId ?? randomUUID();
  const accepted = invoke(fixture.app, 'task.start', {
    ...ids,
    requestId,
    input: request.input ?? 'Run one bounded Task.',
    ...(request.agentId ? { agentId: request.agentId } : {}),
  });
  const sandbox = await runTestSandboxTurn(fixture.host, script);
  const started = await accepted;
  const turnIds = { ...ids, turnId: started.turn.id };
  const turn = await settledTestTurn(fixture, turnIds);
  return { ids: turnIds, requestId, started, sandbox, turn };
}
