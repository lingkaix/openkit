// openkit-test-platform: posix
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { allocateEntityId, type Item, type Thread } from '@openkit/protocol';
import { extract, pack } from 'tar-stream';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { readAuditPage } from '../audit-events.js';
import { actionApprovalOperations } from '../history/action-approval-operations.js';
import { QUICK_CHAT_AGENT_ID } from '../history/core-agent-ids.js';
import { conversationAnswerId } from '../history/core-run-turns.js';
import { workspaceHistory } from '../history/work-history.js';
import { createThread, createTurn, endTurn } from '../history/work-history-writes.js';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import {
  applyStandingConfig,
  type Caller,
  type Core,
  copyRoot,
  disposeCores,
  fixtureRoot,
  joinWorkspace,
  ok,
  openSession,
  readStandingConfig,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { workerDelegation } from '../test-support/goal-work.js';
import { restrictThread } from '../test-support/governed-change.js';
import {
  configureModelProvider,
  lastToolResult,
  type ModelProvider,
  standInProviderFields,
  startModelProvider,
  withStandInRoutes,
} from '../test-support/model-provider-stub.js';
import { closeAgents, connectAgent, issueToken } from '../test-support/outside-agent.js';
import { seedWorkers } from '../test-support/outside-host.js';
import { runWorker, useTool } from '../test-support/worker-tools.js';
import { page } from '../test-support/workspace-content.js';
import { shutdownAllCoreStorageClients } from './core-write-entry.js';
import { CORE_CALLER } from './storage-caller.js';

let team: Awaited<ReturnType<typeof seedTeam>>;
let seed: string;
let core: Core;
let sharedCore: Core | null = null;
let provider: ModelProvider;
const start = () => startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
const finish = {
  toolCalls: [{ name: 'knowledge_notebook_update', arguments: { summary: 'Reviewed.' } }],
};
const FRESH_CORE_KEEP_TESTS = new Set([
  'refuses work after the teller loses Server authority (A-POL-80)',
  'admits the next Server maintenance after a stop during model work (KC-03)',
]);

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider();
  const setup = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
  await configureModelProvider(setup, team.administrator.session, provider);
  await setup.stop();
  seed = team.dataRoot;
  sharedCore = await startCore({
    dataRoot: await copyRoot(seed),
    mode: 'server',
    identified: true,
  });
});
beforeEach(async (context) => {
  provider.answer = () => ({ text: 'Understood.' });
  if (FRESH_CORE_KEEP_TESTS.has(context.task.name)) {
    team = { ...team, dataRoot: await copyRoot(seed) };
    core = await start();
  }
});
afterAll(async () => {
  await closeAgents();
  await shutdownAllCoreStorageClients();
  await disposeCores();
  await provider?.close();
});

async function openSharedWorkspace(name: string): Promise<{ core: Core; workspaceId: string }> {
  if (!sharedCore) throw new Error('Shared Core was not started in beforeAll.');
  const { id: workspaceId } = ok(
    await sharedCore.call('workspace.create', { name }, team.owner.session)
  );
  await joinWorkspace(sharedCore, workspaceId, team.owner, team.member);
  core = sharedCore;
  return { core: sharedCore, workspaceId: workspaceId as string };
}

async function openFreshCore(): Promise<{ core: Core; dataRoot: string }> {
  const dataRoot = await copyRoot(seed);
  team = { ...team, dataRoot };
  core = await start();
  return { core, dataRoot };
}

function tell(
  command: string,
  scope: object,
  content: string,
  caller: Caller,
  requestId = randomUUID()
) {
  return (as = caller) => core.call(command, { ...scope, content }, as, requestId);
}

async function busy(command: string, scope: object, caller: Caller) {
  const release = Promise.withResolvers<void>();
  const entering = Promise.withResolvers<void>();
  provider.answer = async () => {
    entering.resolve();
    await release.promise;
    return finish;
  };
  const result = core
    .call(command, { ...scope, instruction: 'Review the notebook.' }, caller)
    .catch(() => null);
  await Promise.race([
    entering.promise,
    result.then((reply) => {
      throw new Error(`Maintenance ended before model work: ${reply?.status}`);
    }),
  ]);
  return async () => {
    release.resolve();
    return result;
  };
}

