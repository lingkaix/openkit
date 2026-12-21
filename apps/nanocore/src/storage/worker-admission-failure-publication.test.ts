// Contract: docs/core/contract-evolution.md (DA-2) and docs/core/runtime-model.md: corrupt
// scheduler_admission_entries actor JSON isolates healthy Turns, skips backend submission and
// cleanup on the damaged Turn, and publishes safe turn.read without leaking internal markers.
import { rmSync } from 'node:fs';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createApp } from '../app.js';
import { closeRetrievalServices } from '../retrieval-service.js';
import { WorkerGovernanceTurnExecutor } from '../runtime/worker-governance-turn-executor.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import { createTestAgentSetup } from '../test-support/agent-environment.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { FIXTURE_LOCAL_USER_ID as LOCAL_USER_ID } from '../test-support/local-user.js';
import { admitTestNativeEnvironmentForRoot } from '../test-support/native-environment.js';
import { schedulerFixtureInput } from '../test-support/scheduler-admissions.js';
import { closeTestCoreDb } from '../test-support/store.js';
import { createWorkerContextExecutorFixture } from '../test-support/worker-context-executor.js';
import {
  createAdmittedModeledWorkerExecutor,
  DEFAULT_WORKER_THREAD_ID,
  DEFAULT_WORKER_WORKSPACE_ID,
  FakeWorkerGovernanceBackend,
  openTestWorkspaceDb,
} from '../test-support/worker-governance-executor.js';
import { FileStorageAdmission } from './artifacts/file-admission.js';
import { shutdownControlStoreWorkerClient } from './control-store-worker-client.js';

