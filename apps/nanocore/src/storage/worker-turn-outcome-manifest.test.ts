// Contract: docs/core/runtime-model.md and docs/core/storage.md: worker outcome-batch delivery
// enforces original workspace_work_inputs manifest order and bytes, and preserves checkpoint-free
// outcome and carried delivery across post-freeze census changes.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deriveEntityId, workspaceIdForOwner } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createApp } from '../app.js';
import { readStrictWorkerContextPackageDigest } from '../context/worker-context-projection.js';
import { FsStore } from '../lib/store.js';
import { closeRetrievalServices } from '../retrieval-service.js';
import * as attempts from '../runtime/execution-attempt-records.js';
import { commandInputHash } from '../runtime/idempotent-command.js';
import { raiseRecordedPendingRequest } from '../runtime/pending-request-flow.js';
import {
  frozenPendingOutcomeInput,
  readPendingRequest,
  renderPendingOutcomeItems,
} from '../runtime/pending-requests.js';
import { readFrozenSchedulerInput } from '../runtime/scheduler-dispatch-frozen-input.js';
import {
  PENDING_WORKER_TRIGGER_INPUT,
  readFrozenSchedulerInputForTurn,
} from '../runtime/scheduler-dispatch-input.js';
import { getWorkerCheckpoint } from '../runtime/worker-checkpoints.js';
import { WorkerInputRecoveryRequiredError } from '../runtime/worker-governance-backend.js';
import { WorkerGovernanceTurnExecutor } from '../runtime/worker-governance-turn-executor.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import { createTestAgentSetup } from '../test-support/agent-environment.js';
import { createDemoStore } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import {
  ensureLocalUser,
  FIXTURE_LOCAL_USER_ID as LOCAL_USER_ID,
} from '../test-support/local-user.js';
import { closeTestCoreDb, createTestCoreDb } from '../test-support/store.js';
import { createWorkerContextExecutorFixture } from '../test-support/worker-context-executor.js';
import {
  createAdmittedModeledWorkerExecutor,
  createAssignedTurn,
  DEFAULT_WORKER_THREAD_ID,
  DEFAULT_WORKER_WORKSPACE_ID,
  FakeWorkerGovernanceBackend,
  openTestWorkspaceDb,
} from '../test-support/worker-governance-executor.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { FileStorageAdmission } from './artifacts/file-admission.js';
import { shutdownControlStoreWorkerClient } from './control-store-worker-client.js';
import { openCoreDb, openWorkspaceDb } from './db.js';