// A-KNW-20, A-POL-4
it('stores each busy request once, then gives each person their own result', async () => {
  const { owner, member } = team;
  const { workspaceId } = await openSharedWorkspace('Busy tells per person');
  const scope = { workspaceId };
  const end = await busy('knowledge.maintain', scope, owner.session);
  const id = randomUUID();
  const first = tell('knowledge.tell', scope, 'First ferry at six.', owner.session, id);
  const other = tell('knowledge.tell', scope, 'Last ferry at ten.', member.session, id);
  const inputs: string[] = [];
  try {
    const kept = ok(await first());
    expect(kept).toMatchObject({
      outcome: 'kept',
      keptReason: 'busy',
      sourceId: expect.stringMatching(/^ks_/),
    });
    expect(kept.turnId).toBeUndefined();
    expect(ok(await first())).toEqual(kept);
    expect((await tell('knowledge.tell', scope, 'Changed.', owner.session, id)()).status).toBe(409);
    const second = ok(await other());
    expect(second.keptReason).toBe('busy');
    expect(second.sourceId).not.toBe(kept.sourceId);
    provider.answer = (request) => {
      if (lastToolResult(request) !== undefined) return finish;
      const input = JSON.stringify(request.body.messages);
      inputs.push(input);
      const early = input.includes('First ferry at six.');
      const path = early ? 'first.md' : 'last.md';
      const content = page('Ferry', early ? 'Six.' : 'Ten.', { kind: 'workspace', workspaceId }, [
        input.match(/source:ks_[\w-]+@sha256:[a-f0-9]{64}/)?.[0] ??
          `source:${(early ? kept : second).sourceId}`,
      ]);
      return {
        toolCalls: [
          { name: 'knowledge_notebook_edit', arguments: { changes: [{ path, content }] } },
        ],
      };
    };
    ok((await end())!);
    await expect
      .poll(
        async () => {
          const { items } = ok(
            await core.call('thread.items', { ...scope, threadId: kept.threadId }, owner.session)
          );
          return items
            .filter(
              (entry: { knowledgeMaintenanceResult?: object }) => entry.knowledgeMaintenanceResult
            )
            .map(
              (entry: { knowledgeMaintenanceResult: { outcome: string } }) =>
                entry.knowledgeMaintenanceResult.outcome
            );
        },
        { timeout: 30000 }
      )
      .toEqual(['no-change', 'review-required', 'review-required']);
    for (const [read, stored] of [
      [first, kept],
      [other, second],
    ] as const) {
      expect(ok(await read())).toMatchObject({
        outcome: 'review-required',
        sourceId: stored.sourceId,
      });
    }
    const a = ok(await first());
    const b = ok(await other());
    expect(a.turnId).not.toBe(b.turnId);
    expect(a.proposalId).not.toBe(b.proposalId);
    expect(
      inputs.map((text) => [
        text.includes('First ferry at six.'),
        text.includes('Last ferry at ten.'),
      ])
    ).toEqual([
      [true, false],
      [false, true],
    ]);
  } finally {
    await end();
  }
}, 60000);

// A-KNW-14
it('keeps a failed idle tell separate from a later follow-up and an explicit retry', async () => {
  const { owner } = team;
  const { workspaceId } = await openSharedWorkspace('Failed idle tell');
  const scope = { workspaceId };
  const idle = tell('knowledge.tell', scope, 'The dock is shut.', owner.session);
  provider.answer = () => ({ status: 503, message: 'Unavailable.' });
  const failed = ok(await idle());
  expect(failed.outcome).toBe('failed');
  const listed = ok(await core.call('knowledge.source.list', scope, owner.session)).items as {
    id: string;
  }[];
  expect(listed).toHaveLength(1);
  const id = listed[0]!.id;
  const end = await busy('knowledge.maintain', scope, owner.session);
  const later = tell('knowledge.tell', scope, 'The boat is open.', owner.session);
  try {
    const waiting = ok(await later());
    expect(ok(await idle())).toEqual(failed);
    let given = '';
    provider.answer = (request) => {
      given = JSON.stringify(request.body.messages);
      return finish;
    };
    await end();
    await expect
      .poll(async () => ok(await later()))
      .toMatchObject({ outcome: 'no-change', sourceId: waiting.sourceId });
    expect(given.includes('The boat is open.')).toBe(true);
    expect(given.includes('The dock is shut.')).toBe(false);
    expect(given.includes(id)).toBe(false);
    ok(
      await core.call(
        'knowledge.maintain',
        { workspaceId, instruction: 'Resume the failed request.', sourceIds: [id] },
        owner.session
      )
    );
    expect(given.includes(id)).toBe(true);
    expect(given.includes(waiting.sourceId)).toBe(false);
    expect(ok(await idle())).toEqual(failed);
  } finally {
    await end();
  }
}, 60000);

// A-KNW-14
it('passes over a troublesome Source only after a neighbour succeeds', async () => {
  const { owner } = team;
  const { workspaceId } = await openSharedWorkspace('Pass over troublesome source');
  const scope = { workspaceId };
  const end = await busy('knowledge.maintain', scope, owner.session);
  const old = tell('knowledge.tell', scope, 'Illegible position.', owner.session);
  const next = tell('knowledge.tell', scope, 'Meet at eight.', owner.session);
  try {
    const stuck = ok(await old());
    const later = ok(await next());
    let sawNeighbour = false;
    let skipEventsDuringNeighbour: unknown[] = [];
    let oldStateDuringNeighbour: Record<string, unknown> | undefined;
    provider.answer = async (request) => {
      const input = JSON.stringify(request.body.messages);
      if (input.includes('Illegible position.')) return { text: '' };
      if (input.includes('Meet at eight.')) {
        sawNeighbour = true;
        const duringAudit = ok(
          await core.call('audit.workspace-list', { workspaceId, limit: 100 }, owner.session)
        ).auditEvents as { action: string; resource: string }[];
        skipEventsDuringNeighbour = duringAudit.filter(
          (event) =>
            event.action === 'knowledge.maintenance.skip' &&
            event.resource === `knowledge-source:${stuck.sourceId}`
        );
        oldStateDuringNeighbour = ok(await old());
      }
      return finish;
    };
    await end();
    await expect
      .poll(async () => ok(await next()), { timeout: 30000 })
      .toMatchObject({ outcome: 'no-change', sourceId: later.sourceId });
    expect(sawNeighbour).toBe(true);
    expect(skipEventsDuringNeighbour).toEqual([]);
    expect(oldStateDuringNeighbour).toMatchObject({
      outcome: 'kept',
      keptReason: 'busy',
      sourceId: stuck.sourceId,
    });
    expect(ok(await old())).toMatchObject({
      outcome: 'kept',
      keptReason: 'passed-over',
      sourceId: stuck.sourceId,
    });
    const audit = ok(
      await core.call('audit.workspace-list', { workspaceId, limit: 100 }, owner.session)
    ).auditEvents;
    expect(audit).toContainEqual(
      expect.objectContaining({
        action: 'knowledge.maintenance.skip',
        resource: `knowledge-source:${stuck.sourceId}`,
      })
    );
  } finally {
    await end();
  }
}, 60000);

