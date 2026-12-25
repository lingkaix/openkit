// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createKernelOperations } from '../generative-kernel/commands.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { knowledgeWorkOperations } from '../runtime/knowledge-work-operations.js';
import { workspaceHistory } from '../runtime/work-history.js';
import { createThread, createTurn, endTurn } from '../runtime/work-history-writes.js';
import {
  type Core,
  copyRoot,
  disposeCores,
  ok,
  type Person,
  startCore,
  unknownErrorOf,
} from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import { closeAgents, connectAgent, issueToken } from '../test-support/outside-agent.js';
import {
  accepted,
  endOfTask,
  openBeforeTheHost,
  seedWorkers,
  WORKER_AGENT,
  type WorkerSeed,
  type WorkerTurn,
} from '../test-support/outside-host.js';
import { contentMount } from './content-body.js';
import { getCoreStorageClient } from './core-write-entry.js';
import { shutdownFileWorker } from './file-worker-client.js';
import { CORE_CALLER } from './storage-caller.js';
import {
  corruptAuditDelegatedBy,
  expireLightAppReceiptsForTest,
  insertLegacyAuditEventWithoutDelegatedBy,
  stripTurnDelegatedByForPreUpdateFixture,
} from './test-support/delegation-chain-fixtures.js';
import { createStorageFixture } from './test-support/storage-fixture.js';
import { workspaceTarget } from './workspace-target.js';

/*
 * Storage-owned contract tests for `dg02-audit-chain` states that no current public operation can
 * create:
 * - Pre-update `audit_events` rows with `delegated_by_json = NULL` for a non-User actor
 * - Damaged `delegated_by_json` values on disk (must fail closed on read)
 * - Pre-update queued Turns whose non-User `triggerActor` has no `Turn.delegatedBy`
 */

const LIGHT_APP_NOTES = {
  format: 'openkit.light-app',
  schemaVersion: 1,
  title: 'Pre-Update Notes',
  purpose: 'Verify pre-update Turn execution leaves delegatedBy absent.',
  references: [],
  collections: [
    {
      name: 'entries',
      type: 'base',
      description: 'Entries.',
      fields: [{ name: 'note', type: 'text', required: true, description: 'Note.' }],
      indexes: [],
    },
  ],
};

interface WireAuditEvent {
  readonly id: string;
  readonly action: string;
  readonly turnId?: string | null;
  readonly actor: {
    readonly kind: string;
    readonly id: string;
    readonly responsibleUserId?: string | null;
  } | null;
  readonly delegatedBy?: readonly {
    readonly kind: string;
    readonly id: string;
    readonly responsibleUserId?: string | null;
  }[];
}

let provider: ModelProvider;
let seed: WorkerSeed;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
}, 300_000);

afterAll(async () => {
  await closeAgents();
  await disposeCores();
  await provider?.close();
});

async function createAppAsWorker(worker: WorkerTurn): Promise<string> {
  const reply = await worker.tool('openkit-generative', 'kernel_apps_create', LIGHT_APP_NOTES, 1);
  accepted(reply);
  const { structuredContent, isError } = JSON.parse(reply.text).result;
  expect(isError).not.toBe(true);
  return structuredContent.appId as string;
}

async function listWorkspaceAudit(
  core: Core,
  workspaceId: string,
  caller: Person
): Promise<WireAuditEvent[]> {
  const { auditEvents } = ok(
    await core.call('audit.workspace-list', { workspaceId, limit: 200 }, caller.session)
  );
  return auditEvents as WireAuditEvent[];
}

