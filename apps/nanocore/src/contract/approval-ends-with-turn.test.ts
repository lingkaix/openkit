// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { pendingResult } from '../runtime/openkit-work-tools.js';
import { BirdApp } from '../test-support/app-actions.js';
import { type Core, disposeCores, ok, startCore } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  endOfTask,
  eventually,
  seedWorkers,
  startTask,
  type WorkerSeed,
  workerTurn,
} from '../test-support/outside-host.js';
import {
  reportOf,
  restrictTool,
  runWorker,
  SUBMIT,
  useTool,
} from '../test-support/worker-tools.js';

const GENERATIVE = 'openkit-generative';
const NOTES = {
  format: 'openkit.light-app',
  schemaVersion: 1,
  title: 'Notes',
  purpose: 'Keep notes.',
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

let provider: ModelProvider;
let seed: WorkerSeed;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

/**
 * The next Turn that a person starts is the second one of the Thread, and it still carries the ended
 * request. A Turn that Core had started for that request would stand between them and would have taken it.
 */
async function expectNoRelaunch(
  core: Core,
  { host, task, owner }: Pick<Awaited<ReturnType<typeof runWorker>>, 'host' | 'task' | 'owner'>,
  approvalRequestId: string
) {
  const { workspaceId, threadId, turnId } = task;
  const next = await startTask(core, workspaceId, owner, threadId, 'Go on.');
  const { input } = await workerTurn(host, next);
  const turns = host.turns.filter(({ lineage }) => lineage.threadId === threadId);
  expect(turns.map(({ lineage }) => lineage.turnId)).toEqual([turnId, next.turnId]);
  expect(input).toContain(approvalRequestId);
}

it('a held receipt says first that the call did not run and does not tell what the person decided, in both variants', () => {
  for (const endsWithTurn of [false, true]) {
    const approval = pendingResult('approval', 'req-1', endsWithTurn).nextStep as string;
    expect(approval.startsWith('OpenKit did not run this call.')).toBe(true);
    expect(approval).toContain('Do not report the call as done');
    expect(approval).toContain('does not tell you what the person decided');
    const input = pendingResult('user-input', 'req-2', endsWithTurn).nextStep as string;
    expect(input.startsWith('OpenKit sent this question to a person.')).toBe(true);
    expect(input).toContain('This result is not the answer');
    expect(input).toContain('Do not report the question as answered');
  }
});

it('A-POL-106: ends an open openkit-work approval when its Turn completes normally, refuses later decisions, and does not relaunch the Worker', async () => {
  const { core, host, files, worker, task, owner, workspaceId, read } = await runWorker(
    await restrictTool(seed, SUBMIT, 'require_approval')
  );
  files.set('report.md', Buffer.from('# Draft'));
  const pending = await useTool(worker, SUBMIT, reportOf(worker), 1);
  expect(pending).toEqual({
    status: 'pending-approval',
    requestId: expect.any(String),
    nextStep: expect.stringContaining('This request ends when this Turn ends.'),
  });
  expect(await useTool(worker, SUBMIT, reportOf(worker), 1)).toEqual(pending);
  const approvalRequestId = pending.requestId as string;
  const { threadId, turnId } = task;

  expect((await read('attention.list')).items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        kind: 'approval',
        source: expect.objectContaining({ approvalRequestId }),
      }),
    ])
  );

  accepted(await worker.finish());
  await endOfTask(core, host, task, owner);

  expect((await read('attention.list')).items).toEqual([]);
  const dashboard = await read('thread.dashboard', { threadId });
  expect(dashboard.pendingRequests).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        requestId: approvalRequestId,
        state: 'ended',
        ending: 'invalidated',
        invalidatingEvent: 'turn_ended',
        disposition: 'denied-not-executed',
        canRespond: false,
      }),
    ])
  );

  for (const decision of ['granted', 'denied'] as const) {
    const requestId = randomUUID();
    const reply = await core.call(
      'approval.respond',
      { workspaceId, threadId, turnId, approvalRequestId, decision, requestId },
      owner.session,
      requestId
    );
    expect(reply.status, reply.raw).toBe(409);
    expect(reply.body).toMatchObject({ code: 'pending_request_already_decided' });
  }
  expect((await read('artifact.list')).items).toEqual([]);
  await expectNoRelaunch(core, { host, task, owner }, approvalRequestId);
});

