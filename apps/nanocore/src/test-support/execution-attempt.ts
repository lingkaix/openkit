import { once } from 'node:events';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';

import Database from 'better-sqlite3';
import {
  getOpenKitAccessTokenRecord,
  type InsertOpenKitAccessTokenRecordInput,
} from '../auth/access-token-store.js';
import {
  bindSchedulerExecutionAttemptSession,
  createSchedulerExecutionAttempt,
  finalizeSchedulerExecutionAttemptInput,
  readSchedulerRetirementSelection,
  recordSchedulerExecutionOperation,
  requireSchedulerExecutionAttempt,
} from '../runtime/execution-attempt-records.js';
import {
  type AdmittedNanoHostHarnessTurnLifecycle,
  acknowledgeNanoHostHarnessResult,
  type PreparedNanoHostHarnessOperation,
  type PrepareNanoHostHarnessOperationInput,
  prepareNanoHostHarnessOperation,
  queueNanoHostHarnessOperation,
} from '../runtime/nanohost-harness.js';
import {
  harnessSlotRequest,
  readNanoHostHarnessSlot,
} from '../runtime/nanohost-harness-records.js';
import { getWorkerStorageBinding } from '../runtime/worker-storage-binding-records.js';
import type { CoreSchedulerQueueEntry } from '../scheduler-records.js';
import { type CoreDb, openCoreDb, openWorkspaceDb, serverStoragePath } from '../storage/db.js';
import { requireNanoHostSnapshot } from '../storage/nanohost-observation.js';
import {
  currentAdmittedTestNanoHostOwner,
  readAdmittedTestNanoHost,
  readStoppedTestNanoHost,
} from './admitted-nanohost.js';

/**
 * Records the Core-owned preparation tuple for tests below the dispatcher.
 * The caller supplies an already-authorized admission and establishes any Native evidence separately.
 * @param coreDb Database owning the exact admission and attempt.
 * @param input Explicit product correlation and optional already-submitted operation.
 * @returns The prepared or submitted attempt, with no fabricated backend acceptance.
 */
export function recordTestExecutionAttempt(
  coreDb: CoreDb,
  input: {
    readonly entry: CoreSchedulerQueueEntry;
    readonly attemptId: string;
    readonly launchId: string;
    readonly inputRef: string;
    readonly bindingRef: string;
    /** Retained by callers that use the same fixture input to prepare Native placement. */
    readonly sessionCompatibilityKey?: string;
    readonly retirementSelection?: Parameters<
      typeof finalizeSchedulerExecutionAttemptInput
    >[1]['retirementSelection'];
    readonly now: () => string;
    readonly operationId?: string;
  }
) {
  const attempt = createSchedulerExecutionAttempt(coreDb, {
    entry: input.entry,
    attemptId: input.attemptId,
    preparationInput: { admission: input.entry },
    now: input.now,
  });
  bindSchedulerExecutionAttemptSession(coreDb, {
    attemptId: attempt.attemptId,
    launchId: input.launchId,
    now: input.now,
  });
  const prepared = finalizeSchedulerExecutionAttemptInput(coreDb, {
    attemptId: attempt.attemptId,
    inputRef: input.inputRef,
    bindingRef: input.bindingRef,
    ...(input.retirementSelection === undefined
      ? {}
      : { retirementSelection: input.retirementSelection }),
    now: input.now,
  });
  return input.operationId
    ? recordSchedulerExecutionOperation(coreDb, {
        attemptId: attempt.attemptId,
        operationId: input.operationId,
        submission: true,
        now: input.now,
      })
    : prepared;
}

/**
 * Prepares one Harness operation through the named paired Core/Native slot read.
 * Credential-generating test seams stay local to the caller and never cross the read boundary.
 * @param coreDb Actual Core owner used by the scenario.
 * @param input Explicit command input and optional credential draws.
 * @returns The pure preparation for the acknowledged slot.
 */
export async function prepareTestNanoHostHarnessOperation(
  coreDb: CoreDb,
  input: PrepareNanoHostHarnessOperationInput
): Promise<PreparedNanoHostHarnessOperation> {
  const request = harnessSlotRequest(input);
  const admitted = currentAdmittedTestNanoHostOwner(coreDb);
  const slot = admitted
    ? await requireNanoHostSnapshot(
        coreDb,
        'nanohost.core-harness-slot',
        [request],
        admitted.readSnapshot
      )
    : readNanoHostHarnessSlot(coreDb, { sqlite: coreDb.sqlite }, request);
  return prepareNanoHostHarnessOperation({ ...input, body: request.body }, slot);
}

