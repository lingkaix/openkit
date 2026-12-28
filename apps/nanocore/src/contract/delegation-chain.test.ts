// openkit-test-platform: posix

import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { reviewedRestore } from '../test-support/confirmed-workspace-restore.js';
import {
  type Core,
  disposeCores,
  joinWorkspace,
  ok,
  type Person,
  startCore,
} from '../test-support/core-process.js';
import { dispatchFor, openGoal, planFirst } from '../test-support/goal-work.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import { closeAgents, connectAgent, issueToken } from '../test-support/outside-agent.js';
import {
  accepted,
  askQuestion,
  completeTurn,
  endOfTask,
  eventually,
  firstRun,
  openBeforeTheHost,
  openWorkers,
  scheduleWork,
  seedWorkers,
  startTask,
  WORKER_AGENT,
  type WorkerSeed,
  type WorkerTurn,
} from '../test-support/outside-host.js';
import {
  openWorkersWithSecret,
  type StoredSecret,
  storeSecret,
} from '../test-support/worker-secret.js';
import { reportOf, SUBMIT, useTool } from '../test-support/worker-tools.js';

/*
 * Contract tests for `dg02-audit-chain` (issues #671, #974, #1021):
 * `delegatedBy` records who handed work to the actor of a Turn or Audit event without granting
 * authority. Web display (deciding test #9) is verified in `apps/web/src/screens/settings/ServerAuditScreen.test.tsx`.
 */