it('A-POL-106: ends an open non-Action openkit-generative approval when its Turn completes normally, while keeping an Action approval open', async () => {
  const restrictedApp = await restrictTool(
    seed,
    'kernel_apps_create',
    'require_approval',
    GENERATIVE
  );
  const { core, host, worker, task, owner, workspaceId, read } = await runWorker(restrictedApp);
  const reply = await worker.tool(GENERATIVE, 'kernel_apps_create', NOTES, 1);
  accepted(reply);
  const held = JSON.parse(reply.text).result.structuredContent;
  expect(held).toEqual({
    status: 'pending-approval',
    requestId: expect.any(String),
    nextStep: expect.stringContaining('This request ends when this Turn ends.'),
  });
  const repeatedReply = await worker.tool(GENERATIVE, 'kernel_apps_create', NOTES, 1);
  accepted(repeatedReply);
  expect(JSON.parse(repeatedReply.text).result.structuredContent).toEqual(held);
  const approvalRequestId = held.requestId as string;
  const { threadId, turnId } = task;

  accepted(await worker.finish());
  await endOfTask(core, host, task, owner);

  expect((await read('attention.list')).items).toEqual([]);
  expect((await read('thread.dashboard', { threadId })).pendingRequests).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        requestId: approvalRequestId,
        state: 'ended',
        ending: 'invalidated',
        invalidatingEvent: 'turn_ended',
        canRespond: false,
      }),
    ])
  );
  const decideId = randomUUID();
  const decided = await core.call(
    'approval.respond',
    {
      workspaceId,
      threadId,
      turnId,
      approvalRequestId,
      decision: 'granted',
      requestId: decideId,
    },
    owner.session,
    decideId
  );
  expect(decided.status, decided.raw).toBe(409);
  expect(decided.body).toMatchObject({ code: 'pending_request_already_decided' });
  expect((await read('kernel.apps.list')).items).toEqual([]);

  // Negative control: action_call still survives normal completion and executes once when approved.
  const restrictedAction = await restrictTool(seed, 'action_call', 'require_approval', GENERATIVE);
  const actionRun = await runWorker(restrictedAction);
  const birds = await BirdApp.create(actionRun.core, actionRun.workspaceId, actionRun.owner);
  const { items: actions } = ok(
    await actionRun.core.call(
      'action.search',
      { workspaceId: actionRun.workspaceId, query: 'birds', limit: 5 },
      actionRun.owner.session
    )
  );
  const [{ key, version, bindingRevision }] = actions;
  const mark = randomUUID();
  const actionReply = await actionRun.worker.tool(
    GENERATIVE,
    'action_call',
    { key, version, bindingRevision, arguments: { kind: mark } },
    1
  );
  accepted(actionReply);
  const actionHeld = JSON.parse(actionReply.text).result.structuredContent;
  expect(actionHeld).toEqual({
    status: 'pending-approval',
    requestId: expect.any(String),
    nextStep: expect.stringContaining('The outcome arrives as input of a later Turn.'),
  });
  const repeatedActionReply = await actionRun.worker.tool(
    GENERATIVE,
    'action_call',
    { key, version, bindingRevision, arguments: { kind: mark } },
    1
  );
  accepted(repeatedActionReply);
  expect(JSON.parse(repeatedActionReply.text).result.structuredContent).toEqual(actionHeld);
  // Questions also outlive their Turn and keep the later-Turn wording, including on repeat.
  const questionInput = {
    requestId: randomUUID(),
    prompt: 'Confirm the bird count.',
    questions: [
      {
        id: 'count',
        header: 'Count',
        question: 'How many?',
        options: null,
        isOther: true,
        isSecret: false,
      },
    ],
  };
  const questionHeld = await useTool(actionRun.worker, 'work_input_request', questionInput, 2);
  expect(questionHeld).toEqual({
    status: 'pending-input',
    requestId: questionInput.requestId,
    nextStep: expect.stringContaining('The outcome arrives as input of a later Turn.'),
  });
  expect(await useTool(actionRun.worker, 'work_input_request', questionInput, 2)).toEqual(
    questionHeld
  );
  accepted(await actionRun.worker.finish());
  await endOfTask(actionRun.core, actionRun.host, actionRun.task, actionRun.owner);

  const actionDashboard = await actionRun.read('thread.dashboard', {
    threadId: actionRun.task.threadId,
  });
  expect(actionDashboard.pendingRequests).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        requestId: actionHeld.requestId,
        state: 'pending',
        canRespond: true,
      }),
    ])
  );
  const actionDecideId = randomUUID();
  ok(
    await actionRun.core.call(
      'approval.respond',
      {
        workspaceId: actionRun.workspaceId,
        threadId: actionRun.task.threadId,
        turnId: actionRun.task.turnId,
        approvalRequestId: actionHeld.requestId,
        decision: 'granted',
        requestId: actionDecideId,
      },
      actionRun.owner.session,
      actionDecideId
    )
  );
  const next = await eventually(
    'the Turn that receives the approved Action result',
    async () =>
      actionRun.host.turns.find(({ lineage }) => lineage.turnId !== actionRun.task.turnId),
    actionRun.host
  );
  expect(next.input).toContain(mark);
  expect((await birds.in(actionRun.core).records()).map(({ data }) => data.kind)).toContain(mark);
});