// A-POL-80
it('leaves the Source and reports the current refusal when the original credential is revoked', async () => {
  const { owner, member, administrator } = team;
  const { workspaceId } = await openSharedWorkspace('Revoked tell credential');
  const scope = { workspaceId };
  const issued = await issueToken(core, administrator, member, {
    scope: 'workspace',
    workspaceIds: [workspaceId],
  });
  const end = await busy('knowledge.maintain', scope, owner.session);
  const read = tell('knowledge.tell', scope, 'West gate.', {
    authorization: `Bearer ${issued.token}`,
  });
  try {
    const kept = ok(await read());
    expect(kept.keptReason).toBe('busy');
    let revoked = false;
    provider.answer = async (request) => {
      if (!lastToolResult(request)) {
        const content = page('West gate', 'Open.', { kind: 'workspace', workspaceId }, [
          `source:${kept.sourceId}`,
        ]);
        return {
          toolCalls: [
            {
              name: 'knowledge_notebook_edit',
              arguments: { changes: [{ path: 'gate.md', content }] },
            },
          ],
        };
      }
      ok(
        await core.call(
          'credential.revoke',
          { kind: 'access-token', id: issued.tokenId },
          administrator.session
        )
      );
      revoked = true;
      return finish;
    };
    await end();
    await expect
      .poll(async () => ok(await read(member.session)))
      .toMatchObject({ outcome: 'kept', keptReason: 'not-permitted', sourceId: kept.sourceId });
    expect(revoked).toBe(true);
    expect(
      ok(await core.call('knowledge.source.list', scope, member.session)).items
    ).toContainEqual(expect.objectContaining({ id: kept.sourceId }));
  } finally {
    await end();
  }
});

it('refuses work after the teller loses Server authority (A-POL-80)', async () => {
  const { administrator, member } = team;
  const issued = await issueToken(core, administrator, member, { scope: 'server-admin' });
  const admin = await openSession(core, 'member');
  const end = await busy('knowledge.server.maintain', {}, administrator.session);
  const read = tell('knowledge.server.tell', {}, 'Server hours.', admin.session);
  try {
    const kept = ok(await read());
    expect(kept.keptReason).toBe('busy');
    ok(
      await core.call(
        'credential.revoke',
        { kind: 'access-token', id: issued.tokenId },
        administrator.session
      )
    );
    provider.answer = () => finish;
    await end();
    await expect
      .poll(
        async () =>
          ok(await core.call('audit.server-list', { limit: 100 }, administrator.session))
            .auditEvents
      )
      .toContainEqual(
        expect.objectContaining({
          action: 'knowledge.server.tell',
          outcome: 'denied',
          resource: `knowledge-source:${kept.sourceId}`,
        })
      );
  } finally {
    await end();
  }
});

// A-KNW-20
it('keeps a busy Memory message through restart without passing it to another notebook', async () => {
  await openFreshCore();
  const { workspaceId, owner } = team;
  const scope = { workspaceId };
  ok(
    await core.call(
      'thread.create',
      { ...scope, name: 'Notes', visibility: 'private' },
      owner.session
    )
  );
  const end = await busy('memory.maintain', scope, owner.session);
  const read = tell('memory.tell', scope, 'Remember my favourite tea.', owner.session);
  const matchingPayloads: {
    overviews?: { scope?: string; pageId?: string }[];
    sources?: { sourceId?: string }[];
  }[] = [];
  try {
    const kept = ok(await read());
    expect(kept.keptReason).toBe('busy');
    await core.kill();
    provider.answer = (request) => {
      const userText = request.body.messages?.[1]?.content?.[0]?.text;
      if (typeof userText === 'string' && userText.includes('Remember my favourite tea.')) {
        matchingPayloads.push(JSON.parse(userText));
      }
      return finish;
    };
    core = await start();
    await expect
      .poll(async () => ok(await read()))
      .toMatchObject({ outcome: 'no-change', sourceId: kept.sourceId, threadId: kept.threadId });
    expect(matchingPayloads).toHaveLength(1);
    expect(matchingPayloads[0]?.overviews).toEqual([
      expect.objectContaining({
        scope: 'user',
        pageId: expect.stringContaining(`openkit:page/user/${owner.userId}/`),
      }),
    ]);
    expect(matchingPayloads[0]?.sources).toContainEqual(
      expect.objectContaining({ sourceId: kept.sourceId })
    );
    expect(ok(await core.call('memory.source.list', {}, owner.session)).items).toContainEqual(
      expect.objectContaining({ id: kept.sourceId })
    );
    expect(ok(await core.call('knowledge.source.list', scope, owner.session)).items).toEqual([]);
  } finally {
    await end();
    await core.stop();
  }
});