describe('worker outcome-batch manifest delivery', () => {
  it('holds original Worker outcome delivery when the reopened manifest presents a different order', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-worker-original-manifest-'));
    let coreDb = createTestCoreDb(dataRoot);
    ensureLocalUser(coreDb);
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(coreDb);
      rmSync(dataRoot, { recursive: true, force: true });
    });

    const workspaceId = DEFAULT_WORKER_WORKSPACE_ID;
    const threadId = DEFAULT_WORKER_THREAD_ID;
    const triggerActor = { kind: 'user', id: LOCAL_USER_ID } as const;
    const store = await createDemoStore({ dataRoot });
    recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId: LOCAL_USER_ID });
    const turn = await store.createTurn(
      workspaceId,
      threadId,
      PENDING_WORKER_TRIGGER_INPUT,
      triggerActor,
      undefined,
      { status: 'pending', agentId: 'agent_codex_host', executorKind: 'worker' }
    );
    const scope = { workspaceId, threadId, turnId: turn.id };
    const owner = { kind: 'workspace', workspaceId } as const;
    const members = ['approval-a', 'approval-b'].map((requestId) => {
      const text = JSON.stringify({ requestId });
      return { inputId: requestId, text, digest: sha256Hex(text) };
    });
    const manifest = (ordered: typeof members) =>
      JSON.stringify(ordered.map(({ inputId, digest }) => ({ inputId, digest })));
    const original = manifest(members);
    const inputRef = { owner, inputId: turn.id, digest: sha256Hex(original) };
    const workspace = openTestWorkspaceDb(coreDb);
    try {
      const insert = workspace.sqlite.prepare(`INSERT INTO workspace_work_inputs
        (input_id, thread_id, turn_id, invocation_id, input_digest, input_bytes, schema_version)
        VALUES (?, ?, ?, ?, ?, ?, 1)`);
      workspace.sqlite
        .transaction(() => {
          for (const row of [
            ...members,
            { inputId: turn.id, text: original, digest: inputRef.digest },
          ]) {
            insert.run(row.inputId, threadId, turn.id, turn.id, row.digest, Buffer.from(row.text));
          }
        })
        .immediate();
    } finally {
      workspace.sqlite.close();
    }
    const requestId = '00000000-0000-4000-8000-000000000293';
    const entry = createSchedulerAdmissionEntry(coreDb, {
      ...scope,
      backendId: 'nanohost',
      inputRef,
      queueEntryId: `queue_${turn.id}`,
      requestId,
      triggerActor,
      requestedAgentId: 'agent_codex_host',
    });
    const launchId = testEntityId('launch', 'as_frozen_worker_delivery');
    const attemptId = testEntityId('attempt', 'frozen-worker-delivery');
    const sandboxBindingRef = 'fixture-original-delivery-binding';
    recordTestExecutionAttempt(coreDb, {
      entry,
      attemptId,
      launchId,
      inputRef: `aepsnap_${turn.id}_${launchId}`,
      bindingRef: sandboxBindingRef,
      sessionCompatibilityKey: 'fixture-original-delivery-compatibility',
      now: () => '2026-07-15T00:00:02.000Z',
    });
    expect(
      readFrozenSchedulerInput(dataRoot, scope, entry.inputRef)?.map(({ text }) => text)
    ).toEqual(members.map(({ text }) => text));

    await shutdownControlStoreWorkerClient();
    coreDb.sqlite.close();
    coreDb = openCoreDb(dataRoot);
    const reopened = openTestWorkspaceDb(coreDb);
    try {
      const reordered = manifest([...members].reverse());
      expect(
        reopened.sqlite
          .prepare(
            'UPDATE workspace_work_inputs SET input_digest = ?, input_bytes = ? WHERE input_id = ?'
          )
          .run(sha256Hex(reordered), Buffer.from(reordered), turn.id).changes
      ).toBe(1);
    } finally {
      reopened.sqlite.close();
    }
    expect(readFrozenSchedulerInputForTurn(dataRoot, scope)?.map(({ text }) => text)).toEqual(
      [...members].reverse().map(({ text }) => text)
    );
    expect(readFrozenSchedulerInput(dataRoot, scope, entry.inputRef)).toBeNull();
    const backend = new FakeWorkerGovernanceBackend();
    const executor = new WorkerGovernanceTurnExecutor({ backend, coreDb });
    const prepare = vi.spyOn(executor, 'prepareLaunchForTurn');
    const attempt = attempts.requireSchedulerExecutionAttempt(coreDb, attemptId);
    const reopenedStore = new FsStore({ dataRoot });
    await expect(
      executor.startTurn(reopenedStore, turn.id, PENDING_WORKER_TRIGGER_INPUT, {
        attemptId,
        launchId,
        agentSetup: createTestAgentSetup(),
        requestId,
        sandboxBindingRef,
        triggerActor,
        workspaceCwd: null,
        workspaceRoots: [],
      })
    ).rejects.toBeInstanceOf(WorkerInputRecoveryRequiredError);
    expect(prepare).not.toHaveBeenCalled();
    expect(backend.calls).toEqual([]);
    expect(attempts.requireSchedulerExecutionAttempt(coreDb, attemptId)).toEqual(attempt);
  });

  it.each(['outcome', 'carried'] as const)(
    'preserves checkpoint-free %s delivery before native launch',
    async (cause) => {
      const triggerInput = 'Receive pending request outcomes.';
      const pendingRequestId = 'pending_context_question';
      const laterRequestId = 'pending_context_question_later';
      const now = '2026-07-15T00:00:03.000Z';
      const questions = [
        {
          id: 'tone',
          header: 'Tone',
          question: 'Which tone?',
          options: [],
          isOther: true,
          isSecret: false,
        },
      ];
      const prepareQuestion = async (
        store: FsStore,
        threadId: string,
        requestId: string,
        raisingTurnId: string,
        requestItemId: string
      ) => {
        const workspaceId = DEFAULT_WORKER_WORKSPACE_ID;
        const raising = await createAssignedTurn(
          store,
          workspaceId,
          threadId,
          'Ask the preceding question.',
          raisingTurnId
        );
        const requestItem = await store.createItem({
          id: requestItemId,
          owner: { kind: 'workspace', workspaceId },
          threadId,
          turnId: raising.id,
          type: 'user-input-request',
          responsibleUserId: LOCAL_USER_ID,
          userInputRequestId: requestId,
          prompt: 'Which tone?',
          questions,
          status: 'completed',
          createdAt: now,
          completedAt: now,
        });
        return { raising, requestItem, workspaceId, threadId, requestId };
      };
      const raiseQuestion = async (
        store: FsStore,
        question: Awaited<ReturnType<typeof prepareQuestion>>
      ) => {
        const { raising, requestItem, workspaceId, threadId, requestId } = question;
        const db = openWorkspaceDb(store.getDataRoot()!, workspaceId);
        try {
          await raiseRecordedPendingRequest(
            store,
            db.sqlite,
            {
              requestId,
              workspaceId,
              threadId,
              raisingTurnId: raising.id,
              requestItemId: requestItem.id,
              kind: 'user-input',
              requesterKind: 'worker',
              agentId: raising.agentId,
              responsibleUserId: LOCAL_USER_ID,
              questions,
              now,
            },
            requestItem
          );
        } finally {
          db.sqlite.close();
        }
      };
      let laterQuestion: Awaited<ReturnType<typeof prepareQuestion>> | undefined;
      const fixture = await createWorkerContextExecutorFixture(`pending-${cause}`, {
        attemptAdmittedAt: now,
        prepareTaskCheckpoint: false,
        workerRequest: triggerInput,
        ...(cause === 'carried'
          ? { turnStartReceipt: { input: triggerInput, profileId: 'profile_worker' } }
          : {}),
        prepareThread: async (store, threadId) => {
          const originalQuestion = await prepareQuestion(
            store,
            threadId,
            pendingRequestId,
            testEntityId('tu', 'tu_previous_question'),
            'it_00000000-0000-726a-90f0-84fe3c95037f'
          );
          await raiseQuestion(store, originalQuestion);
          await store.completeTurn(originalQuestion.raising.id, {
            status: 'completed',
            completedAt: now,
          });
          laterQuestion = await prepareQuestion(
            store,
            threadId,
            laterRequestId,
            testEntityId('tu', 'tu_next_question'),
            testEntityId('it', 'it_next_question')
          );
          await store.completeTurn(laterQuestion.raising.id, {
            status: 'completed',
            completedAt: now,
          });
        },
      });
      const workspaceDb = openTestWorkspaceDb(fixture.coreDb);
      onTestFinished(async () => {
        workspaceDb.sqlite.close();
        await shutdownControlStoreWorkerClient();
        await closeRetrievalServices();
        closeTestCoreDb(fixture.coreDb);
        rmSync(fixture.coreDb.dataRoot, { recursive: true, force: true });
      });

      await fixture.store.applyPendingRequestCommand(workspaceIdForOwner(fixture.turn.owner), {
        action: 'answer',
        workspaceId: workspaceIdForOwner(fixture.turn.owner),
        threadId: fixture.turn.threadId,
        requestId: pendingRequestId,
        actor: { kind: 'user', id: LOCAL_USER_ID },
        answers: { tone: ['Detailed'] },
        now,
      });
      const answered = readPendingRequest(workspaceDb.sqlite, pendingRequestId)!;
      const frozen = {
        ...answered,
        delivery: 'frozen' as const,
        deliveryTurnId: fixture.turn.id,
        deliveryCause: cause,
        publicationTurnId: fixture.turn.id,
        updatedAt: now,
      };
      expect(
        (
          await fixture.store.applyPendingRequestCommand(
            workspaceIdForOwner(fixture.turn.owner),
            {
              action: 'freeze',
              workspaceId: workspaceIdForOwner(fixture.turn.owner),
              threadId: fixture.turn.threadId,
              turnId: fixture.turn.id,
              executor: 'worker',
              agentId: fixture.turn.agentId,
              cause,
              now,
              expected: [{ requestId: pendingRequestId, sourceHash: commandInputHash(answered) }],
              expectedSelection: [pendingRequestId],
              expectedThreadCensus: [pendingRequestId],
            },
            { items: renderPendingOutcomeItems([frozen], fixture.turn.id, now) }
          )
        ).requestIds
      ).toHaveLength(1);
      const frozenInput = frozenPendingOutcomeInput(
        workspaceDb.sqlite,
        fixture.turn.id,
        triggerInput
      );
      const app = createApp({ coreDb: fixture.coreDb, mode: 'local', store: fixture.store });
      const backend = new FakeWorkerGovernanceBackend();
      const nativeLaunch = backend.submit.bind(backend);
      const launch = vi.spyOn(backend, 'submit').mockImplementation(async (...args) => {
        if (cause === 'carried') {
          const replay = await app.request('/api/app/operations/turn.start', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-openkit-request-id': fixture.requestId,
            },
            body: JSON.stringify({
              workspaceId: workspaceIdForOwner(fixture.turn.owner),
              threadId: fixture.turn.threadId,
              input: triggerInput,
              profileId: 'profile_worker',
            }),
          });
          expect(replay.status, await replay.clone().text()).toBe(202);
          expect(await replay.json()).toMatchObject({ id: fixture.turn.id, status: 'running' });
        }
        if (cause === 'outcome') {
          const digest = await readStrictWorkerContextPackageDigest({
            coreDb: fixture.coreDb,
            workspaceDb,
            store: fixture.store,
            threadId: fixture.turn.threadId,
            turnId: fixture.turn.id,
          });
          expect(digest).toMatch(/^ctxpkg_sha256_[a-f0-9]{64}$/);
          expect(readFileSync(join(fixture.packageRoot, 'instructions.md'), 'utf8')).toBe(
            frozenInput
          );
        }
        expect(
          fixture.store
            .listThreadItems(workspaceIdForOwner(fixture.turn.owner), fixture.turn.threadId)
            .find((item) => item.id === deriveEntityId('it', ['task-user', fixture.turn.id]))
        ).toMatchObject({
          type: 'user-message',
          text: cause === 'outcome' ? frozenInput : triggerInput,
          actor:
            cause === 'outcome'
              ? { kind: 'system', id: 'nanocore-pending-request', responsibleUserId: LOCAL_USER_ID }
              : fixture.turn.triggerActor,
        });
        return nativeLaunch(...args);
      });
      const executor = await createAdmittedModeledWorkerExecutor(
        {
          fileAdmission: new FileStorageAdmission(fixture.coreDb.dataRoot, () => 0n),
          backend,
          coreDb: fixture.coreDb,
          createLaunchId: () => fixture.launchId,
          now: () => now,
        },
        true
      );
      const start = () =>
        executor.startTurn(fixture.store, fixture.turn.id, triggerInput, {
          attemptId: testEntityId('attempt', `lease_${fixture.turn.id}`),
          launchId: fixture.launchId,
          agentSetup: createTestAgentSetup(),
          requestId: fixture.requestId,
          sandboxBindingRef: fixture.sandboxBindingRef,
          triggerActor: fixture.turn.triggerActor,
          workspaceRoots: [],
        });

      const member = workspaceDb.sqlite
        .prepare(`SELECT input_id AS inputId, input_bytes AS bytes FROM workspace_work_inputs
          WHERE invocation_id = ? AND input_id <> ?`)
        .get(fixture.turn.id, fixture.turn.id) as { inputId: string; bytes: Buffer };
      const replaceMember = workspaceDb.sqlite.prepare(
        'UPDATE workspace_work_inputs SET input_bytes = ? WHERE input_id = ?'
      );
      replaceMember.run(Buffer.from('{}'), member.inputId);
      await expect(start()).rejects.toMatchObject({ code: 'recovery_required' });
      expect(backend.calls).toEqual([]);
      expect(launch).not.toHaveBeenCalled();
      replaceMember.run(member.bytes, member.inputId);
      // A second ready outcome changes the Thread census after the original batch froze.
      if (!laterQuestion) throw new Error('Expected the prepared independent question.');
      const laterAnswer = 'Independent ready answer';
      const workspaceId = workspaceIdForOwner(fixture.turn.owner);
      await raiseQuestion(fixture.store, laterQuestion);
      await fixture.store.applyPendingRequestCommand(workspaceId, {
        action: 'answer',
        workspaceId,
        threadId: fixture.turn.threadId,
        requestId: laterRequestId,
        actor: { kind: 'user', id: LOCAL_USER_ID },
        answers: { tone: [laterAnswer] },
        now,
      });
      expect(readPendingRequest(workspaceDb.sqlite, laterRequestId)).toMatchObject({
        delivery: 'undelivered',
        answerMap: { tone: [laterAnswer] },
      });

      await start();
      expect(launch).toHaveBeenCalledOnce();
      expect(backend.lastPackage?.extensions?.openkit?.turnInput).toContain(frozenInput);
      expect(backend.lastPackage?.extensions?.openkit?.turnInput).not.toContain(laterAnswer);
      expect(
        getWorkerCheckpoint(
          workspaceDb,
          workspaceIdForOwner(fixture.turn.owner),
          fixture.turn.threadId,
          fixture.turn.id
        )
      ).toBeNull();
    }
  );
});