/**
 * Prepares and queues real Core Harness state for owner-module tests only.
 * This helper supplies no native delivery authority or Workspace consumer acknowledgement.
 * @param coreDb Actual Core owner used by the scenario.
 * @param input Explicit command input and, when inspected separately, its exact prior preparation.
 * @returns The real queue owner's exact sequence.
 */
export async function queueTestPreparedHarnessOperation(
  coreDb: CoreDb,
  input: PrepareNanoHostHarnessOperationInput & {
    readonly prepared?: PreparedNanoHostHarnessOperation;
  },
  admitted?: AdmittedNanoHostHarnessTurnLifecycle
): Promise<number> {
  const prepared = input.prepared ?? (await prepareTestNanoHostHarnessOperation(coreDb, input));
  return await queueNanoHostHarnessOperation(coreDb, { ...input, prepared }, admitted);
}

/**
 * Models only an external Workspace consumer in a Core Harness owner-module test.
 * The actual Core owner validates and retains this opaque external acknowledgement.
 * This double proves no Workspace transaction, native clock or physical delivery.
 * @param coreDb Actual Core owner containing the exact receiver result.
 * @param input Explicit fixture namespace, binding, result selector and observation time.
 */
export async function acknowledgeTestExternalWorkspaceConsumer(
  coreDb: CoreDb,
  input: {
    readonly harnessInstanceId: string;
    readonly harnessBindingRef: string;
    readonly workspaceId: string;
    readonly turnId: string;
    readonly timestamp: string;
  },
  admitted?: AdmittedNanoHostHarnessTurnLifecycle
): Promise<void> {
  const inspect = (sqlite: CoreDb['sqlite']) =>
    sqlite
      .prepare(
        'SELECT result_json AS bytes FROM harness_instance_records WHERE harness_instance_id = ?'
      )
      .get(input.harnessInstanceId) as { bytes: string } | undefined;
  const row = admitted ? readAdmittedTestNanoHost(coreDb, inspect) : inspect(coreDb.sqlite);
  if (!row?.bytes)
    throw new Error('External consumer double requires the original retained result.');
  const result = JSON.parse(row.bytes) as Parameters<
    typeof acknowledgeNanoHostHarnessResult
  >[1]['result'];
  await acknowledgeNanoHostHarnessResult(
    coreDb,
    {
      result,
      harnessBindingRef: input.harnessBindingRef,
      timestamp: input.timestamp,
      consumerReceipt: JSON.stringify({
        workspaceId: input.workspaceId,
        turnId: input.turnId,
        executionId: `external-consumer-double:${result.operationId}`,
        stepId: `external-consumer-double:${result.sequence}`,
      }),
    },
    admitted
  );
}

/**
 * Changes one persisted B09 selection field, as an isolated selection-writer control.
 * A completed step is immutable, so the control lifts only its triggers around this one update.
 */
export function changeTestRetirementSelection(
  coreDb: CoreDb,
  attemptId: string,
  change: (selection: NonNullable<ReturnType<typeof readSchedulerRetirementSelection>>) => object
): void {
  const selection = readSchedulerRetirementSelection(coreDb, attemptId);
  if (!selection) throw new Error('The successor has no persisted retirement selection.');
  const triggers = coreDb.sqlite
    .prepare(
      `SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'control_execution_steps'`
    )
    .all() as Array<{ name: string; sql: string }>;
  const changed = coreDb.sqlite.transaction(() => {
    for (const { name } of triggers) coreDb.sqlite.exec(`DROP TRIGGER "${name}"`);
    const count = coreDb.sqlite
      .prepare(
        `UPDATE control_execution_steps
         SET invocation_json = json_set(invocation_json, '$.carriage.retirementSelection', json(?))
         WHERE execution_id = ? AND state = 'completed'
           AND json_extract(control_json, '$.kind') = 'resolve-setup'`
      )
      .run(JSON.stringify(change(selection)), `scheduler-lifecycle:${attemptId}`).changes;
    for (const { sql } of triggers) coreDb.sqlite.exec(sql);
    return count;
  })();
  if (changed !== 1) throw new Error('The retirement selection change did not apply once.');
}

/** Changes only the successor that the completed `successor` capture continuation names. */
export function relinkTestCaptureSuccessor(
  dataRoot: string,
  workspaceId: string,
  successorAttemptId: string
): number {
  const workspace = openWorkspaceDb(dataRoot, workspaceId);
  try {
    return workspace.sqlite
      .prepare(
        `UPDATE workspace_reconciliation_records
         SET payload_json = json_set(payload_json, '$.backendHandleSummary.successorAttemptId', ?)
         WHERE reconciliation_record_id LIKE 'wrr_capture_successor-%'`
      )
      .run(successorAttemptId).changes;
  } finally {
    workspace.sqlite.close();
  }
}

