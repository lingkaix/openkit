import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeRetainedV1 } from '@openkit/protocol';
import { describe, expect, it } from 'vitest';
import {
  listWorkspaceCapabilityCalls,
  listWorkspaceUsageRecords,
} from '../capability/usage-ledger.js';
import { commandRequestKey } from '../storage/command-request-records.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { openWorkspaceDb, type WorkspaceDb } from '../storage/db.js';
import { applyScopedMigrations } from '../storage/migrate.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { closeTestCoreDb, openTestNativeWorkspace } from '../test-support/store.js';
import {
  listWorkspaceRuntimeEvidence,
  recordWorkerBackendTeardownEvidence,
} from './runtime-evidence.js';
import {
  createWorkerCheckpointEvidenceDiagnostics,
  getWorkerCheckpoint,
  parseWorkerCheckpointContextAssembly,
  updateWorkerCheckpoint,
  updateWorkerCheckpointInDb,
  upsertWorkerCheckpoint,
} from './worker-checkpoints.js';
import { WORKER_TURN_STAGES } from './worker-stage.js';

/**
 * Opens a migrated workspace database for worker checkpoint tests.
 *
 * @returns Migrated workspace database handle with its existing native scope open.
 */
async function createWorkspaceDb(): Promise<WorkspaceDb> {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-worker-checkpoints-'));
  const workspaceDb = openWorkspaceDb(dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
  applyScopedMigrations(workspaceDb);
  await openTestNativeWorkspace(workspaceDb);
  return workspaceDb;
}

/** Seeds the sealed direct-task Turn and its one task.start receipt. This is not checkpoint evidence. */
function seedDirectTaskCloseout(
  workspaceDb: WorkspaceDb,
  input: {
    readonly threadId: string;
    readonly turnId: string;
    readonly actorId: string;
    readonly requestId: string;
    readonly inputHash: string;
    readonly startedAt: string;
    readonly completedAt: string;
    readonly expiresAt: string;
  }
): void {
  workspaceDb.sqlite
    .prepare(
      `INSERT OR IGNORE INTO control_workspaces (id, schema_version, revision, record_json)
       VALUES (?, 1, 1, '{}')`
    )
    .run(workspaceDb.workspaceId);
  workspaceDb.sqlite
    .prepare(
      `INSERT INTO control_threads (id, workspace_id, status, schema_version, revision, record_json)
       VALUES (?, ?, 'active', 1, 1, '{}')`
    )
    .run(input.threadId, workspaceDb.workspaceId);
  const record = writeRetainedV1({
    id: input.turnId,
    owner: { kind: 'workspace' as const, workspaceId: workspaceDb.workspaceId },
    threadId: input.threadId,
    triggerActor: { kind: 'user' as const, id: input.actorId },
    error: null,
    startedAt: input.startedAt,
    completedAt: input.completedAt,
    durationMs: null,
    status: 'completed' as const,
    configVersion: null,
  });
  workspaceDb.sqlite
    .prepare(
      `INSERT INTO control_turns (
         id, thread_id, agent_session_id, status, schema_version, revision, record_json
       ) VALUES (?, ?, NULL, 'completed', 1, 1, ?)`
    )
    .run(input.turnId, input.threadId, JSON.stringify(record));
  const scope = {
    actorId: input.actorId,
    workspaceId: workspaceDb.workspaceId,
    threadId: input.threadId,
  };
  workspaceDb.sqlite
    .prepare(
      `INSERT INTO idempotency_requests (
         schema_version, request_key, command_name, request_id, scope_json, input_hash,
         response_kind, response_id, response_json, created_at, expires_at
       ) VALUES (1, ?, 'task.start', ?, ?, ?, 'turn', ?, NULL, ?, ?)`
    )
    .run(
      commandRequestKey('task.start', input.requestId, scope),
      input.requestId,
      JSON.stringify(scope),
      input.inputHash,
      input.turnId,
      input.startedAt,
      input.expiresAt
    );
}

function deleteWorkerCheckpointRow(
  workspaceDb: WorkspaceDb,
  threadId: string,
  turnId: string
): void {
  const deleted = workspaceDb.sqlite
    .prepare(
      `DELETE FROM worker_turn_checkpoints
       WHERE workspace_id = ? AND thread_id = ? AND turn_id = ?`
    )
    .run(workspaceDb.workspaceId, threadId, turnId);
  if (deleted.changes !== 1) throw new Error('Expected one checkpoint row to delete.');
}

describe('worker checkpoint storage', () => {
  it('owns exactly the accepted worker checkpoint stages', () => {
    expect(WORKER_TURN_STAGES).toEqual([
      'preparing',
      'running_worker',
      'completed',
      'failed',
      'aborted',
    ]);
  });

  it('refuses the retired waiting checkpoint stage at the input boundary without a write', async () => {
    const workspaceDb = await createWorkspaceDb();
    const scope = {
      workspaceId: workspaceDb.workspaceId,
      threadId: testEntityId('th', 'retired-stage'),
      turnId: testEntityId('tu', 'retired-stage'),
    };

    try {
      await expect(
        upsertWorkerCheckpoint(workspaceDb, {
          ...scope,
          requestId: 'req_retired_stage',
          requestInputHash: 'sha256:retired_stage',
          stage: 'waiting_for_user' as never,
          iteration: 0,
        })
      ).rejects.toThrow('Invalid option: expected one of');
      expect(
        getWorkerCheckpoint(workspaceDb, scope.workspaceId, scope.threadId, scope.turnId)
      ).toBeNull();
    } finally {
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(workspaceDb);
    }
  });

  it('preserves the exact terminal checkpoint and refuses contradictory promotions', async () => {
    const workspaceDb = await createWorkspaceDb();
    const scope = {
      workspaceId: workspaceDb.workspaceId,
      threadId: testEntityId('th', 'terminal-checkpoint'),
      turnId: testEntityId('tu', 'terminal-checkpoint'),
    };
    const promotion = {
      ...scope,
      authorityActor: { kind: 'user', id: testEntityId('usr', 'terminal-checkpoint') },
      stage: 'completed',
      stopReason: 'completed',
      diagnosticsSummary: createWorkerCheckpointEvidenceDiagnostics({
        itemIds: [testEntityId('it', 'terminal-checkpoint-evidence')],
        artifactIds: [],
      }),
    } as const;

    try {
      await upsertWorkerCheckpoint(workspaceDb, {
        ...scope,
        requestId: 'req_exact_terminal_checkpoint',
        requestInputHash: 'sha256:exact_terminal_checkpoint',
        stage: 'running_worker',
        iteration: 0,
        workerSessionId: testEntityId('as', 'terminal-checkpoint'),
        contextDigest: 'sha256:original-context',
        now: () => '2026-05-31T00:00:00.000Z',
      });
      const terminal = await updateWorkerCheckpoint(workspaceDb, {
        ...promotion,
        now: () => '2026-05-31T00:10:00.000Z',
      });
      const repeat = { ...promotion, now: () => '2026-05-31T00:11:00.000Z' };
      await expect(updateWorkerCheckpoint(workspaceDb, repeat)).resolves.toEqual(terminal);

      for (const changed of [
        { stage: 'running_worker' },
        { stage: 'failed', stopReason: 'error' },
        { stopReason: 'length' },
        { iteration: 1 },
        { workerSessionId: testEntityId('as', 'contradictory-session') },
        { contextDigest: 'sha256:contradictory-context' },
        { diagnosticsSummary: null },
      ] as const) {
        await expect(
          updateWorkerCheckpoint(workspaceDb, { ...repeat, ...changed })
        ).rejects.toMatchObject({
          code: 'precondition',
          commit: 'not-committed',
        });
        expect(
          getWorkerCheckpoint(workspaceDb, scope.workspaceId, scope.threadId, scope.turnId)
        ).toEqual(terminal);
      }
    } finally {
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(workspaceDb);
    }
  });

  it('creates compact evidence diagnostics for checkpoint summaries', () => {
    expect(createWorkerCheckpointEvidenceDiagnostics({ itemIds: [], artifactIds: [] })).toBeNull();
    expect(
      createWorkerCheckpointEvidenceDiagnostics({
        itemIds: ['it_00000000-0000-7a37-91be-d019992bbed5'],
        artifactIds: ['ar_00000000-0000-75c1-916e-15c1a3a00e41'],
      })
    ).toBe(
      '{"itemIds":["it_00000000-0000-7a37-91be-d019992bbed5"],"artifactIds":["ar_00000000-0000-75c1-916e-15c1a3a00e41"]}'
    );
    expect(
      createWorkerCheckpointEvidenceDiagnostics(
        { itemIds: ['it_00000000-0000-7c48-be23-62b666211f68'], artifactIds: [] },
        null,
        'Worker process exited with code 1.'
      )
    ).toBe(
      '{"itemIds":["it_00000000-0000-7c48-be23-62b666211f68"],"artifactIds":[],"failureSummary":"Worker process exited with code 1."}'
    );
  });

  it('stores only the closed checkpoint context fields', async () => {
    const workspaceDb = await createWorkspaceDb();

    try {
      const checkpoint = await upsertWorkerCheckpoint(workspaceDb, {
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: 'th_00000000-0000-7000-8000-000000000001',
        turnId: 'tu_00000000-0000-739f-8055-882b863ee48c',
        requestId: 'req_closed_context',
        requestInputHash: 'sha256:closed_context',
        stage: 'running_worker',
        iteration: 1,
        diagnosticsSummary: JSON.stringify({
          itemIds: ['it_00000000-0000-7c83-8648-2137d67bcf8e'],
          artifactIds: [],
          contextAssembly: {
            contextDigest: 'sha256:context',
            contextRefs: [
              {
                kind: 'workspace',
                id: 'ws_00000000-0000-7000-8000-000000000001',
                authorization: 'Bearer live_secret',
              },
            ],
            knowledgeSelectionInput: null,
            nativeThreadId: 'native_secret',
          },
        }),
        now: () => '2026-05-31T00:00:00.000Z',
      });

      expect(checkpoint.diagnosticsSummary).toBe(
        '{"itemIds":["it_00000000-0000-7c83-8648-2137d67bcf8e"],"artifactIds":[],"contextAssembly":{"contextDigest":"sha256:context","contextRefs":[{"kind":"workspace","id":"ws_00000000-0000-7000-8000-000000000001"}],"knowledgeSelectionInput":null}}'
      );
      expect(checkpoint.diagnosticsSummary).not.toContain('live_secret');
      expect(checkpoint.diagnosticsSummary).not.toContain('native_secret');
    } finally {
      await shutdownControlStoreWorkerClient();
      workspaceDb.sqlite.close();
    }
  });

  it('reads, rewrites and reopens annotated checkpoint selection summaries', async () => {
    const workspaceDb = await createWorkspaceDb();
    try {
      const diagnostics = JSON.stringify({
        annotation: 'outer',
        contextAssembly: {
          contextDigest: 'sha256:context',
          annotation: 'assembly',
          contextRefs: [
            {
              kind: 'workspace',
              id: 'ws_00000000-0000-7000-8000-000000000001',
              annotation: 'reference',
            },
          ],
          knowledgeSelectionInput: {
            retrievalTraceRef: {
              scopeId:
                'retrieval-trace/turn/ws_00000000-0000-7000-8000-000000000001/th_00000000-0000-7000-8000-000000000001/tu_00000000-0000-76bf-b9f7-48f0f8d2d3ce',
              objectId: 'krt_00000000-0000-780e-b78f-51422afca1e9',
              annotation: 'qualified reference',
            },
            annotation: 'selection',
          },
        },
      });
      const expected = {
        contextDigest: 'sha256:context',
        contextRefs: [{ kind: 'workspace', id: 'ws_00000000-0000-7000-8000-000000000001' }],
        knowledgeSelectionInput: {
          retrievalTraceRef: {
            scopeId:
              'retrieval-trace/turn/ws_00000000-0000-7000-8000-000000000001/th_00000000-0000-7000-8000-000000000001/tu_00000000-0000-76bf-b9f7-48f0f8d2d3ce',
            objectId: 'krt_00000000-0000-780e-b78f-51422afca1e9',
          },
        },
      };
      expect(parseWorkerCheckpointContextAssembly(diagnostics)).toEqual(expected);
      expect(
        parseWorkerCheckpointContextAssembly(
          JSON.stringify({
            contextAssembly: {
              contextDigest: 'sha256:context',
              contextRefs: [],
              knowledgeSelectionInput: {
                retrievalTraceId: 'krt_00000000-0000-780e-b78f-51422afca1e9',
              },
            },
          })
        )
      ).toBeNull();
      const checkpoint = await upsertWorkerCheckpoint(workspaceDb, {
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: 'th_00000000-0000-7000-8000-000000000001',
        turnId: 'tu_00000000-0000-74a3-a7a1-0220eb37b036',
        requestId: 'req_extended',
        requestInputHash: 'sha256:extended',
        stage: 'running_worker',
        iteration: 1,
        diagnosticsSummary: diagnostics,
      });
      expect(parseWorkerCheckpointContextAssembly(checkpoint.diagnosticsSummary)).toEqual(expected);
      const reopened = openWorkspaceDb(workspaceDb.dataRoot, workspaceDb.workspaceId);
      try {
        expect(
          parseWorkerCheckpointContextAssembly(
            getWorkerCheckpoint(
              reopened,
              'ws_00000000-0000-7000-8000-000000000001',
              'th_00000000-0000-7000-8000-000000000001',
              'tu_00000000-0000-74a3-a7a1-0220eb37b036'
            )!.diagnosticsSummary
          )
        ).toEqual(expected);
      } finally {
        await shutdownControlStoreWorkerClient();
        reopened.sqlite.close();
      }
    } finally {
      await shutdownControlStoreWorkerClient();
      workspaceDb.sqlite.close();
    }
  });

  it('creates and reads request-bound worker checkpoints without replay instructions', async () => {
    const workspaceDb = await createWorkspaceDb();

    try {
      const checkpoint = await upsertWorkerCheckpoint(workspaceDb, {
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: 'th_00000000-0000-7000-8000-000000000001',
        turnId: 'tu_00000000-0000-77e3-bfde-66477d556f64',
        goalId: 'goal_demo',
        taskId: 'task_demo',
        requestId: 'req_worker_demo',
        requestInputHash: 'sha256:worker_demo',
        stage: 'running_worker',
        iteration: 2,
        workerSessionId: 'session_demo',
        contextDigest: 'ctxpkg_sha256_abc',
        stopReason: null,
        diagnosticsSummary: 'worker is running',
        now: () => '2026-05-31T00:00:00.000Z',
      });

      expect(checkpoint).toMatchObject({
        checkpointId:
          'ws_00000000-0000-7000-8000-000000000001:th_00000000-0000-7000-8000-000000000001:tu_00000000-0000-77e3-bfde-66477d556f64',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: 'th_00000000-0000-7000-8000-000000000001',
        turnId: 'tu_00000000-0000-77e3-bfde-66477d556f64',
        goalId: 'goal_demo',
        taskId: 'task_demo',
        requestId: 'req_worker_demo',
        requestInputHash: 'sha256:worker_demo',
        stage: 'running_worker',
        iteration: 2,
        workerSessionId: 'session_demo',
        contextDigest: 'ctxpkg_sha256_abc',
        replayInstruction: false,
        createdAt: '2026-05-31T00:00:00.000Z',
        updatedAt: '2026-05-31T00:00:00.000Z',
      });
      expect(
        getWorkerCheckpoint(
          workspaceDb,
          'ws_00000000-0000-7000-8000-000000000001',
          'th_00000000-0000-7000-8000-000000000001',
          'tu_00000000-0000-77e3-bfde-66477d556f64'
        )
      ).toEqual(checkpoint);
    } finally {
      await shutdownControlStoreWorkerClient();
      workspaceDb.sqlite.close();
    }
  });

  it('updates worker checkpoints', async () => {
    const workspaceDb = await createWorkspaceDb();

    try {
      await upsertWorkerCheckpoint(workspaceDb, {
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: 'th_00000000-0000-7000-8000-000000000001',
        turnId: 'tu_00000000-0000-77e3-bfde-66477d556f64',
        requestId: 'req_turn_demo',
        requestInputHash: 'sha256:tu_00000000-0000-77e3-bfde-66477d556f64',
        stage: 'running_worker',
        iteration: 1,
        now: () => '2026-05-31T00:00:00.000Z',
      });

      const updated = await updateWorkerCheckpoint(workspaceDb, {
        authorityActor: { kind: 'user', id: 'usr_00000000-0000-7e68-8ab1-8dcac1be1b5b' },
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: 'th_00000000-0000-7000-8000-000000000001',
        turnId: 'tu_00000000-0000-77e3-bfde-66477d556f64',
        stage: 'failed',
        stopReason: 'error',
        diagnosticsSummary: 'provider failed',
        now: () => '2026-05-31T00:10:00.000Z',
      });

      expect(updated).toMatchObject({
        stage: 'failed',
        stopReason: 'error',
        diagnosticsSummary: 'provider failed',
        updatedAt: '2026-05-31T00:10:00.000Z',
      });
      expect(
        listWorkspaceRuntimeEvidence(workspaceDb, 'ws_00000000-0000-7000-8000-000000000001')
      ).toMatchObject([
        {
          phase: 'checkpoint',
          turnId: 'tu_00000000-0000-77e3-bfde-66477d556f64',
          outcome: 'failed',
          redactedStderrSummary: 'provider failed',
        },
      ]);
      expect(
        getWorkerCheckpoint(
          workspaceDb,
          'ws_00000000-0000-7000-8000-000000000001',
          'th_00000000-0000-7000-8000-000000000001',
          'tu_00000000-0000-77e3-bfde-66477d556f64'
        )
      ).toEqual(updated);
    } finally {
      await shutdownControlStoreWorkerClient();
      workspaceDb.sqlite.close();
    }
  });

  it('records one audit event when a checkpoint first transitions to a terminal stage', async () => {
    const workspaceDb = await createWorkspaceDb();

    try {
      await upsertWorkerCheckpoint(workspaceDb, {
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: 'th_00000000-0000-7000-8000-000000000001',
        turnId: 'tu_00000000-0000-7506-bfe1-961aaf316353',
        requestId: 'req_turn_direct_terminal',
        requestInputHash: 'sha256:tu_00000000-0000-7506-bfe1-961aaf316353',
        stage: 'completed',
        iteration: 1,
        stopReason: 'completed',
        now: () => '2026-05-31T00:00:00.000Z',
      });
      await upsertWorkerCheckpoint(workspaceDb, {
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: 'th_00000000-0000-7000-8000-000000000001',
        turnId: 'tu_00000000-0000-70de-9845-2fece35e232a',
        goalId: 'goal_demo',
        taskId: 'task_demo',
        requestId: 'req_turn_terminal',
        requestInputHash: 'sha256:tu_00000000-0000-70de-9845-2fece35e232a',
        stage: 'running_worker',
        iteration: 1,
        now: () => '2026-05-31T00:00:00.000Z',
      });
      expect(
        workspaceDb.sqlite.prepare('SELECT COUNT(*) AS count FROM audit_events').get()
      ).toEqual({ count: 0 });

      await updateWorkerCheckpoint(workspaceDb, {
        authorityActor: {
          kind: 'agent',
          id: 'agent_runtime_demo',
          responsibleUserId: 'usr_00000000-0000-7e68-8ab1-8dcac1be1b5b',
        },
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: 'th_00000000-0000-7000-8000-000000000001',
        turnId: 'tu_00000000-0000-70de-9845-2fece35e232a',
        stage: 'completed',
        stopReason: 'completed',
        now: () => '2026-05-31T00:10:00.000Z',
      });
      await updateWorkerCheckpoint(workspaceDb, {
        authorityActor: {
          kind: 'agent',
          id: 'agent_runtime_demo',
          responsibleUserId: 'usr_00000000-0000-7e68-8ab1-8dcac1be1b5b',
        },
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: 'th_00000000-0000-7000-8000-000000000001',
        turnId: 'tu_00000000-0000-70de-9845-2fece35e232a',
        stage: 'completed',
        stopReason: 'completed',
        now: () => '2026-05-31T00:11:00.000Z',
      });

      const actor = workspaceDb.sqlite
        .prepare("SELECT actor_json FROM audit_events WHERE action = 'worker.checkpoint.terminal'")
        .get() as { actor_json: string };
      expect(JSON.parse(actor.actor_json)).toEqual({
        kind: 'agent',
        id: 'agent_runtime_demo',
        responsibleUserId: 'usr_00000000-0000-7e68-8ab1-8dcac1be1b5b',
      });
      expect(
        workspaceDb.sqlite
          .prepare(
            `SELECT action, category, outcome, severity, resource, thread_id, turn_id, summary
            FROM audit_events
            WHERE action = 'worker.checkpoint.terminal'`
          )
          .all()
      ).toEqual([
        {
          action: 'worker.checkpoint.terminal',
          category: 'system',
          outcome: 'succeeded',
          resource:
            'worker-checkpoint:ws_00000000-0000-7000-8000-000000000001:th_00000000-0000-7000-8000-000000000001:tu_00000000-0000-70de-9845-2fece35e232a',
          severity: 'info',
          summary: 'Worker checkpoint terminal: completed',
          thread_id: 'th_00000000-0000-7000-8000-000000000001',
          turn_id: 'tu_00000000-0000-70de-9845-2fece35e232a',
        },
      ]);
    } finally {
      await shutdownControlStoreWorkerClient();
      workspaceDb.sqlite.close();
    }
  });

  it('records one runtime evidence row when a checkpoint first transitions to a terminal stage', async () => {
    const workspaceDb = await createWorkspaceDb();

    try {
      await upsertWorkerCheckpoint(workspaceDb, {
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: 'th_00000000-0000-7000-8000-000000000001',
        turnId: 'tu_00000000-0000-784a-b5cd-eb5f8f622c05',
        goalId: 'goal_demo',
        taskId: 'task_demo',
        requestId: 'req_turn_runtime_evidence',
        requestInputHash: 'sha256:tu_00000000-0000-784a-b5cd-eb5f8f622c05',
        stage: 'running_worker',
        iteration: 1,
        workerSessionId: testEntityId('as', 'session_demo'),
        contextDigest: 'sha256:ctx_demo',
        diagnosticsSummary: createWorkerCheckpointEvidenceDiagnostics({
          itemIds: ['it_00000000-0000-7a37-91be-d019992bbed5'],
          artifactIds: ['artifact_worker_result'],
        }),
        now: () => '2026-05-31T00:00:00.000Z',
      });

      await updateWorkerCheckpoint(workspaceDb, {
        authorityActor: {
          kind: 'agent',
          id: 'agent_runtime_demo',
          responsibleUserId: 'usr_00000000-0000-7e68-8ab1-8dcac1be1b5b',
        },
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: 'th_00000000-0000-7000-8000-000000000001',
        turnId: 'tu_00000000-0000-784a-b5cd-eb5f8f622c05',
        stage: 'completed',
        stopReason: 'completed',
        diagnosticsSummary: 'Authorization: Bearer live_secret',
        now: () => '2026-05-31T00:10:00.000Z',
      });
      await updateWorkerCheckpoint(workspaceDb, {
        authorityActor: {
          kind: 'agent',
          id: 'agent_runtime_demo',
          responsibleUserId: 'usr_00000000-0000-7e68-8ab1-8dcac1be1b5b',
        },
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: 'th_00000000-0000-7000-8000-000000000001',
        turnId: 'tu_00000000-0000-784a-b5cd-eb5f8f622c05',
        stage: 'completed',
        stopReason: 'completed',
        now: () => '2026-05-31T00:11:00.000Z',
      });

      expect(
        listWorkspaceRuntimeEvidence(workspaceDb, 'ws_00000000-0000-7000-8000-000000000001')
      ).toMatchObject([
        {
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          threadId: 'th_00000000-0000-7000-8000-000000000001',
          turnId: 'tu_00000000-0000-784a-b5cd-eb5f8f622c05',
          goalId: 'goal_demo',
          taskId: 'task_demo',
          agentSessionId: testEntityId('as', 'session_demo'),
          phase: 'checkpoint',
          summary: 'Worker checkpoint terminal: completed.',
          outcome: 'succeeded',
          stopReason: 'completed',
          redactedStderrSummary: null,
          evidenceBundleIds: [],
          requiredFeatures: ['runtime.evidence.v1'],
          createdAt: '2026-05-31T00:10:00.000Z',
          completedAt: '2026-05-31T00:10:00.000Z',
          collectedAt: '2026-05-31T00:10:00.000Z',
        },
      ]);
      expect(
        JSON.stringify(
          listWorkspaceRuntimeEvidence(workspaceDb, 'ws_00000000-0000-7000-8000-000000000001')
        )
      ).not.toContain('live_secret');
      expect(
        listWorkspaceCapabilityCalls(workspaceDb, 'ws_00000000-0000-7000-8000-000000000001')
      ).toMatchObject([
        {
          owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
          threadId: 'th_00000000-0000-7000-8000-000000000001',
          turnId: 'tu_00000000-0000-784a-b5cd-eb5f8f622c05',
          agentSessionId: testEntityId('as', 'session_demo'),
          capabilityId: 'runtime.worker_turn',
          family: 'runtime',
          operation: 'worker.checkpoint.terminal',
          providerRef: 'nanocore-runtime',
          serviceRef: 'worker-checkpoint',
          redactionClass: 'metadata-only',
          status: 'succeeded',
        },
      ]);
      expect(
        listWorkspaceUsageRecords(workspaceDb, 'ws_00000000-0000-7000-8000-000000000001')
      ).toMatchObject([
        {
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          threadId: 'th_00000000-0000-7000-8000-000000000001',
          turnId: 'tu_00000000-0000-784a-b5cd-eb5f8f622c05',
          agentSessionId: testEntityId('as', 'session_demo'),
          responsibleUserId: 'usr_00000000-0000-7e68-8ab1-8dcac1be1b5b',
          category: 'runtime',
          unit: 'sandbox_sessions',
          quantity: 1,
          providerRef: 'nanocore-runtime',
          source: 'worker-checkpoint-terminal',
          recordedAt: '2026-05-31T00:10:00.000Z',
        },
      ]);
    } finally {
      await shutdownControlStoreWorkerClient();
      workspaceDb.sqlite.close();
    }
  });

  it('records checkpoint evidence separately from authoritative backend teardown', async () => {
    const workspaceDb = await createWorkspaceDb();

    try {
      await upsertWorkerCheckpoint(workspaceDb, {
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: 'th_00000000-0000-7000-8000-000000000001',
        turnId: 'tu_00000000-0000-7a0d-b527-6df9c8763406',
        goalId: 'goal_backend',
        taskId: 'task_backend',
        requestId: 'req_turn_backend_evidence',
        requestInputHash: 'sha256:tu_00000000-0000-7a0d-b527-6df9c8763406',
        stage: 'running_worker',
        iteration: 1,
        workerSessionId: testEntityId('as', 'session_backend'),
        now: () => '2026-05-31T00:00:00.000Z',
      });
      recordWorkerBackendTeardownEvidence(workspaceDb, {
        agentSessionId: testEntityId('as', 'session_backend'),
        backendType: 'openshell',
        backendVersion: '0.0.80',
        completedAt: '2026-05-31T00:09:00.000Z',
        outcome: 'succeeded',
        packageSnapshotId: 'aepsnap_backend',
        placement: 'remote',
        threadId: 'th_00000000-0000-7000-8000-000000000001',
        turnId: 'tu_00000000-0000-7a0d-b527-6df9c8763406',
        workerImage: 'openkit/worker-codex:dev',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      });

      await updateWorkerCheckpoint(workspaceDb, {
        authorityActor: { kind: 'user', id: 'usr_00000000-0000-7e68-8ab1-8dcac1be1b5b' },
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: 'th_00000000-0000-7000-8000-000000000001',
        turnId: 'tu_00000000-0000-7a0d-b527-6df9c8763406',
        stage: 'completed',
        stopReason: 'completed',
        now: () => '2026-05-31T00:10:00.000Z',
      });

      expect(
        listWorkspaceRuntimeEvidence(workspaceDb, 'ws_00000000-0000-7000-8000-000000000001').map(
          (record) => record.phase
        )
      ).toEqual(['teardown', 'checkpoint']);
      expect(
        listWorkspaceRuntimeEvidence(workspaceDb, 'ws_00000000-0000-7000-8000-000000000001').filter(
          (record) => record.phase === 'teardown'
        )
      ).toEqual([
        expect.objectContaining({
          agentSessionId: testEntityId('as', 'session_backend'),
          backendType: 'openshell',
          backendVersion: '0.0.80',
          goalId: 'goal_backend',
          outcome: 'succeeded',
          stopReason: 'completed',
          summary: 'Worker backend teardown succeeded.',
          taskId: 'task_backend',
        }),
      ]);
    } finally {
      await shutdownControlStoreWorkerClient();
      workspaceDb.sqlite.close();
    }
  });

  it('records failed checkpoint evidence without fabricating backend teardown', async () => {
    const workspaceDb = await createWorkspaceDb();

    try {
      await upsertWorkerCheckpoint(workspaceDb, {
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: 'th_00000000-0000-7000-8000-000000000001',
        turnId: 'tu_00000000-0000-763f-87d2-81e8d9727aa6',
        goalId: 'goal_backend',
        taskId: 'task_backend',
        requestId: 'req_turn_backend_failure',
        requestInputHash: 'sha256:tu_00000000-0000-763f-87d2-81e8d9727aa6',
        stage: 'running_worker',
        iteration: 1,
        now: () => '2026-05-31T00:00:00.000Z',
      });
      await updateWorkerCheckpoint(workspaceDb, {
        authorityActor: { kind: 'user', id: 'usr_00000000-0000-7e68-8ab1-8dcac1be1b5b' },
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: 'th_00000000-0000-7000-8000-000000000001',
        turnId: 'tu_00000000-0000-763f-87d2-81e8d9727aa6',
        stage: 'failed',
        stopReason: 'error',
        diagnosticsSummary: createWorkerCheckpointEvidenceDiagnostics(
          { itemIds: ['it_00000000-0000-7433-94eb-a9f9a1be99a0'], artifactIds: [] },
          null,
          'Authorization: Bearer live_secret'
        ),
        now: () => '2026-05-31T00:10:00.000Z',
      });

      expect(
        listWorkspaceRuntimeEvidence(workspaceDb, 'ws_00000000-0000-7000-8000-000000000001').filter(
          (record) => record.phase === 'teardown'
        )
      ).toEqual([]);
      expect(
        listWorkspaceRuntimeEvidence(workspaceDb, 'ws_00000000-0000-7000-8000-000000000001').filter(
          (record) => record.phase === 'checkpoint'
        )
      ).toEqual([
        expect.objectContaining({
          agentSessionId: null,
          goalId: 'goal_backend',
          outcome: 'failed',
          redactedStderrSummary: 'Authorization: Bearer [redacted]',
          stopReason: 'error',
          taskId: 'task_backend',
          transcriptSummary: '1 item, 0 artifacts',
        }),
      ]);
      expect(
        JSON.stringify(
          listWorkspaceRuntimeEvidence(workspaceDb, 'ws_00000000-0000-7000-8000-000000000001')
        )
      ).not.toContain('live_secret');
    } finally {
      await shutdownControlStoreWorkerClient();
      workspaceDb.sqlite.close();
    }
  });

  it('redacts checkpoint diagnostics and stores no secret columns', async () => {
    const workspaceDb = await createWorkspaceDb();

    try {
      const checkpoint = await upsertWorkerCheckpoint(workspaceDb, {
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: 'th_00000000-0000-7000-8000-000000000001',
        turnId: 'tu_00000000-0000-766a-959c-b6b802aab0e0',
        requestId: 'req_turn_secret',
        requestInputHash: 'sha256:tu_00000000-0000-766a-959c-b6b802aab0e0',
        stage: 'running_worker',
        iteration: 1,
        diagnosticsSummary:
          'Authorization: Bearer live_secret token=tok_00000000-0000-7608-9cb9-96beaf03534f',
        now: () => '2026-05-31T00:00:00.000Z',
      });
      const columns = workspaceDb.sqlite
        .prepare('PRAGMA table_info(worker_turn_checkpoints)')
        .all() as Array<{ name: string }>;

      expect(checkpoint.diagnosticsSummary).toBe(
        'Authorization: Bearer [redacted] token=[redacted]'
      );
      expect(JSON.stringify(checkpoint)).not.toContain('live_secret');
      expect(JSON.stringify(checkpoint)).not.toContain('tok_00000000-0000-7608-9cb9-96beaf03534f');
      expect(
        columns.some((column) => /secret|token|credential|password|env/i.test(column.name))
      ).toBe(false);
    } finally {
      await shutdownControlStoreWorkerClient();
      workspaceDb.sqlite.close();
    }
  });

  it('refuses a checkpoint that was never promoted once its row is missing', async () => {
    const workspaceDb = await createWorkspaceDb();
    const actorId = testEntityId('usr', 'never-promoted');
    const scope = {
      workspaceId: workspaceDb.workspaceId,
      threadId: testEntityId('th', 'never-promoted'),
      turnId: testEntityId('tu', 'never-promoted'),
    };
    const startedAt = '2026-05-31T00:00:00.000Z';
    const completedAt = '2026-05-31T00:10:00.000Z';

    try {
      seedDirectTaskCloseout(workspaceDb, {
        ...scope,
        actorId,
        requestId: 'req_never_promoted',
        inputHash: 'sha256:never_promoted',
        startedAt,
        completedAt,
        expiresAt: '2026-06-30T00:00:00.000Z',
      });
      const closeout = {
        authorityActor: { kind: 'user' as const, id: actorId },
        ...scope,
        stage: 'completed' as const,
        stopReason: 'completed' as const,
        iteration: 0,
        now: () => '2026-05-31T00:12:00.000Z',
      };
      expect(() => updateWorkerCheckpointInDb(workspaceDb, closeout)).toThrow(
        `Worker checkpoint not found: ${scope.workspaceId}/${scope.threadId}/${scope.turnId}`
      );
      await expect(updateWorkerCheckpoint(workspaceDb, closeout)).rejects.toThrow(
        'Control database writer operation failed.'
      );
      expect(
        getWorkerCheckpoint(workspaceDb, scope.workspaceId, scope.threadId, scope.turnId)
      ).toBeNull();
      expect(
        listWorkspaceRuntimeEvidence(workspaceDb, scope.workspaceId).filter(
          (record) => record.phase === 'checkpoint'
        )
      ).toEqual([]);
    } finally {
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(workspaceDb);
    }
  });

  it('refuses a collected completed checkpoint when the closeout stop reason differs', async () => {
    const workspaceDb = await createWorkspaceDb();
    const actorId = testEntityId('usr', 'different-stop');
    const scope = {
      workspaceId: workspaceDb.workspaceId,
      threadId: testEntityId('th', 'different-stop'),
      turnId: testEntityId('tu', 'different-stop'),
    };
    const startedAt = '2026-05-31T00:00:00.000Z';
    const completedAt = '2026-05-31T00:10:00.000Z';
    const authorityActor = { kind: 'user' as const, id: actorId };

    try {
      await upsertWorkerCheckpoint(workspaceDb, {
        ...scope,
        requestId: 'req_different_stop',
        requestInputHash: 'sha256:different_stop',
        stage: 'running_worker',
        iteration: 0,
        now: () => startedAt,
      });
      await updateWorkerCheckpoint(workspaceDb, {
        authorityActor,
        ...scope,
        stage: 'completed',
        stopReason: 'completed',
        now: () => completedAt,
      });
      seedDirectTaskCloseout(workspaceDb, {
        ...scope,
        actorId,
        requestId: 'req_different_stop',
        inputHash: 'sha256:different_stop',
        startedAt,
        completedAt,
        expiresAt: '2026-06-30T00:00:00.000Z',
      });
      deleteWorkerCheckpointRow(workspaceDb, scope.threadId, scope.turnId);
      const retained = listWorkspaceRuntimeEvidence(workspaceDb, scope.workspaceId);
      const usage = listWorkspaceUsageRecords(workspaceDb, scope.workspaceId);

      for (const stopReason of ['budget_exhausted', 'length'] as const) {
        const closeout = {
          authorityActor,
          ...scope,
          stage: 'completed' as const,
          stopReason,
          iteration: 0,
          now: () => '2026-05-31T00:12:00.000Z',
        };
        expect(() => updateWorkerCheckpointInDb(workspaceDb, closeout)).toThrow(
          `Worker checkpoint not found: ${scope.workspaceId}/${scope.threadId}/${scope.turnId}`
        );
        await expect(updateWorkerCheckpoint(workspaceDb, closeout)).rejects.toThrow(
          'Control database writer operation failed.'
        );
      }
      expect(
        getWorkerCheckpoint(workspaceDb, scope.workspaceId, scope.threadId, scope.turnId)
      ).toBeNull();
      expect(listWorkspaceRuntimeEvidence(workspaceDb, scope.workspaceId)).toEqual(retained);
      expect(retained).toMatchObject([
        {
          phase: 'checkpoint',
          stopReason: 'completed',
          summary: 'Worker checkpoint terminal: completed.',
        },
      ]);
      expect(listWorkspaceUsageRecords(workspaceDb, scope.workspaceId)).toEqual(usage);
    } finally {
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(workspaceDb);
    }
  });

  it('acknowledges a collected checkpoint only for the retained stop reason', async () => {
    const workspaceDb = await createWorkspaceDb();
    const actorId = testEntityId('usr', 'same-stop');
    const scope = {
      workspaceId: workspaceDb.workspaceId,
      threadId: testEntityId('th', 'same-stop'),
      turnId: testEntityId('tu', 'same-stop'),
    };
    const startedAt = '2026-05-31T00:00:00.000Z';
    const completedAt = '2026-05-31T00:10:00.000Z';
    const authorityActor = { kind: 'user' as const, id: actorId };

    try {
      await upsertWorkerCheckpoint(workspaceDb, {
        ...scope,
        requestId: 'req_same_stop',
        requestInputHash: 'sha256:same_stop',
        stage: 'running_worker',
        iteration: 0,
        now: () => startedAt,
      });
      await updateWorkerCheckpoint(workspaceDb, {
        authorityActor,
        ...scope,
        stage: 'completed',
        stopReason: 'completed',
        now: () => completedAt,
      });
      seedDirectTaskCloseout(workspaceDb, {
        ...scope,
        actorId,
        requestId: 'req_same_stop',
        inputHash: 'sha256:same_stop',
        startedAt,
        completedAt,
        expiresAt: '2026-06-30T00:00:00.000Z',
      });
      deleteWorkerCheckpointRow(workspaceDb, scope.threadId, scope.turnId);
      const retained = listWorkspaceRuntimeEvidence(workspaceDb, scope.workspaceId);
      const usage = listWorkspaceUsageRecords(workspaceDb, scope.workspaceId);
      const acknowledged = await updateWorkerCheckpoint(workspaceDb, {
        authorityActor,
        ...scope,
        stage: 'completed',
        stopReason: 'completed',
        iteration: 0,
        now: () => '2026-05-31T00:12:00.000Z',
      });

      expect(acknowledged).toMatchObject({
        workspaceId: scope.workspaceId,
        threadId: scope.threadId,
        turnId: scope.turnId,
        goalId: null,
        taskId: null,
        requestId: 'req_same_stop',
        requestInputHash: 'sha256:same_stop',
        stage: 'completed',
        iteration: 0,
        workerSessionId: null,
        stopReason: 'completed',
        replayInstruction: false,
        createdAt: startedAt,
        updatedAt: completedAt,
      });
      expect(
        getWorkerCheckpoint(workspaceDb, scope.workspaceId, scope.threadId, scope.turnId)
      ).toBeNull();
      expect(listWorkspaceRuntimeEvidence(workspaceDb, scope.workspaceId)).toEqual(retained);
      expect(listWorkspaceUsageRecords(workspaceDb, scope.workspaceId)).toEqual(usage);
    } finally {
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(workspaceDb);
    }
  });

  it('keeps the missing-row refusal unless the receipt and closeout identity match', async () => {
    const workspaceDb = await createWorkspaceDb();
    const actorId = testEntityId('usr', 'closeout-identity');
    const otherActorId = testEntityId('usr', 'closeout-other-actor');
    const startedAt = '2026-05-31T00:00:00.000Z';
    const completedAt = '2026-05-31T00:10:00.000Z';
    const expiresAt = '2026-06-30T00:00:00.000Z';
    const cases = {
      expired: {
        threadId: testEntityId('th', 'closeout-expired'),
        turnId: testEntityId('tu', 'closeout-expired'),
        requestId: 'req_closeout_expired',
      },
      duplicate: {
        threadId: testEntityId('th', 'closeout-duplicate'),
        turnId: testEntityId('tu', 'closeout-duplicate'),
        requestId: 'req_closeout_duplicate',
      },
      actor: {
        threadId: testEntityId('th', 'closeout-actor'),
        turnId: testEntityId('tu', 'closeout-actor'),
        requestId: 'req_closeout_actor',
      },
      session: {
        threadId: testEntityId('th', 'closeout-session'),
        turnId: testEntityId('tu', 'closeout-session'),
        requestId: 'req_closeout_session',
      },
    } as const;

    try {
      for (const [name, ids] of Object.entries(cases)) {
        seedDirectTaskCloseout(workspaceDb, {
          ...ids,
          actorId,
          inputHash: `sha256:${name}`,
          startedAt,
          completedAt,
          expiresAt: name === 'expired' ? completedAt : expiresAt,
        });
      }
      const duplicateScope = {
        actorId,
        workspaceId: workspaceDb.workspaceId,
        threadId: cases.duplicate.threadId,
      };
      workspaceDb.sqlite
        .prepare(
          `INSERT INTO idempotency_requests (
             schema_version, request_key, command_name, request_id, scope_json, input_hash,
             response_kind, response_id, response_json, created_at, expires_at
           ) VALUES (1, ?, 'task.start', ?, ?, ?, 'turn', ?, NULL, ?, ?)`
        )
        .run(
          commandRequestKey('task.start', 'req_closeout_duplicate_other', duplicateScope),
          'req_closeout_duplicate_other',
          JSON.stringify(duplicateScope),
          'sha256:duplicate-other',
          cases.duplicate.turnId,
          startedAt,
          expiresAt
        );

      const target = (ids: { readonly threadId: string; readonly turnId: string }) => ({
        workspaceId: workspaceDb.workspaceId,
        threadId: ids.threadId,
        turnId: ids.turnId,
      });
      await expect(
        updateWorkerCheckpoint(workspaceDb, {
          authorityActor: { kind: 'user', id: actorId },
          ...target(cases.expired),
          stage: 'completed',
          stopReason: 'completed',
          now: () => completedAt,
        })
      ).rejects.toThrow('Control database writer operation failed.');
      await expect(
        updateWorkerCheckpoint(workspaceDb, {
          authorityActor: { kind: 'user', id: actorId },
          ...target(cases.duplicate),
          stage: 'completed',
          stopReason: 'completed',
          now: () => '2026-05-31T00:12:00.000Z',
        })
      ).rejects.toThrow('Control database writer operation failed.');
      await expect(
        updateWorkerCheckpoint(workspaceDb, {
          authorityActor: { kind: 'user', id: otherActorId },
          ...target(cases.actor),
          stage: 'completed',
          stopReason: 'completed',
          now: () => '2026-05-31T00:12:00.000Z',
        })
      ).rejects.toThrow('Control database writer operation failed.');
      await expect(
        updateWorkerCheckpoint(workspaceDb, {
          authorityActor: { kind: 'user', id: actorId },
          ...target(cases.session),
          stage: 'completed',
          stopReason: 'completed',
          workerSessionId: testEntityId('as', 'closeout-other-session'),
          iteration: 0,
          now: () => '2026-05-31T00:12:00.000Z',
        })
      ).rejects.toThrow('Control database writer operation failed.');
      await expect(
        updateWorkerCheckpoint(workspaceDb, {
          authorityActor: { kind: 'user', id: actorId },
          ...target(cases.session),
          stage: 'completed',
          stopReason: 'completed',
          iteration: 1,
          now: () => '2026-05-31T00:12:00.000Z',
        })
      ).rejects.toThrow('Control database writer operation failed.');
      await expect(
        updateWorkerCheckpoint(workspaceDb, {
          authorityActor: { kind: 'user', id: actorId },
          ...target(cases.session),
          stage: 'running_worker',
          stopReason: 'completed',
          now: () => '2026-05-31T00:12:00.000Z',
        })
      ).rejects.toThrow('Control database writer operation failed.');
      expect(
        listWorkspaceRuntimeEvidence(workspaceDb, workspaceDb.workspaceId).filter(
          (record) => record.phase === 'checkpoint'
        )
      ).toEqual([]);
    } finally {
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(workspaceDb);
    }
  });
});