it('A-POL-106: ends an open Turn-bound approval when the Turn is interrupted or when Core restarts after a crash, without relaunching the Worker', async () => {
  // Interrupted by the user.
  const interrupted = await runWorker(await restrictTool(seed, SUBMIT, 'require_approval'));
  interrupted.files.set('report.md', Buffer.from('# Stop'));
  const stoppedPending = await useTool(interrupted.worker, SUBMIT, reportOf(interrupted.worker), 1);
  const stoppedApprovalId = stoppedPending.requestId as string;
  ok(
    await interrupted.core.call(
      'turn.interrupt',
      { ...interrupted.task },
      interrupted.owner.session
    )
  );
  expect(
    (await endOfTask(interrupted.core, interrupted.host, interrupted.task, interrupted.owner))
      .status
  ).toBe('interrupted');
  expect(
    (await interrupted.read('thread.dashboard', { threadId: interrupted.task.threadId }))
      .pendingRequests
  ).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        requestId: stoppedApprovalId,
        state: 'ended',
        ending: 'invalidated',
        invalidatingEvent: 'turn_ended',
        canRespond: false,
      }),
    ])
  );
  const stoppedDecideId = randomUUID();
  const stoppedReply = await interrupted.core.call(
    'approval.respond',
    {
      ...interrupted.task,
      approvalRequestId: stoppedApprovalId,
      decision: 'granted',
      requestId: stoppedDecideId,
    },
    interrupted.owner.session,
    stoppedDecideId
  );
  expect(stoppedReply.status, stoppedReply.raw).toBe(409);
  expect(stoppedReply.body).toMatchObject({ code: 'pending_request_already_decided' });
  await expectNoRelaunch(interrupted.core, interrupted, stoppedApprovalId);

  // Crashed and restarted Core.
  const crashed = await runWorker(await restrictTool(seed, SUBMIT, 'require_approval'));
  crashed.files.set('report.md', Buffer.from('# Crash'));
  const crashPending = await useTool(crashed.worker, SUBMIT, reportOf(crashed.worker), 1);
  const crashApprovalId = crashPending.requestId as string;
  await crashed.core.kill();
  await crashed.host.disconnect();

  const restarted = await startCore({
    dataRoot: crashed.core.dataRoot,
    mode: 'server',
    identified: true,
  });
  await crashed.host.connect();
  const restartedDashboard = ok(
    await restarted.call(
      'thread.dashboard',
      { workspaceId: crashed.workspaceId, threadId: crashed.task.threadId },
      crashed.owner.session
    )
  );
  expect(restartedDashboard.turns[0]).toMatchObject({
    id: crashed.task.turnId,
    status: 'interrupted',
  });
  expect(restartedDashboard.pendingRequests).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        requestId: crashApprovalId,
        state: 'ended',
        ending: 'invalidated',
        invalidatingEvent: 'turn_ended',
        canRespond: false,
      }),
    ])
  );
  expect(
    ok(
      await restarted.call(
        'attention.list',
        { workspaceId: crashed.workspaceId },
        crashed.owner.session
      )
    ).items.filter(({ kind }: { kind: string }) => kind === 'approval')
  ).toEqual([]);
  const restartDecideId = randomUUID();
  const afterRestartReply = await restarted.call(
    'approval.respond',
    {
      ...crashed.task,
      approvalRequestId: crashApprovalId,
      decision: 'granted',
      requestId: restartDecideId,
    },
    crashed.owner.session,
    restartDecideId
  );
  expect(afterRestartReply.status, afterRestartReply.raw).toBe(409);
  expect(afterRestartReply.body).toMatchObject({ code: 'pending_request_already_decided' });
  expect(
    ok(
      await restarted.call(
        'artifact.list',
        { workspaceId: crashed.workspaceId },
        crashed.owner.session
      )
    ).items
  ).toEqual([]);
  await expectNoRelaunch(restarted, crashed, crashApprovalId);
});