it('admits the next Server maintenance after a stop during model work (KC-03)', async () => {
  const caller = team.administrator.session;
  const end = await busy('knowledge.server.maintain', {}, caller);
  const check = tell('knowledge.server.tell', {}, 'Server maintenance at dawn.', caller);
  let sourceId: string;
  try {
    const kept = ok(await check());
    sourceId = kept.sourceId;
    expect(kept.keptReason).toBe('busy');
    await core.kill();
  } finally {
    await end();
  }
  let received = false;
  provider.answer = (request) => {
    received ||= JSON.stringify(request.body.messages).includes('Server maintenance at dawn.');
    return finish;
  };
  core = await start();
  await expect
    .poll(async () => ok(await check()), { timeout: 30000 })
    .toMatchObject({ outcome: 'no-change', sourceId });
  expect(received).toBe(true);
  expect(
    ok(await core.call('knowledge.server.maintain', { instruction: 'Review again.' }, caller))
      .outcome
  ).toBe('no-change');
});

// A-KNW-14, A-KNW-20
it('keeps tells through a Proposal revision and gives the next person separate runs when the batch is full', async () => {
  const { owner, member } = team;
  const { workspaceId } = await openSharedWorkspace('Proposal revision and batch split');
  const scope = { workspaceId };
  const content = page('Tickets', 'Two trips.', { kind: 'workspace', workspaceId });
  provider.answer = (request) =>
    lastToolResult(request) === undefined
      ? {
          toolCalls: [
            {
              name: 'knowledge_notebook_edit',
              arguments: { changes: [{ path: 'tickets.md', content }] },
            },
          ],
        }
      : finish;
  const draft = ok(
    await core.call(
      'knowledge.maintain',
      { workspaceId, instruction: 'Draft a page.' },
      owner.session
    )
  );
  expect(draft.outcome).toBe('review-required');
  const end = await busy(
    'knowledge.maintain',
    { workspaceId, proposalId: draft.proposalId },
    owner.session
  );
  const held = tell('knowledge.tell', scope, 'Unclear timetable.', owner.session);
  const correction = tell('knowledge.tell', scope, 'Revised timetable.', owner.session);
  // One small tell clears prior failure lookback so the two 33 KiB tells exercise the 64 KiB batch limit alone.
  const intro = tell('knowledge.tell', scope, 'Intro timetable.', member.session);
  const morning = tell(
    'knowledge.tell',
    scope,
    `Morning timetable.${'m'.repeat(33000)}`,
    member.session
  );
  const evening = tell(
    'knowledge.tell',
    scope,
    `Evening timetable.${'e'.repeat(33000)}`,
    member.session
  );
  try {
    for (const send of [held, correction, intro, morning, evening])
      expect(ok(await send()).keptReason).toBe('busy');
    const received: string[][] = [];
    let unavailable = true;
    provider.answer = (request) => {
      const input = JSON.stringify(request.body.messages);
      const names = ['Unclear', 'Revised', 'Intro', 'Morning', 'Evening'].filter((name) =>
        input.includes(`${name} timetable.`)
      );
      received.push(names);
      if (unavailable && names.includes('Unclear')) {
        if (names.includes('Revised')) return { text: '' };
        unavailable = false;
        return { status: 400, message: 'Model setting refused.' };
      }
      return finish;
    };
    expect(ok((await end())!).outcome).toBe('no-change');
    await expect
      .poll(async () => ok(await evening()).outcome, { timeout: 30000 })
      .toBe('no-change');
    expect(ok(await intro()).outcome).toBe('no-change');
    expect(ok(await morning()).outcome).toBe('no-change');
    expect(ok(await held()).keptReason).toBe('busy');
    expect(ok(await correction()).keptReason).toBe('busy');
    const ownerNames = new Set(['Unclear', 'Revised']);
    const memberNames = new Set(['Intro', 'Morning', 'Evening']);
    for (const batch of received) {
      const hasOwner = batch.some((name) => ownerNames.has(name));
      const hasMember = batch.some((name) => memberNames.has(name));
      expect(hasOwner && hasMember).toBe(false);
      expect(batch.includes('Morning') && batch.includes('Evening')).toBe(false);
    }
    const ownerBatches = received.filter((batch) => batch.some((name) => ownerNames.has(name)));
    const combinedOwnerIndex = ownerBatches.findIndex(
      (batch) => batch.includes('Unclear') && batch.includes('Revised')
    );
    expect(combinedOwnerIndex).toBeGreaterThanOrEqual(0);
    const soloUnclearIndex = ownerBatches.findIndex(
      (batch, index) => index > combinedOwnerIndex && batch.length === 1 && batch[0] === 'Unclear'
    );
    expect(soloUnclearIndex).toBeGreaterThan(combinedOwnerIndex);
    expect(received).toContainEqual(['Morning']);
    expect(received).toContainEqual(['Evening']);
  } finally {
    await end();
  }
});