/** Closes the fixture Core handle so a later process can open the same root. */
export function closeFixtureCore(coreDb: CoreDb): void {
  coreDb.sqlite.close();
}

/**
 * Inserts one run-bound token through the access-token owner after the fixture worker has stopped.
 * The owner refuses a main-thread write, so the insert runs in a worker transaction.
 */
export async function insertRestartHoldRunToken(
  dataRoot: string,
  token: InsertOpenKitAccessTokenRecordInput
): Promise<void> {
  const worker = new Worker(
    `
      const { parentPort, workerData } = require('node:worker_threads');
      import(workerData.loader).then(async ({ register }) => {
        register();
        const { openCoreDb } = await import(workerData.dbUrl);
        const { insertOpenKitAccessTokenRecord } = await import(workerData.storeUrl);
        const db = openCoreDb(workerData.root);
        try {
          db.sqlite.transaction(() => {
            insertOpenKitAccessTokenRecord(db, workerData.token);
          })();
        } finally {
          db.sqlite.close();
        }
        parentPort.postMessage(null);
      }).catch((error) => { process.nextTick(() => { throw error; }); });
    `,
    {
      eval: true,
      workerData: {
        loader: pathToFileURL(createRequire(import.meta.url).resolve('tsx/esm/api')).href,
        dbUrl: new URL('../storage/db.ts', import.meta.url).href,
        storeUrl: new URL('../auth/access-token-store.ts', import.meta.url).href,
        root: dataRoot,
        token,
      },
    }
  );
  try {
    await Promise.race([
      once(worker, 'message'),
      once(worker, 'error').then(([error]) => {
        throw error;
      }),
    ]);
  } finally {
    await worker.terminate();
  }
}

/**
 * Reads the restart-hold facts through their owners and the persisted Sandbox and Harness tables.
 * The caller has stopped the fixture worker. A contract test does not open SQLite itself.
 */
export async function readRestartInterruptHoldFacts(input: {
  readonly dataRoot: string;
  readonly effectedAttemptId: string;
  readonly noEffectAttemptId: string;
  readonly tokenId: string;
  readonly storageRef: string;
}) {
  const coreDb = openCoreDb(input.dataRoot);
  try {
    const effected = requireSchedulerExecutionAttempt(coreDb, input.effectedAttemptId);
    const noEffect = requireSchedulerExecutionAttempt(coreDb, input.noEffectAttemptId);
    const token = getOpenKitAccessTokenRecord(coreDb, input.tokenId);
    if (!token) throw new Error('Restart-hold run token is missing.');
    const binding = await readStoppedTestNanoHost({ dataRoot: input.dataRoot }, (sqlite) =>
      getWorkerStorageBinding({ sqlite }, { storageRef: input.storageRef })
    );
    return {
      effected: {
        phase: effected.phase,
        terminalCause: effected.terminalCause,
        operationId: effected.operationId,
        bindingRef: effected.bindingRef,
      },
      noEffect: {
        phase: noEffect.phase,
        disposition: noEffect.disposition,
        operationId: noEffect.operationId,
        terminalCause: noEffect.terminalCause,
      },
      token: { status: token.status, revokedAt: token.revokedAt },
      binding: binding
        ? {
            state: binding.state,
            revision: binding.revision,
            attachmentGeneration: binding.attachmentGeneration,
          }
        : null,
      residents: countPersistedSandboxAndHarnessRows(input.dataRoot),
    };
  } finally {
    coreDb.sqlite.close();
  }
}

/** Counts persisted Sandbox and Harness rows. Boot must not create or rewrite them. */
function countPersistedSandboxAndHarnessRows(dataRoot: string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const owner of ['control-kernel', 'nanohost'] as const) {
    const path = serverStoragePath(dataRoot, owner);
    let sqlite: Database.Database;
    try {
      sqlite = new Database(path, { readonly: true, fileMustExist: true });
    } catch {
      continue;
    }
    try {
      const tables = sqlite
        .prepare(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND (name LIKE '%harness%' OR name LIKE '%sandbox%')`
        )
        .all() as { name: string }[];
      for (const { name } of tables) {
        const row = sqlite.prepare(`SELECT count(*) AS count FROM "${name}"`).get() as {
          count: number;
        };
        counts[`${owner}:${name}`] = row.count;
      }
    } finally {
      sqlite.close();
    }
  }
  return counts;
}