const LIGHT_APP_NOTES = {
  format: 'openkit.light-app',
  schemaVersion: 1,
  title: 'Delegation Notes',
  purpose: 'Verify audit delegation chain persistence.',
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

const SECRET_VALUE = 'fixture-delegation-secret-92fa';

let provider: ModelProvider;
let seed: WorkerSeed;
let secret: StoredSecret;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
  secret = await storeSecret(seed, SECRET_VALUE, 'runtime-file');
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

interface WireAuditEvent {
  readonly id: string;
  readonly action: string;
  readonly turnId?: string | null;
  readonly permissionDecisionId?: string | null;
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

async function exportFilesFor(core: Core, exportId: string): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  for (const entry of await readdir(core.dataRoot, { recursive: true, withFileTypes: true })) {
    const fullPath = join(entry.parentPath, entry.name);
    if (!entry.isFile() || !fullPath.includes(exportId)) continue;
    found.set(fullPath, await readFile(fullPath, 'utf8'));
  }
  return found;
}

describe('audit delegation chain (dg02-audit-chain)', () => {
  it('1 & 5. records Worker -> integration -> person across a Core crash, excludes the issuing admin, rejects caller-supplied delegatedBy, and preserves it across export and backup restore', async () => {
    seed.needHost();
    const { core: initialCore, host } = await openBeforeTheHost(seed);
    const { administrator, owner, member, workspaceId } = seed.team;
    const { token, tokenId } = await issueToken(coreOf(initialCore), administrator, owner, {
      scope: 'workspace',
      workspaceIds: [workspaceId],
      forMcpClient: true,
    });

    // A caller cannot inject delegatedBy on a public operation.
    const spoofed = await initialCore.call(
      'thread.create',
      {
        workspaceId,
        name: 'Spoofed chain',
        visibility: 'workspace',
        delegatedBy: [{ kind: 'user', id: member.userId }],
      },
      owner.session
    );
    expect(spoofed.status).toBe(403);

    const agent = await connectAgent(initialCore, token);
    const { id: threadId } = ok(
      await initialCore.call(
        'thread.create',
        { workspaceId, name: 'Delegated ship', visibility: 'workspace' },
        owner.session
      )
    );
    const started = await agent.use('task_start', {
      workspaceId,
      threadId,
      input: 'Create the tracking app.',
      requestId: randomUUID(),
    });
    expect(started.refused, started.texts[0]).toBe(false);
    const turnId = started.answer.turn.id as string;
    const task = { workspaceId, threadId, turnId };

    const expectedIntegration = {
      kind: 'integration',
      id: tokenId,
      responsibleUserId: owner.userId,
    };
    const expectedPerson = { kind: 'user', id: owner.userId };
    const expectedWorker = {
      kind: 'agent',
      id: WORKER_AGENT,
      responsibleUserId: owner.userId,
    };

    const queuedTurn = ok(await initialCore.call('turn.read', task, owner.session));
    expect(queuedTurn.triggerActor).toEqual(expectedIntegration);
    expect(queuedTurn.delegatedBy).toEqual([expectedPerson]);

    // Simulate a Core crash before the Host connects and the Worker runs.
    const { dataRoot } = initialCore;
    await initialCore.kill();
    const core = await startCore({ dataRoot, mode: 'server', identified: true });
    await host.connect();
    let workerAppId = '';
    host.worker = async (turn) => {
      await turn.start();
      workerAppId = await createAppAsWorker(turn);
      turn.say('App created.');
      accepted(await turn.finish());
    };
    const completed = await endOfTask(core, host, task, owner);
    expect(completed.status).toBe('completed');
    expect(completed.delegatedBy).toEqual([expectedPerson]);
    expect(workerAppId).toBeTruthy();

    const events = await listWorkspaceAudit(core, workspaceId, owner);
    const taskStartEvent = events.find(
      (event) => event.action === 'task.start' && event.turnId === turnId
    );
    expect(taskStartEvent?.actor).toEqual(expectedIntegration);
    expect(taskStartEvent?.delegatedBy).toEqual([expectedPerson]);

    const workerEvents = events.filter(
      (event) =>
        event.turnId === turnId && ['capability.admit', 'capability.finish'].includes(event.action)
    );
    expect(workerEvents.map((event) => event.action)).toEqual(
      expect.arrayContaining(['capability.admit', 'capability.finish'])
    );
    for (const event of workerEvents) {
      expect(event.actor).toEqual(expectedWorker);
      expect(event.delegatedBy).toEqual([expectedIntegration, expectedPerson]);
      // The administrator who issued the User Token is never part of the delegation chain.
      expect(JSON.stringify(event.delegatedBy)).not.toContain(administrator.userId);
      expect(event.actor?.id).not.toBe(administrator.userId);
    }

    // Deciding test #5 (export): Workspace audit, Turn, and Light App audit carry delegatedBy.
    const { exportId } = ok(
      await core.call('workspace.export', { workspaceId }, administrator.session)
    );
    const exported = await exportFilesFor(core, exportId);
    const turnsJsonl = [...exported.entries()].find(([path]) =>
      path.endsWith('/records/turns.jsonl')
    )?.[1];
    const auditJsonl = [...exported.entries()].find(([path]) =>
      path.endsWith('/records/tables/audit_events.jsonl')
    )?.[1];
    const lightAppAuditJsonl = [...exported.entries()].find(([path]) =>
      path.endsWith('/records/light-app-audit-events.jsonl')
    )?.[1];
    expect(turnsJsonl).toBeDefined();
    expect(auditJsonl).toBeDefined();
    expect(lightAppAuditJsonl).toBeDefined();

    const exportedTurn = turnsJsonl!
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .find((record) => record.id === turnId);
    expect(exportedTurn?.delegatedBy).toEqual([expectedPerson]);

    const exportedWorkerAudits = auditJsonl!
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .filter((row) => row.turn_id === turnId && row.action === 'capability.admit');
    expect(exportedWorkerAudits.length).toBeGreaterThan(0);
    expect(JSON.parse(exportedWorkerAudits[0].delegated_by_json)).toEqual([
      expectedIntegration,
      expectedPerson,
    ]);

    const exportedAppAudits = lightAppAuditJsonl!
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .filter((row) => row.action === 'kernel.apps.create');
    expect(exportedAppAudits.length).toBeGreaterThan(0);
    expect(JSON.parse(exportedAppAudits[0].delegated_by_json)).toEqual([
      expectedIntegration,
      expectedPerson,
    ]);

    // Deciding test #5 (backup & restore): delegatedBy survives backup capture and restore.
    const backupId = allocateEntityId('wsbak');
    ok(
      await core.call(
        'workspace.backup-capture',
        { workspaceId, backupId, purpose: 'backup' },
        administrator.session
      )
    );
    ok(await core.call('workspace.archive', { workspaceId }, owner.session));
    ok(
      await core.call(
        'workspace.backup-restore',
        await reviewedRestore(core, workspaceId, backupId, administrator.session),
        administrator.session
      )
    );
    const restoredTurn = ok(await core.call('turn.read', task, owner.session));
    expect(restoredTurn.delegatedBy).toEqual([expectedPerson]);
    const restoredWorkerEvent = (await listWorkspaceAudit(core, workspaceId, owner)).find(
      (event) => event.turnId === turnId && event.action === 'capability.admit'
    );
    expect(restoredWorkerEvent?.actor).toEqual(expectedWorker);
    expect(restoredWorkerEvent?.delegatedBy).toEqual([expectedIntegration, expectedPerson]);
  }, 180_000);

  it('2. records Worker -> person when a person starts a Task in a session', async () => {
    const { core, host } = await openWorkers(seed);
    const { owner, workspaceId } = seed.team;
    host.worker = async (turn) => {
      await turn.start();
      await createAppAsWorker(turn);
      turn.say('Done.');
      accepted(await turn.finish());
    };
    const task = await startTask(core, workspaceId, owner);
    const completed = await endOfTask(core, host, task, owner);
    expect(completed.status).toBe('completed');
    expect(completed.triggerActor).toEqual({ kind: 'user', id: owner.userId });
    expect(completed.delegatedBy).toBeUndefined();

    const events = await listWorkspaceAudit(core, workspaceId, owner);
    const workerEvents = events.filter(
      (event) =>
        event.turnId === task.turnId &&
        ['capability.admit', 'capability.finish'].includes(event.action)
    );
    expect(workerEvents.length).toBeGreaterThanOrEqual(2);
    for (const event of workerEvents) {
      expect(event.actor).toEqual({
        kind: 'agent',
        id: WORKER_AGENT,
        responsibleUserId: owner.userId,
      });
      expect(event.delegatedBy).toEqual([{ kind: 'user', id: owner.userId }]);
    }
  }, 120_000);

  it('3a & 7. records Automation -> person, Worker -> Automation -> person, and same-agent repetition across automation.event-admit', async () => {
    const { core, host } = await openWorkers(seed);
    const { member, workspaceId } = seed.team;
    let pollTurnId = '';
    let eventTurnId = '';
    host.worker = async (turn) => {
      await turn.start();
      if (!pollTurnId) {
        pollTurnId = turn.lineage.turnId;
        await createAppAsWorker(turn);
        const admitted = await turn.tool('openkit-work', 'automation_event-admit', {
          eventKey: 'same-agent-hop',
          input: 'Handle the emitted event.',
        });
        accepted(admitted);
        const result = JSON.parse(admitted.text).result;
        expect(result.isError).not.toBe(true);
        eventTurnId = result.structuredContent.turnId as string;
      } else {
        await createAppAsWorker(turn);
        await askQuestion(turn, randomUUID());
      }
      turn.say('Handled.');
      accepted(await turn.finish());
    };

    const due = new Date(Date.now() + 3000).toISOString();
    const scheduled = await scheduleWork(core, workspaceId, member, due);
    const pollTask = await firstRun(core, workspaceId, member, scheduled);
    await endOfTask(core, host, pollTask, member);

    await eventually('the child event Turn finishes', async () => {
      if (!eventTurnId) return undefined;
      const events = await listWorkspaceAudit(core, workspaceId, member);
      return events.some(
        (event) => event.turnId === eventTurnId && event.action === 'capability.finish'
      )
        ? true
        : undefined;
    });

    const automationAttention = await eventually('automation attention row', async () => {
      const attention = ok(await core.call('attention.list', { workspaceId }, member.session));
      return (
        attention.items as {
          readonly turnId?: string;
          readonly origin?: {
            readonly startedBy?: { readonly kind?: string };
            readonly viewerStartedRun?: boolean | null;
            readonly viewerCausedHandoff?: boolean | null;
          };
        }[]
      ).find((item) => item.turnId === eventTurnId);
    });
    expect(automationAttention.origin).toMatchObject({
      startedBy: { kind: 'automation' },
      viewerStartedRun: null,
      viewerCausedHandoff: false,
    });

    const expectedPerson = { kind: 'user', id: member.userId };
    const expectedAutomation = {
      kind: 'automation',
      id: scheduled.automationId,
      responsibleUserId: member.userId,
    };
    const expectedWorker = {
      kind: 'agent',
      id: WORKER_AGENT,
      responsibleUserId: member.userId,
    };

    const pollTurn = ok(await core.call('turn.read', { ...pollTask }, member.session));
    expect(pollTurn.triggerActor).toEqual(expectedAutomation);
    expect(pollTurn.delegatedBy).toEqual([expectedPerson]);

    const events = await listWorkspaceAudit(core, workspaceId, member);
    const fireEvent = events.find(
      (event) => event.action === 'automation.fire' && event.turnId === pollTask.turnId
    );
    expect(fireEvent?.actor).toEqual(expectedAutomation);
    expect(fireEvent?.delegatedBy).toEqual([expectedPerson]);

    const pollWorkerEvent = events.find(
      (event) => event.turnId === pollTask.turnId && event.action === 'capability.admit'
    );
    expect(pollWorkerEvent?.actor).toEqual(expectedWorker);
    expect(pollWorkerEvent?.delegatedBy).toEqual([expectedAutomation, expectedPerson]);

    // Deciding test #7: same configured agent X stands both as actor and inside delegatedBy.
    const childWorkerEvent = events.find(
      (event) => event.turnId === eventTurnId && event.action === 'capability.admit'
    );
    expect(childWorkerEvent?.actor).toEqual(expectedWorker);
    expect(childWorkerEvent?.delegatedBy).toEqual([
      expectedAutomation,
      expectedWorker,
      expectedAutomation,
      expectedPerson,
    ]);
  }, 180_000);

  it('3b. records Goal Coordinator -> person and dispatched Worker -> Goal Coordinator -> person', async () => {
    const goal = await openGoal(seed, provider, (view) => {
      const planning = planFirst(view);
      if (planning) return planning;
      const { record, results } = view;
      return record.tasks.length + results.length === 0
        ? dispatchFor(record, 'Write the delegated guide.')
        : { text: 'Given.' };
    });
    await goal.decide('goal.plan.approve');
    const worker = await goal.worker();
    goal.host.exported = (path, turn) =>
      path.endsWith('report.md') ? Buffer.from('Delegated guide.') : turn.transcript(path);
    expect(await useTool(worker, SUBMIT, reportOf(worker))).not.toHaveProperty('code');
    await askQuestion(worker, randomUUID());
    worker.say('Guide handed in.');
    accepted(await worker.finish());
    const { owner, administrator, workspaceId } = seed.team;
    const goalCore = goal.core();
    await endOfTask(
      goalCore,
      goal.host,
      {
        workspaceId,
        threadId: worker.lineage.threadId,
        turnId: worker.lineage.turnId,
      },
      owner
    );

    const expectedPerson = { kind: 'user', id: owner.userId };
    const expectedCoordinator = {
      kind: 'agent',
      id: 'goal-coordinator',
      responsibleUserId: owner.userId,
    };
    const expectedWorker = {
      kind: 'agent',
      id: WORKER_AGENT,
      responsibleUserId: owner.userId,
    };

    const ownerAttention = ok(
      await goalCore.call('attention.list', { workspaceId }, owner.session)
    );
    const goalTaskAttention = (
      ownerAttention.items as {
        readonly turnId?: string;
        readonly origin?: {
          readonly startedBy?: unknown;
          readonly viewerStartedRun?: boolean | null;
          readonly viewerCausedHandoff?: boolean | null;
          readonly viewerWaitsOn?: boolean;
        };
      }[]
    ).find((item) => item.turnId === worker.lineage.turnId);
    expect(goalTaskAttention?.origin).toMatchObject({
      startedBy: expectedCoordinator,
      viewerStartedRun: null,
      viewerCausedHandoff: null,
      viewerWaitsOn: true,
    });

    const adminAttention = ok(
      await goalCore.call('attention.list', { workspaceId }, administrator.session)
    );
    const adminGoalTaskAttention = (
      adminAttention.items as {
        readonly turnId?: string;
        readonly origin?: {
          readonly startedBy?: unknown;
          readonly viewerStartedRun?: boolean | null;
          readonly viewerCausedHandoff?: boolean | null;
          readonly viewerWaitsOn?: boolean;
        };
      }[]
    ).find((item) => item.turnId === worker.lineage.turnId);
    expect(adminGoalTaskAttention?.origin).toMatchObject({
      startedBy: expectedCoordinator,
      viewerStartedRun: null,
      viewerCausedHandoff: null,
      viewerWaitsOn: false,
    });

    const taskTurn = ok(
      await goalCore.call(
        'turn.read',
        {
          workspaceId,
          threadId: worker.lineage.threadId,
          turnId: worker.lineage.turnId,
        },
        owner.session
      )
    );
    expect(taskTurn.triggerActor).toEqual(expectedCoordinator);
    expect(taskTurn.delegatedBy).toEqual([expectedPerson]);

    const events = await listWorkspaceAudit(goalCore, workspaceId, owner);
    const dispatchEvent = events.find(
      (event) => event.action === 'goal.task.dispatch' && event.turnId === worker.lineage.turnId
    );
    expect(dispatchEvent?.actor).toEqual(expectedCoordinator);
    expect(dispatchEvent?.delegatedBy).toEqual([expectedPerson]);

    const workerEvent = events.find(
      (event) => event.turnId === worker.lineage.turnId && event.action === 'capability.admit'
    );
    expect(workerEvent?.actor).toEqual(expectedWorker);
    expect(workerEvent?.delegatedBy).toEqual([expectedCoordinator, expectedPerson]);
  }, 180_000);

  it('6. links a Worker Vault secret use Audit event to its allowing PermissionDecision with delegatedBy (#1021)', async () => {
    const { core, host } = await openWorkersWithSecret(seed, secret);
    const { administrator, owner, workspaceId } = seed.team;
    const { token, tokenId } = await issueToken(core, administrator, owner, {
      scope: 'workspace',
      workspaceIds: [workspaceId],
      forMcpClient: true,
    });
    const agent = await connectAgent(core, token);
    const { id: threadId } = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Vault secret work', visibility: 'workspace' },
        owner.session
      )
    );
    host.worker = completeTurn;
    const started = await agent.use('task_start', {
      workspaceId,
      threadId,
      input: 'Use the workspace secret file.',
      requestId: randomUUID(),
    });
    expect(started.refused, started.texts[0]).toBe(false);
    const task = { workspaceId, threadId, turnId: started.answer.turn.id as string };
    const completed = await endOfTask(core, host, task, owner);
    expect(completed.status).toBe('completed');

    const events = await listWorkspaceAudit(core, workspaceId, administrator);
    const resolveEvent = events.find((event) => event.action === 'vault.resolve');
    expect(resolveEvent).toBeDefined();
    expect(resolveEvent?.actor).toEqual({
      kind: 'agent',
      id: WORKER_AGENT,
      responsibleUserId: owner.userId,
    });
    expect(resolveEvent?.delegatedBy).toEqual([
      { kind: 'integration', id: tokenId, responsibleUserId: owner.userId },
      { kind: 'user', id: owner.userId },
    ]);
    expect(resolveEvent?.permissionDecisionId).toBeTruthy();

    const { permissionDecisions } = ok(
      await core.call(
        'permission.workspace-list',
        { workspaceId, limit: 200 },
        administrator.session
      )
    );
    const linked = (
      permissionDecisions as {
        readonly decisionId: string;
        readonly action: string;
        readonly result: string;
      }[]
    ).find((decision) => decision.decisionId === resolveEvent?.permissionDecisionId);
    expect(linked).toMatchObject({ action: 'vault.use', result: 'allow' });
  }, 120_000);

  it('starts a Goal Task for a server administrator via Web session or server-admin Token, displays Coordinator on the dashboard, and refuses waiting work after Token revocation', async () => {
    seed.needHost();
    const { workspaceId, owner, administrator } = seed.team;
    const goalScript = (view: Parameters<Parameters<typeof openGoal>[2]>[0]) =>
      planFirst(view) ??
      (view.record.tasks.length + view.results.length === 0
        ? dispatchFor(view.record, 'Write the administrator guide.')
        : { text: 'Given.' });

    // 1. Administrator Web session (even when also joined as a Workspace member, matching probe-admin-goal-task).
    const adminGoal = await openGoal(seed, provider, goalScript, administrator);
    await joinWorkspace(adminGoal.core(), workspaceId, owner, administrator);
    await adminGoal.decide('goal.plan.approve');
    const sessionWorker = await adminGoal.worker();
    expect(sessionWorker.input).toContain('Write the administrator guide.');
    const taskDashboard = ok(
      await adminGoal
        .core()
        .call(
          'thread.dashboard',
          { workspaceId, threadId: sessionWorker.lineage.threadId },
          administrator.session
        )
    );
    expect(taskDashboard.participants).toEqual(
      expect.arrayContaining([
        { kind: 'agent', id: 'goal-coordinator', displayName: 'Coordinator' },
      ])
    );
    accepted(await sessionWorker.finish());

    // 2. Administrator server-admin Token: Goal Task starts while active.
    const routeGoalScript = (goalId: string, script: typeof goalScript): (() => void) => {
      const previous = provider.answer;
      provider.answer = (request) => {
        const userMessage = request.body.messages.findLast(
          ({ role }: { role: string }) => role === 'user'
        );
        const content =
          typeof userMessage?.content === 'string'
            ? userMessage.content
            : userMessage?.content?.map(({ text = '' }: { text?: string }) => text).join('');
        try {
          const parsed = JSON.parse(content ?? '') as { goal?: { goalId?: string } };
          if (parsed.goal?.goalId === goalId) {
            const results = request.body.messages
              .filter(({ role }: { role: string }) => role === 'tool')
              .map(({ content: toolContent }: { content: string | { text?: string }[] }) => {
                const text =
                  typeof toolContent === 'string'
                    ? toolContent
                    : toolContent.map(({ text: part = '' }) => part).join('');
                try {
                  return JSON.parse(text);
                } catch {
                  return text;
                }
              });
            return script({ record: parsed as never, results });
          }
        } catch {
          // Not a Goal Coordinator prompt.
        }
        return previous(request);
      };
      return () => {
        provider.answer = previous;
      };
    };

    const core = adminGoal.core();
    const { token: activeAdminToken } = await issueToken(core, administrator, administrator, {
      scope: 'server-admin',
    });
    const activeTokenReqId = randomUUID();
    const activeTokenGoalId = `g_${activeTokenReqId}`;
    const restoreActiveRoute = routeGoalScript(activeTokenGoalId, goalScript);
    try {
      const { goal: tokenGoal } = ok(
        await core.call(
          'goal.create',
          { workspaceId, intent: 'Write one file via admin token' },
          { authorization: `Bearer ${activeAdminToken}` },
          activeTokenReqId
        )
      );
      const tokenGoalAddress = {
        workspaceId,
        goalId: tokenGoal.goalId,
        threadId: tokenGoal.threadId,
      };
      const pendingTokenPlan = await eventually(
        'pending plan for admin-token Goal',
        async () => {
          const view = ok(await core.call('goal.read', tokenGoalAddress, administrator.session));
          return view.requests.find(
            (req: { state: string; operation: string }) =>
              req.state === 'pending' && req.operation === 'goal.plan.approve'
          );
        },
        adminGoal.host
      );
      ok(
        await core.call(
          'goal.plan.approve',
          {
            ...tokenGoalAddress,
            pendingRequestId: pendingTokenPlan.requestId,
            decision: 'granted',
          },
          administrator.session
        )
      );
      const tokenWorker = await eventually(
        'Worker for admin-token Goal',
        async () => {
          const view = ok(await core.call('goal.read', tokenGoalAddress, administrator.session));
          const threads = view.tasks.map(({ threadId }: { threadId: string }) => threadId);
          return adminGoal.host.turns.find((turn) => threads.includes(turn.lineage.threadId));
        },
        adminGoal.host
      );
      expect(tokenWorker.input).toContain('Write the administrator guide.');
      accepted(await tokenWorker.finish());
    } finally {
      restoreActiveRoute();
    }

    // 3. Revoked server-admin Token stops a queued Goal Task from starting once the Host connects.
    const { core: heldCore, host: heldHost } = await openBeforeTheHost(seed);
    await joinWorkspace(heldCore, workspaceId, owner, administrator);
    const { token: revocableAdminToken, tokenId: revocableAdminTokenId } = await issueToken(
      heldCore,
      administrator,
      administrator,
      { scope: 'server-admin' }
    );
    const heldReqId = randomUUID();
    const heldGoalId = `g_${heldReqId}`;
    const restoreHeldRoute = routeGoalScript(heldGoalId, goalScript);
    try {
      const { goal: heldGoal } = ok(
        await heldCore.call(
          'goal.create',
          { workspaceId, intent: 'Stop once admin token is revoked' },
          { authorization: `Bearer ${revocableAdminToken}` },
          heldReqId
        )
      );
      const heldAddress = { workspaceId, goalId: heldGoal.goalId, threadId: heldGoal.threadId };
      const pendingHeldPlan = await eventually(
        'pending plan for revocable admin-token Goal',
        async () => {
          const view = ok(await heldCore.call('goal.read', heldAddress, administrator.session));
          return view.requests.find(
            (req: { state: string; operation: string }) =>
              req.state === 'pending' && req.operation === 'goal.plan.approve'
          );
        }
      );
      ok(
        await heldCore.call(
          'goal.plan.approve',
          { ...heldAddress, pendingRequestId: pendingHeldPlan.requestId, decision: 'granted' },
          administrator.session
        )
      );
      const queuedTask = await eventually('queued Task before revocation', async () => {
        const view = ok(await heldCore.call('goal.read', heldAddress, administrator.session));
        return view.tasks[0] as
          | { readonly threadId: string; readonly turns: readonly { readonly turnId: string }[] }
          | undefined;
      });
      const queuedTurnId = queuedTask.turns[0]!.turnId;

      // Revoke the administrator Token before connecting the Host.
      ok(
        await heldCore.call(
          'credential.revoke',
          { kind: 'access-token', id: revocableAdminTokenId },
          administrator.session
        )
      );
      await heldHost.connect();
      const failedTurn = await eventually(
        'queued Goal Task fails after admin token revocation',
        async () => {
          const turn = ok(
            await heldCore.call(
              'turn.read',
              { workspaceId, threadId: queuedTask.threadId, turnId: queuedTurnId },
              administrator.session
            )
          );
          return turn.status === 'failed' ? turn : undefined;
        },
        heldHost
      );
      expect(failedTurn.error?.code).toBe('workspace_access_denied');
      expect(heldHost.turns.filter((turn) => turn.lineage.turnId === queuedTurnId)).toHaveLength(0);
    } finally {
      restoreHeldRoute();
    }
  }, 240_000);
});

function coreOf(core: Core): Core {
  return core;
}