// A-KNW-14
it('admits just one of two tells competing for the last of 256 places, and still answers a repeat', async () => {
  await openFreshCore();
  const { workspaceId, owner } = team;
  const scope = { workspaceId };
  const send = (text: string) => tell('knowledge.tell', scope, text, owner.session);
  const end = await busy('knowledge.maintain', scope, owner.session);
  try {
    const check = send('First note.');
    const first = ok(await check());
    expect(first.keptReason).toBe('busy');
    for (let startIndex = 1; startIndex < 255; startIndex += 16) {
      const batch: Promise<void>[] = [];
      for (let i = startIndex; i < Math.min(startIndex + 16, 255); i++) {
        batch.push(
          send(`Queued note ${i}.`)().then((reply) => {
            expect(ok(reply).keptReason).toBe('busy');
          })
        );
      }
      await Promise.all(batch);
    }
    const final = await Promise.all([send('Next note.')(), send('Last note.')()]);
    expect(final.map((r) => r.status).sort()).toEqual([200, 409]);
    const conflict = final.find((r) => r.status === 409);
    expect(conflict?.body?.code).toBe('thread_busy');
    expect(conflict?.raw).toContain('256 messages');
    expect(ok(await check())).toMatchObject({ sourceId: first.sourceId, keptReason: 'busy' });
    expect(ok(await core.call('knowledge.source.list', scope, owner.session)).items.length).toBe(
      256
    );
  } finally {
    await core.kill();
    await end();
  }
}, 300000);

// A-KNW-20
it('refuses a busy tell by a Worker and a Goal Coordinator without storing it', async () => {
  const active = await runWorker(await seedWorkers(provider));
  core = active.core;
  const { workspaceId, owner, host, worker, read } = active;
  const end = await busy('knowledge.maintain', { workspaceId }, owner.session);
  try {
    const workerResult = await useTool(worker, 'knowledge_tell', { content: 'First boat.' });
    let coordinatorCode: string | undefined;
    provider.answer = (request) => {
      const result = lastToolResult(request) as { code?: unknown } | undefined;
      if (result === undefined)
        return { toolCalls: [{ name: 'knowledge_tell', arguments: { content: 'Last boat.' } }] };
      coordinatorCode = typeof result.code === 'string' ? result.code : undefined;
      return { text: 'Finished.' };
    };
    const requestId = randomUUID();
    ok(
      await core.call(
        'goal.create',
        {
          workspaceId,
          intent: 'Write one file.',
          delegation: workerDelegation(workspaceId, `g_${requestId}`),
        },
        owner.session,
        requestId
      )
    );
    await expect.poll(() => coordinatorCode, { timeout: 15000 }).toBeDefined();
    expect([
      workerResult.code,
      coordinatorCode,
      (await read('knowledge.source.list')).items.length,
    ]).toEqual(['thread_busy', 'thread_busy', 0]);
  } finally {
    provider.answer = () => finish;
    await end();
    await core.stop();
    await host.disconnect();
  }
}, 90000);

// A-POL-80
it('checks the current mode on restart for a tell kept in local mode', async () => {
  const dataRoot = join(await fixtureRoot(), 'data');
  const local = () => startCore({ dataRoot, mode: 'local', identified: true });
  core = await local();
  try {
    const server = { scopeKind: 'server' as const, ownerId: 'server' };
    const profile = {
      schemaVersion: 2,
      ...standInProviderFields(provider),
      credentialSource: { kind: 'none' },
    };
    const providerKey = { ...server, kind: 'provider', instanceId: profile.id };
    const gatewayKey = { ...server, kind: 'gateway', instanceId: 'default' };
    const providerHead = await readStandingConfig(core, {}, providerKey);
    const gatewayHead = await readStandingConfig(core, {}, gatewayKey);
    const routed = withStandInRoutes(gatewayHead.document);
    const providerApplied = await applyStandingConfig(
      core,
      {},
      providerKey,
      profile,
      providerHead,
      'Route local notebook maintenance to the test provider.'
    );
    const gatewayApplied = await applyStandingConfig(
      core,
      {},
      gatewayKey,
      routed,
      gatewayHead,
      'Route local notebook maintenance to the test provider.'
    );
    await core.stop();
    core = await local();
    expect(await readStandingConfig(core, {}, providerKey)).toMatchObject({
      currentRevisionId: providerApplied.currentRevisionId,
      document: profile,
    });
    expect(await readStandingConfig(core, {}, gatewayKey)).toMatchObject({
      currentRevisionId: gatewayApplied.currentRevisionId,
      document: routed,
    });
    const end = await busy('knowledge.server.maintain', {}, {});
    let kept: { sourceId: string; keptReason: string };
    try {
      kept = ok(await tell('knowledge.server.tell', {}, 'Harbour schedule.', {})());
      expect(kept.keptReason).toBe('busy');
      await core.kill();
    } finally {
      await end();
    }
    let received = false;
    provider.answer = (request) => {
      received ||= JSON.stringify(request.body.messages).includes('Harbour schedule.');
      return finish;
    };
    // The local deployment has no Server administrator session; stop Core and read the retained denial through the Audit owner.
    const readServerOutcome = async () => {
      await core.stop();
      try {
        const pageResult = await readAuditPage(
          dataRoot,
          null,
          CORE_CALLER,
          { filter: {}, limit: 100 },
          actionApprovalOperations.ops.auditPage
        );
        const match = pageResult.events.find(
          (event) =>
            event.action === 'knowledge.server.tell' &&
            event.resource === `knowledge-source:${kept.sourceId}`
        );
        return match?.outcome ?? (received ? 'received' : undefined);
      } finally {
        await shutdownAllCoreStorageClients();
      }
    };
    let outcome: string | undefined;
    for (let attempt = 0; attempt < 5 && outcome === undefined; attempt++) {
      core = await startCore({ dataRoot, mode: 'server', identified: true });
      // Allow the startup follow-up scan to write its Audit decision before stopping Core cleanly.
      await new Promise((resolve) => setTimeout(resolve, 1000));
      outcome = await readServerOutcome();
    }
    expect(outcome).toBe('denied');
    expect(received).toBe(false);
  } finally {
    await shutdownAllCoreStorageClients();
    await core.stop();
  }
}, 60000);