describe('audit delegation chain pre-update and damaged storage fixtures (dg02-audit-chain)', () => {
  it('4. reads a pre-update Audit event without backfilling delegatedBy, and fails closed on damaged delegated_by_json', async () => {
    const dataRoot = await copyRoot(seed.team.dataRoot);
    const { workspaceId, owner } = seed.team;
    const legacyAuditId = allocateEntityId('aud');

    insertLegacyAuditEventWithoutDelegatedBy(dataRoot, workspaceId, {
      auditEventId: legacyAuditId,
      action: 'legacy.worker.event',
      actor: { kind: 'agent', id: WORKER_AGENT, responsibleUserId: owner.userId },
      summary: 'Pre-update worker event.',
    });

    const core = await startCore({ dataRoot, mode: 'server', identified: true });
    const events = await listWorkspaceAudit(core, workspaceId, owner);
    const legacy = events.find((event) => event.id === legacyAuditId);
    expect(legacy).toBeDefined();
    expect(legacy?.actor).toEqual({
      kind: 'agent',
      id: WORKER_AGENT,
      responsibleUserId: owner.userId,
    });
    expect(legacy?.delegatedBy).toBeUndefined();
    await core.stop();

    // Corrupt delegated_by_json on disk: reading must fail closed, never drop the damaged field.
    corruptAuditDelegatedBy(dataRoot, workspaceId, legacyAuditId, '[]');

    const restarted = await startCore({ dataRoot, mode: 'server', identified: true });
    const refused = await unknownErrorOf(restarted, () =>
      restarted.call('audit.workspace-list', { workspaceId, limit: 200 }, owner.session)
    );
    expect(refused.status).toBe(500);
  }, 120_000);

  it('8. finishes a Turn admitted before the update (without Turn.delegatedBy) with no delegatedBy on its Worker events', async () => {
    seed.needHost();
    const { core: initialCore, host } = await openBeforeTheHost(seed);
    const { administrator, owner, workspaceId } = seed.team;
    const { token } = await issueToken(initialCore, administrator, owner, {
      scope: 'workspace',
      workspaceIds: [workspaceId],
      forMcpClient: true,
    });
    const agent = await connectAgent(initialCore, token);
    const { id: threadId } = ok(
      await initialCore.call(
        'thread.create',
        { workspaceId, name: 'Pre-update Turn', visibility: 'workspace' },
        owner.session
      )
    );
    const started = await agent.use('task_start', {
      workspaceId,
      threadId,
      input: 'Finish pre-update work.',
      requestId: randomUUID(),
    });
    expect(started.refused, started.texts[0]).toBe(false);
    const turnId = started.answer.turn.id as string;
    const task = { workspaceId, threadId, turnId };

    // Remove delegatedBy from the queued Turn record to match a Turn admitted before the update.
    const { dataRoot } = initialCore;
    await initialCore.stop();
    stripTurnDelegatedByForPreUpdateFixture(dataRoot, workspaceId, turnId);

    const core = await startCore({ dataRoot, mode: 'server', identified: true });
    await host.connect();
    let seenPackageDelegatedBy: unknown = 'unset';
    host.worker = async (turn) => {
      seenPackageDelegatedBy = turn.package.scope.delegatedBy;
      await turn.start();
      await createAppAsWorker(turn);
      turn.say('Finished after update.');
      accepted(await turn.finish());
    };
    const completed = await endOfTask(core, host, task, owner);
    expect(completed.status).toBe('completed');
    expect(seenPackageDelegatedBy).toBeUndefined();

    const events = await listWorkspaceAudit(core, workspaceId, owner);
    const workerEvents = events.filter(
      (event) =>
        event.turnId === turnId && ['capability.admit', 'capability.finish'].includes(event.action)
    );
    expect(workerEvents.length).toBeGreaterThanOrEqual(2);
    for (const event of workerEvents) {
      expect(event.actor).toEqual({
        kind: 'agent',
        id: WORKER_AGENT,
        responsibleUserId: owner.userId,
      });
      expect(event.delegatedBy).toBeUndefined();
    }
  }, 150_000);

  it('returns plain idempotency_key_conflict without a second effect or recovery_required when a Worker repeats a pre-update Light App or Knowledge write under its Agent actor', async () => {
    const ownerId = allocateEntityId('usr');
    const memberId = allocateEntityId('usr');
    const fixture = createStorageFixture([ownerId, memberId]);
    const makeCtx = (
      userId: string,
      actorRef: AdmittedOperationContext['actorRef'],
      delegatedBy?: AdmittedOperationContext['delegatedBy']
    ): AdmittedOperationContext =>
      ({
        kind: 'public',
        modelRole: null,
        actor: {
          kind: 'session',
          sessionId: allocateEntityId('auth'),
          userId,
          role: 'member',
          fresh: true,
        },
        actorRef,
        ...(delegatedBy === undefined ? {} : { delegatedBy }),
        caller: { kind: 'user', userId, isDeploymentAdministrator: false },
        scope: { kind: 'workspace', workspaceId: fixture.workspaceId },
      }) as AdmittedOperationContext;

    const preUpdateUserCtx = makeCtx(ownerId, { kind: 'user', id: ownerId });
    const postUpdateWorkerCtx = makeCtx(
      ownerId,
      { kind: 'agent', id: WORKER_AGENT, responsibleUserId: ownerId },
      [{ kind: 'user', id: ownerId }]
    );

    try {
      // 1. Light App write: pre-update user actor -> post-update Worker Agent actor (live and expired receipt).
      const kernelOps = createKernelOperations(fixture.dataRoot, () => false);
      const createdApp = await kernelOps['kernel.apps.create'](
        {
          workspaceId: fixture.workspaceId,
          requestId: randomUUID(),
          ...LIGHT_APP_NOTES,
        },
        preUpdateUserCtx
      );
      const appRequestId = randomUUID();
      const createdRecord = await kernelOps['kernel.records.create'](
        {
          workspaceId: fixture.workspaceId,
          appId: createdApp.appId,
          collection: 'entries',
          schemaRevision: createdApp.schemaRevision,
          requestId: appRequestId,
          data: { note: 'Written once before update.' },
        },
        preUpdateUserCtx
      );

      await expect(
        kernelOps['kernel.records.create'](
          {
            workspaceId: fixture.workspaceId,
            appId: createdApp.appId,
            collection: 'entries',
            schemaRevision: createdApp.schemaRevision,
            requestId: appRequestId,
            data: { note: 'Written once before update.' },
          },
          postUpdateWorkerCtx
        )
      ).rejects.toMatchObject({ code: 'idempotency_key_conflict', status: 409 });

      expireLightAppReceiptsForTest(fixture.dataRoot, fixture.workspaceId, createdApp.appId);
      await expect(
        kernelOps['kernel.records.create'](
          {
            workspaceId: fixture.workspaceId,
            appId: createdApp.appId,
            collection: 'entries',
            schemaRevision: createdApp.schemaRevision,
            requestId: appRequestId,
            data: { note: 'Written once before update.' },
          },
          postUpdateWorkerCtx
        )
      ).rejects.toMatchObject({ code: 'idempotency_key_conflict', status: 409 });

      const listedRecords = await kernelOps['kernel.records.list'](
        {
          workspaceId: fixture.workspaceId,
          appId: createdApp.appId,
          collection: 'entries',
          schemaRevision: createdApp.schemaRevision,
        },
        preUpdateUserCtx
      );
      expect(listedRecords.items.map((item) => item.id)).toEqual([createdRecord.id]);

      // 2. Knowledge maintenance (knowledge.tell): cross-update Worker repeat matches ONLY the
      // same Turn of the same Worker with the same requestId; neither a direct write of the person
      // nor another Worker's Turn with the same requestId is confused with it.
      const ownerScope = { kind: 'workspace' as const, workspaceId: fixture.workspaceId };
      const history = workspaceHistory(fixture.dataRoot, fixture.workspaceId, CORE_CALLER);
      const nowIso = '2026-12-25T12:00:00.000Z';
      const startWorkerTurnFixture = async (agentId: string) => {
        const threadId = allocateEntityId('th');
        const turnId = allocateEntityId('tu');
        await createThread(history, {
          id: threadId,
          owner: ownerScope,
          name: `Worker ${agentId}`,
          preview: `Worker ${agentId}`,
          status: 'active',
          entryPath: 'conversation',
          visibility: 'workspace',
          createdAt: nowIso,
          updatedAt: nowIso,
        } as never);
        await createTurn(history, {
          turn: {
            id: turnId,
            owner: ownerScope,
            threadId,
            triggerActor: { kind: 'user', id: ownerId },
            agentId,
            error: null,
            configVersion: null,
            startedAt: null,
            completedAt: null,
            durationMs: null,
          },
          preview: 'Worker task',
          start: true,
        });
        return { threadId, turnId };
      };

      const workerTurn1 = await startWorkerTurnFixture(WORKER_AGENT);
      const otherWorkerTurn = await startWorkerTurnFixture('other-worker');
      const target = await workspaceTarget(fixture.dataRoot, fixture.workspaceId, {
        access: 'write',
      });
      const baseMaintain = {
        owner: ownerScope,
        caller: preUpdateUserCtx.caller,
        contentRoot: contentMount(fixture.dataRoot, ownerScope).root,
        name: 'Knowledge maintenance',
        request: 'Record maintenance once',
        captureCoverage: { scope: 'workspace' as const, value: 'off' as const },
        command: 'knowledge.tell' as const,
        conditions: { note: 'Run once' },
        notebookRevision: 'a'.repeat(64),
        trigger: 'request' as const,
      };

      // (a) Same Turn of the same Worker repeating same requestId across update -> 409 conflict.
      const workerRequestId = randomUUID();
      const firstMaintenance = await getCoreStorageClient(fixture.dataRoot).write(
        target,
        knowledgeWorkOperations.ops.maintain,
        {
          ...baseMaintain,
          requestId: workerRequestId,
          asking: workerTurn1,
          actor: { kind: 'user', id: ownerId },
        }
      );
      await expect(
        getCoreStorageClient(fixture.dataRoot).write(target, knowledgeWorkOperations.ops.maintain, {
          ...baseMaintain,
          requestId: workerRequestId,
          asking: workerTurn1,
          actor: { kind: 'agent', id: WORKER_AGENT, responsibleUserId: ownerId },
          delegatedBy: [{ kind: 'user', id: ownerId }],
        })
      ).rejects.toMatchObject({ code: 'idempotency_key_conflict', status: 409 });

      await endTurn(history, firstMaintenance.value.id, { outcome: 'completed' });

      // (b) Another Worker using the same requestId is NOT confused with workerTurn1's write.
      const otherWorkerMaintenance = await getCoreStorageClient(fixture.dataRoot).write(
        target,
        knowledgeWorkOperations.ops.maintain,
        {
          ...baseMaintain,
          requestId: workerRequestId,
          asking: otherWorkerTurn,
          actor: { kind: 'agent', id: 'other-worker', responsibleUserId: ownerId },
          delegatedBy: [{ kind: 'user', id: ownerId }],
        }
      );
      expect(otherWorkerMaintenance.value.id).not.toBe(firstMaintenance.value.id);
      await endTurn(history, otherWorkerMaintenance.value.id, { outcome: 'completed' });

      // (c) A person's own direct write with a requestId is NOT confused with a Worker's write under that requestId.
      const personRequestId = randomUUID();
      const personMaintenance = await getCoreStorageClient(fixture.dataRoot).write(
        target,
        knowledgeWorkOperations.ops.maintain,
        {
          ...baseMaintain,
          requestId: personRequestId,
          asking: null,
          actor: { kind: 'user', id: ownerId },
        }
      );
      await endTurn(history, personMaintenance.value.id, { outcome: 'completed' });

      const workerAfterPerson = await getCoreStorageClient(fixture.dataRoot).write(
        target,
        knowledgeWorkOperations.ops.maintain,
        {
          ...baseMaintain,
          requestId: personRequestId,
          asking: workerTurn1,
          actor: { kind: 'agent', id: WORKER_AGENT, responsibleUserId: ownerId },
          delegatedBy: [{ kind: 'user', id: ownerId }],
        }
      );
      expect(workerAfterPerson.value.id).not.toBe(personMaintenance.value.id);
    } finally {
      await shutdownFileWorker();
      await fixture.close();
    }
  }, 60_000);
});