describe('retained-record admission failure publication', () => {
  it.each([
    ['healthy', false],
    ['syntax', false],
    ['unknown-core', false],
    ['syntax', true],
  ] as const)(
    'publishes %s start with cleanup failure %s safely',
    async (variant, cleanupFails) => {
      const marker = 'ROW_SECRET_X9';
      const fixture = await createWorkerContextExecutorFixture(
        `published-${variant}-${cleanupFails}`
      );
      onTestFinished(async () => {
        await shutdownControlStoreWorkerClient();
        await closeRetrievalServices();
        closeTestCoreDb(fixture.coreDb);
        rmSync(fixture.coreDb.dataRoot, { recursive: true, force: true });
      });

      const backend = new FakeWorkerGovernanceBackend();
      backend.failTeardown = cleanupFails;
      const executorOptions = {
        fileAdmission: new FileStorageAdmission(fixture.coreDb.dataRoot, () => 0n),
        backend,
        coreDb: fixture.coreDb,
        createLaunchId: () => fixture.launchId,
        environmentBackend: { kind: 'openshell' } as const,
        now: () => '2026-07-18T01:00:06.000Z',
      };
      const executor =
        variant === 'healthy'
          ? await createAdmittedModeledWorkerExecutor(
              {
                ...executorOptions,
                now: () => new Date().toISOString(),
              },
              true
            )
          : new WorkerGovernanceTurnExecutor({
              ...executorOptions,
              readNanoHostEnvironment: (
                await admitTestNativeEnvironmentForRoot(
                  fixture.coreDb,
                  createTestAgentSetup().manifest
                )
              ).value.owner.readSnapshot,
            });
      createSchedulerAdmissionEntry(fixture.coreDb, {
        backendId: 'nanohost',
        queueEntryId: 'queue_unrelated',
        workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
        threadId: testEntityId('th', 'th_unrelated'),
        turnId: testEntityId('tu', 'tu_unrelated'),
        inputRef: schedulerFixtureInput(
          DEFAULT_WORKER_WORKSPACE_ID,
          testEntityId('tu', 'tu_unrelated'),
          'Unrelated private input'
        ),
        triggerActor: { kind: 'user', id: LOCAL_USER_ID },
        requestedAgentId: 'agent_codex_host',
        profileRef: null,
      });
      const bytes =
        variant === 'syntax'
          ? marker
          : JSON.stringify({
              kind: 'user',
              id: LOCAL_USER_ID,
              ...(variant === 'unknown-core' ? { kind: marker } : {}),
            });
      fixture.coreDb.sqlite
        .prepare(
          "UPDATE scheduler_admission_entries SET status = 'admitted', trigger_actor_json = ? WHERE queue_entry_id = 'queue_unrelated'"
        )
        .run(bytes);
      const materialize = backend.materialize.bind(backend);
      vi.spyOn(backend, 'materialize').mockImplementation(async (...args) => {
        const result = await materialize(...args);
        if (variant !== 'healthy') {
          fixture.coreDb.sqlite
            .prepare(
              'UPDATE scheduler_admission_entries SET trigger_actor_json=? WHERE queue_entry_id=?'
            )
            .run(bytes, `queue_${fixture.turn.id}`);
        }
        return result;
      });

      const start = executor.startTurn(fixture.store, fixture.turn.id, fixture.workerRequest, {
        attemptId: testEntityId('attempt', `lease_${fixture.turn.id}`),
        launchId: fixture.launchId,
        agentSetup: createTestAgentSetup(),
        requestId: fixture.requestId,
        sandboxBindingRef: fixture.sandboxBindingRef,
        triggerActor: fixture.turn.triggerActor,
        workspaceRoots: [],
      });
      if (variant === 'healthy') {
        await start;
        expect(backend.calls).toContain('submit');
        expect(fixture.store.getTurnById(fixture.turn.id).status).toBe('completed');
      } else {
        const caught = await start.catch((error: unknown) => error);
        expect(caught).toBeInstanceOf(AggregateError);
        const primary = (caught as AggregateError).errors[0];
        if (variant === 'syntax') {
          expect((primary as Error).message).toContain(marker);
        } else {
          expect(primary).toMatchObject({
            issues: expect.arrayContaining([
              expect.objectContaining({
                code: 'invalid_union',
                path: [],
                errors: expect.arrayContaining([
                  expect.arrayContaining([
                    expect.objectContaining({
                      code: 'invalid_value',
                      path: ['kind'],
                      values: ['user'],
                    }),
                  ]),
                ]),
              }),
            ]),
          });
        }
        expect(backend.calls).toContain('materialize');
        // Corrupt admitted Core facts no longer authorize physical cleanup.
        expect(backend.calls).not.toContain('cleanupSession');
        expect(backend.calls).not.toContain('submit');
        const turn = fixture.store.getTurnById(fixture.turn.id);
        const retainedDb = openTestWorkspaceDb(fixture.coreDb);
        let disk: string;
        try {
          disk = (
            retainedDb.sqlite
              .prepare('SELECT record_json FROM control_turns WHERE id=?')
              .get(fixture.turn.id) as { record_json: string }
          ).record_json;
        } finally {
          retainedDb.sqlite.close();
        }
        // Without a readable original attempt the terminal writer cannot choose a new winner.
        expect(turn.error).toBeNull();
        expect(JSON.parse(disk)).toMatchObject({ error: null });
        const lineage = fixture.store.getTurnLineage(turn);
        const turnEvents = fixture.store.getTurnEvents(fixture.turn.id);
        expect(turnEvents).not.toContainEqual(expect.objectContaining({ event: 'turn.completed' }));
        const app = createApp({ coreDb: fixture.coreDb, mode: 'local', store: fixture.store });
        const response = await app.request('/api/app/operations/turn.read', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
            threadId: DEFAULT_WORKER_THREAD_ID,
            turnId: fixture.turn.id,
          }),
        });
        expect(response.status).toBe(200);
        const body = await response.json();
        expect(body).toMatchObject({ error: turn.error });
        for (const published of [
          disk,
          JSON.stringify(lineage),
          JSON.stringify(turnEvents),
          JSON.stringify(body),
        ]) {
          expect(published).not.toContain(marker);
        }
      }
      expect(
        fixture.coreDb.sqlite
          .prepare(
            "SELECT trigger_actor_json AS bytes FROM scheduler_admission_entries WHERE queue_entry_id = 'queue_unrelated'"
          )
          .get()
      ).toEqual({ bytes });
    }
  );
});