// A shared conversation with the Assistant may continue but cannot be opened through public operations.
// Seed two retained shared conversations through the History owner while Core is stopped.
async function seedRetainedSharedConversation(
  dataRoot: string,
  workspaceId: string,
  name: string,
  userId: string
): Promise<{ threadId: string; seedTurnId: string }> {
  const history = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);
  const at = '2026-12-01T00:00:00.000Z';
  const threadId = allocateEntityId('th');
  const seedTurnId = allocateEntityId('tu');
  const owner = { kind: 'workspace', workspaceId } as const;
  const thread: Thread = {
    id: threadId,
    owner,
    name,
    preview: 'Hello.',
    status: 'active',
    entryPath: 'conversation',
    visibility: 'workspace',
    createdAt: at,
    updatedAt: at,
  };
  await createThread(history, thread);
  await createTurn(history, {
    turn: {
      id: seedTurnId,
      owner,
      threadId,
      triggerActor: { kind: 'user', id: userId },
      agentId: QUICK_CHAT_AGENT_ID,
      externallyInfluenced: false,
      error: null,
      configVersion: null,
      startedAt: at,
      completedAt: null,
      durationMs: null,
    },
    preview: 'Hello.',
    start: true,
  });
  const answer: Item = {
    id: conversationAnswerId(seedTurnId),
    owner,
    threadId,
    turnId: seedTurnId,
    type: 'assistant-message',
    status: 'completed',
    ingress: 'provider',
    text: 'Ready.',
    createdAt: at,
    completedAt: at,
  };
  await endTurn(history, seedTurnId, { outcome: 'completed', completedAt: at, items: [answer] });
  return { threadId, seedTurnId };
}

async function sharedAssistant() {
  const dataRoot = await copyRoot(seed);
  team = { ...team, dataRoot };
  const { workspaceId, owner } = team;
  await arrangeConversationPolicy(dataRoot, team.administrator.userId);
  const firstSeed = await seedRetainedSharedConversation(
    dataRoot,
    workspaceId,
    'Early boats',
    owner.userId
  );
  const secondSeed = await seedRetainedSharedConversation(
    dataRoot,
    workspaceId,
    'Late boats',
    team.member.userId
  );
  expect(firstSeed.threadId).not.toBe(secondSeed.threadId);
  await shutdownAllCoreStorageClients();
  core = await start();
  const submit = (threadId: string, input: string, session = owner.session) =>
    core.call(
      'conversation.submit',
      { workspaceId, threadId, input, targetRef: 'internal-role:assistant' },
      session
    );
  const end = await busy('knowledge.maintain', { workspaceId }, owner.session);
  const send = async (threadId: string, content: string) => {
    let result: unknown;
    provider.answer = (request) => {
      result = lastToolResult(request);
      return result === undefined
        ? { toolCalls: [{ name: 'knowledge_tell', arguments: { content } }] }
        : { text: 'Understood.' };
    };
    ok(await submit(threadId, 'Tell the notebook.'));
    expect(result).toMatchObject({ keptReason: 'busy' });
    return result as { sourceId: string; threadId: string };
  };
  return {
    first: firstSeed.threadId,
    firstSeedTurnId: firstSeed.seedTurnId,
    second: secondSeed.threadId,
    submit,
    end,
    send,
  };
}

async function completedFollowUp(threadId: string) {
  const { workspaceId, owner } = team;
  const scope = { workspaceId, threadId };
  const latest = async () => {
    const { items } = ok(await core.call('thread.items', scope, owner.session));
    return items.findLast(
      (item: { knowledgeMaintenanceResult?: object }) => item.knowledgeMaintenanceResult
    );
  };
  await expect
    .poll(async () => (await latest())?.knowledgeMaintenanceResult.outcome, { timeout: 15000 })
    .toBe('no-change');
  return ok(
    await core.call('turn.read', { ...scope, turnId: (await latest()).turnId }, owner.session)
  );
}

// A-KNW-20
it('sets aside only the closed conversation on restart and works in the other tell', async () => {
  const { workspaceId, owner } = team;
  const { first, second, send, end } = await sharedAssistant();
  let closed: Awaited<ReturnType<typeof send>>;
  let keptOther: Awaited<ReturnType<typeof send>>;
  try {
    closed = await send(first, 'East ferry at six.');
    keptOther = await send(second, 'West ferry at nine.');
    await restrictThread(core, workspaceId, owner, { target: first, readers: [owner] });
    await core.kill();
  } finally {
    await end();
  }
  const inputs: string[] = [];
  provider.answer = (request) => {
    inputs.push(JSON.stringify(request.body.messages));
    return finish;
  };
  core = await start();
  try {
    const decision = async () => {
      const { auditEvents } = ok(
        await core.call('audit.workspace-list', { workspaceId, limit: 100 }, owner.session)
      );
      return auditEvents.find(
        (e: { action: string; resource: string; outcome: string }) =>
          e.action === 'knowledge.tell' &&
          e.outcome === 'denied' &&
          e.resource === `knowledge-source:${closed.sourceId}`
      );
    };
    await expect.poll(decision, { timeout: 10000 }).toBeDefined();
    const { summary } = await decision();
    expect(summary).toContain('conversation');
    expect(summary).not.toContain(first);
    expect(summary).not.toContain('East ferry');
    const settled = await completedFollowUp(closed.threadId);
    expect(settled.status).toBe('completed');
    expect(
      inputs.some(
        (text) => text.includes('West ferry at nine.') && text.includes(keptOther.sourceId)
      )
    ).toBe(true);
    expect(inputs.some((text) => text.includes('East ferry at six.'))).toBe(false);
    await core.stop();
    core = await start();
    expect(await decision()).toBeDefined();
  } finally {
    await core.stop();
  }
}, 60000);

// A-KNW-23
it('carries outside influence from a waiting tell into the next run', async () => {
  const { workspaceId, owner, administrator } = team;
  const { first, firstSeedTurnId, submit, end } = await sharedAssistant();
  let kept: { sourceId: string; threadId: string } | undefined;
  let tellTurnId: string;
  try {
    const seedTurnBefore = ok(
      await core.call(
        'turn.read',
        { workspaceId, threadId: first, turnId: firstSeedTurnId },
        owner.session
      )
    );
    expect(seedTurnBefore.externallyInfluenced).toBe(false);

    // Record real outside input in a separate Workspace Thread via an outside-agent MCP connection.
    const externalThreadId = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'External harbour bulletin', visibility: 'workspace' },
        owner.session
      )
    ).id as string;
    const issued = await issueToken(core, administrator, owner, {
      scope: 'workspace',
      workspaceIds: [workspaceId],
      forMcpClient: true,
    });
    const agent = await connectAgent(core, issued.token);
    try {
      const appended = await agent.call(
        'thread.message-append',
        {
          workspaceId,
          threadId: externalThreadId,
          text: 'External harbour bulletin.',
        },
        randomUUID()
      );
      expect(appended.refused, JSON.stringify(appended.answer)).toBe(false);
    } finally {
      await closeAgents();
    }

    // Read that outside input during only the tell Turn, then submit the busy tell on that same Turn.
    let step = 0;
    let historyItemsSeen = 0;
    provider.answer = (request) => {
      const result = lastToolResult(request) as { items?: unknown[] } | undefined;
      if (step === 0) {
        step = 1;
        return {
          toolCalls: [{ name: 'thread_history_read', arguments: { query: 'harbour bulletin' } }],
        };
      }
      if (step === 1) {
        historyItemsSeen = Array.isArray(result?.items) ? result.items.length : 0;
        step = 2;
        return {
          toolCalls: [{ name: 'knowledge_tell', arguments: { content: 'East ferry at six.' } }],
        };
      }
      kept = result as { sourceId: string; threadId: string };
      return { text: 'Understood.' };
    };
    const submitted = ok(await submit(first, 'Read the bulletin and tell the notebook.'));
    tellTurnId = submitted.turn.id as string;
    expect(historyItemsSeen).toBeGreaterThan(0);
    expect(kept).toMatchObject({ keptReason: 'busy' });

    const seedTurnAfter = ok(
      await core.call(
        'turn.read',
        { workspaceId, threadId: first, turnId: firstSeedTurnId },
        owner.session
      )
    );
    const tellTurn = ok(
      await core.call(
        'turn.read',
        { workspaceId, threadId: first, turnId: tellTurnId },
        owner.session
      )
    );
    expect(seedTurnAfter.externallyInfluenced).toBe(false);
    expect(tellTurn.externallyInfluenced).toBe(true);
    await core.kill();
  } finally {
    await end();
  }
  provider.answer = () => finish;
  core = await start();
  try {
    expect((await completedFollowUp(kept!.threadId)).externallyInfluenced).toBe(true);
  } finally {
    await core.stop();
  }
}, 60000);

async function rewritePackageCaptureChannel(
  archiveBytes: Uint8Array,
  sourceId: string,
  fromChannel: string,
  toChannel: string
): Promise<Buffer> {
  const entries = new Map<string, Buffer>();
  const reader = extract();
  reader.end(Buffer.from(archiveBytes));
  for await (const entry of reader) {
    entries.set(entry.header.name, await buffer(entry));
  }
  const sourcePath = `sources/${sourceId}.md`;
  const sourceRaw = entries.get(sourcePath)?.toString('utf8');
  expect(sourceRaw).toBeDefined();
  expect(sourceRaw).toContain(fromChannel);
  const updatedSource = Buffer.from(sourceRaw!.replace(fromChannel, toChannel), 'utf8');
  entries.set(sourcePath, updatedSource);

  const manifestRaw = entries.get('manifest.json')?.toString('utf8');
  expect(manifestRaw).toBeDefined();
  const manifest = JSON.parse(manifestRaw!) as {
    contentInventory: { path: string; contentDigest: string; byteLength: number }[];
  };
  const inventoryEntry = manifest.contentInventory.find((item) => item.path === sourcePath);
  expect(inventoryEntry).toBeDefined();
  inventoryEntry!.contentDigest = `sha256:${createHash('sha256').update(updatedSource).digest('hex')}`;
  inventoryEntry!.byteLength = updatedSource.byteLength;
  entries.set('manifest.json', Buffer.from(JSON.stringify(manifest), 'utf8'));

  const writer = pack();
  const collected = buffer(writer);
  for (const [name, content] of entries) {
    await new Promise<void>((resolve, reject) => {
      writer.entry({ name, size: content.byteLength }, content, (err) =>
        err ? reject(err) : resolve()
      );
    });
  }
  writer.finalize();
  return collected;
}

// A-KNW-20
it('does not treat an imported capture channel as a local request', async () => {
  await openFreshCore();
  const { workspaceId, owner } = team;
  try {
    const { source } = ok(
      await core.call(
        'knowledge.source.register',
        { workspaceId, kind: 'document', title: 'Boats', content: 'Imported schedule.' },
        owner.session
      )
    );
    const route = (op: string, id: string) =>
      `/api/app/operations/knowledge.package.${op}?workspaceId=${id}`;
    const response = await core.send(
      route('export', workspaceId),
      { method: 'POST' },
      owner.session
    );
    expect(response.status).toBe(200);
    const rewrittenArchive = await rewritePackageCaptureChannel(
      new Uint8Array(await response.arrayBuffer()),
      source.id,
      'knowledge.source.register',
      'knowledge.tell'
    );
    const { id } = ok(await core.call('workspace.create', { name: 'New' }, owner.session));
    ok(
      await core.request(
        route('import', id),
        {
          method: 'POST',
          headers: { 'content-type': 'application/x-tar', 'x-openkit-request-id': randomUUID() },
          body: new Uint8Array(rewrittenArchive),
        },
        owner.session
      )
    );
    const importedSources = ok(
      await core.call('knowledge.source.list', { workspaceId: id }, owner.session)
    ).items as { id: string }[];
    expect(importedSources).toHaveLength(1);
    const exportedBack = await core.send(route('export', id), { method: 'POST' }, owner.session);
    expect(exportedBack.status).toBe(200);
    const exportedEntries = new Map<string, string>();
    const verifyReader = extract();
    verifyReader.end(Buffer.from(await exportedBack.arrayBuffer()));
    for await (const entry of verifyReader) {
      exportedEntries.set(entry.header.name, (await buffer(entry)).toString('utf8'));
    }
    expect(exportedEntries.get(`sources/${importedSources[0]!.id}.md`)).toMatch(
      /captureChannel:\s*"?knowledge\.tell"?/
    );

    const inputs: string[] = [];
    provider.answer = (request) => {
      inputs.push(JSON.stringify(request.body.messages));
      return finish;
    };
    const result = ok(
      await tell('knowledge.tell', { workspaceId: id }, 'New timetable.', owner.session)()
    );
    expect(result.outcome).toBe('no-change');
    expect(result.waitingMessages).toBeUndefined();
    expect(inputs.some((text) => text.includes('New timetable.'))).toBe(true);
    expect(inputs.some((text) => text.includes('Imported schedule.'))).toBe(false);

    // An explicit maintenance run still reads the imported Source as available rather than withholding it as a damaged local tell.
    let explicitSources: { sourceId?: string; isAvailable?: boolean }[] = [];
    provider.answer = (request) => {
      const userText = request.body.messages?.[1]?.content?.[0]?.text;
      if (typeof userText === 'string') {
        const parsed = JSON.parse(userText) as {
          sources?: { sourceId?: string; isAvailable?: boolean }[];
        };
        explicitSources = parsed.sources ?? [];
      }
      return finish;
    };
    ok(
      await core.call(
        'knowledge.maintain',
        {
          workspaceId: id,
          instruction: 'Inspect the imported Source.',
          sourceIds: [importedSources[0]!.id],
        },
        owner.session
      )
    );
    expect(explicitSources).toContainEqual(
      expect.objectContaining({ sourceId: importedSources[0]!.id, isAvailable: true })
    );
  } finally {
    await core.stop();
  }
}, 60000);
