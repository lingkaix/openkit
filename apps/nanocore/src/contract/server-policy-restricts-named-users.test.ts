// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { PRODUCT_OPERATION_ACCESS_RIGHTS } from '@openkit/config-schema';
import { allocateEntityId } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { applyEdits, modify } from 'jsonc-parser';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readAdmittedPolicyDocumentOffMain } from '../policy/admitted-document.js';
import { shutdownCoreStorageClient } from '../storage/core-write-entry.js';
import { shutdownFileWorker } from '../storage/file-worker-client.js';
import { coreTarget } from '../storage/workspace-target.js';
import { arrangeMissingCheck } from '../test-support/conversation-policy.js';
import {
  type Core,
  copyRoot,
  disposeCores,
  ok,
  openSession,
  startCore,
  WEB_ORIGIN,
} from '../test-support/core-process.js';
import {
  type ModelProvider,
  proposePolicy,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import {
  closeAgents,
  connectAgent,
  issueToken,
  type OutsideAgent,
} from '../test-support/outside-agent.js';
import {
  accepted,
  endOfTask,
  openBeforeTheHost,
  openWorkers,
  scheduleWork,
  seedWorkers,
  startTask,
  type WorkerSeed,
  type WorkerTurn,
  workerTurn,
} from '../test-support/outside-host.js';
import { createVaultReferenceOffMain } from '../vault/vault-storage.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';

const REPORT = '# Report from Worker\n';

let provider: ModelProvider;
let seed: WorkerSeed;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
});

afterAll(async () => {
  await closeAgents();
  await disposeCores();
  await provider?.close();
});

async function openDeployment(): Promise<Core> {
  return startCore({ dataRoot: await copyRoot(seed.team.dataRoot), mode: 'server' });
}

async function crashAndRestart(core: Core): Promise<Core> {
  await core.kill();
  return startCore({ dataRoot: core.dataRoot, mode: 'server' });
}

/** Tells whether openkit_search and openkit_describe agree on one operation (A-POL-39). */
async function shows(agent: OutsideAgent, operation: string): Promise<boolean> {
  const { answer: found } = await agent.use('openkit_search', { query: operation });
  const isFound = (found.items ?? []).some(({ id }: { id: string }) => id === operation);
  const described = await agent.use('openkit_describe', { operation });
  expect(described.refused, described.texts[0]).toBe(!isFound);
  if (!isFound) {
    const unknown = await agent.use('openkit_describe', { operation: 'no.such-operation' });
    expect(described.texts).toEqual(unknown.texts);
  }
  return isFound;
}

function serverUserProhibition(
  id: string,
  authorUserId: string,
  targetUserId: string,
  actions: readonly string[],
  container: {
    readonly owner:
      | { readonly kind: 'server' }
      | { readonly kind: 'user'; readonly userId: string }
      | { readonly kind: 'workspace'; readonly workspaceId: string };
    readonly kind: string;
    readonly id: string;
  } = { owner: { kind: 'server' }, kind: 'server', id: 'server' }
) {
  return {
    id,
    kind: 'permission',
    state: 'active',
    effect: 'prohibit',
    grant: { kind: 'ordinary' },
    author: { kind: 'human', id: authorUserId },
    authority: { kind: 'human', userId: authorUserId },
    authoredAt: '2026-12-25T00:00:00.000Z',
    scope: {
      subjects: [{ kind: 'human', id: targetUserId }],
      actions: [...actions],
      resources: [{ kind: 'container', container }],
    },
    lifetime: {
      anchor: { owner: { kind: 'server' }, kind: 'server', id: 'server' },
    },
  };
}

const submitReport = (turn: WorkerTurn, requestId: string) =>
  turn.tool('openkit-work', 'work_artifact_submit', {
    requestId,
    path: `/openkit/sessions/${turn.lineage.launchId}/outputs/report.md`,
    kind: 'report',
    title: 'Report',
    mediaType: 'text/markdown',
  });

const timesAsked = (question: string) =>
  provider.requests.filter((request) => JSON.stringify(request).includes(question)).length;

describe('Server Policy restricts named Users across credentials and contexts', () => {
  it('removes Workspace creation and writes from one named User across every credential, entry and restart, and keeps everybody else', async () => {
    // A-POL-36, A-POL-37, A-POL-38, A-POL-39
    let core = await openDeployment();
    const { workspaceId, administrator, owner, member } = seed.team;
    const userToken = await issueToken(core, administrator, member, { scope: 'user' });
    const workspaceToken = await issueToken(core, administrator, member, {
      scope: 'workspace',
      workspaceIds: [workspaceId],
    });
    const userBearer = { authorization: `Bearer ${userToken.token}` };
    const workspaceBearer = { authorization: `Bearer ${workspaceToken.token}` };
    const agent = await connectAgent(core, userToken.token);

    // Shipped baseline (A-POL-37): active member creates Workspaces and writes in its Workspace.
    ok(await core.call('workspace.create', { name: 'Before Session' }, member.session));
    ok(await core.call('workspace.create', { name: 'Before Token' }, userBearer));
    expect(await shows(agent, 'workspace.create')).toBe(true);
    const mcpBefore = await agent.call('workspace.create', { name: 'Before MCP' }, randomUUID());
    expect(mcpBefore.refused, mcpBefore.texts[0]).toBe(false);
    ok(await core.call('thread.create', { workspaceId, name: 'Before Write' }, workspaceBearer));

    // Administrator removes workspace.write from member through Server Policy (A-POL-36, A-POL-38).
    const statement = serverUserProhibition(
      'restrict-member-workspace-write',
      administrator.userId,
      member.userId,
      ['workspace.write']
    );
    const proposal = await proposePolicy(core, provider, administrator, (document) => ({
      ...document,
      statements: [...document.statements, statement],
    }));
    ok(await core.call('administration.configuration-apply', proposal, administrator.session));

    const workspacesBefore = ok(await core.call('workspace.list', {}, member.session)).items.length;

    for (const restarted of [false, true]) {
      if (restarted) {
        await closeAgents();
        core = await crashAndRestart(core);
      }
      const currentAgent = await connectAgent(core, userToken.token);

      // Personal/User-baseline context (A-POL-36, A-POL-38): session and User Token are refused.
      expect(
        (await core.call('workspace.create', { name: 'Denied Session' }, member.session)).status
      ).toBe(403);
      expect(
        (await core.call('workspace.create', { name: 'Denied Token' }, userBearer)).status
      ).toBe(403);

      // Outside agent over /mcp (A-POL-39): hidden from search/describe and refused on call.
      expect(await shows(currentAgent, 'workspace.create')).toBe(false);
      const mcpAfter = await currentAgent.call(
        'workspace.create',
        { name: 'Denied MCP' },
        randomUUID()
      );
      expect(mcpAfter.refused).toBe(true);
      expect(ok(await core.call('workspace.list', {}, member.session)).items).toHaveLength(
        workspacesBefore
      );

      // Workspace context (A-POL-39): workspace.write refused for session and Workspace Token, reads stay open.
      expect(
        (await core.call('thread.create', { workspaceId, name: 'Denied Thread' }, member.session))
          .status
      ).toBe(403);
      expect(
        (
          await core.call(
            'thread.create',
            { workspaceId, name: 'Denied Token Thread' },
            workspaceBearer
          )
        ).status
      ).toBe(403);
      ok(await core.call('workspace.read', { workspaceId }, member.session));
      ok(await core.call('thread.list', { workspaceId }, workspaceBearer));

      // Other active Users keep the shipped baseline (A-POL-37, A-POL-38).
      ok(
        await core.call(
          'workspace.create',
          { name: `Owner Still Works ${restarted ? 'after' : 'before'}` },
          owner.session
        )
      );
      ok(
        await core.call(
          'thread.create',
          { workspaceId, name: `Owner Thread ${restarted ? 'after' : 'before'}` },
          owner.session
        )
      );
    }
  });

  it('removes Turn and Task launch from one named User across session and outside agent without affecting reads or other members', async () => {
    // A-POL-38, A-POL-39, A-POL-23
    const core = await openDeployment();
    const { workspaceId, administrator, owner, member } = seed.team;
    const threadId = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Task Restriction', visibility: 'workspace' },
        owner.session
      )
    ).id as string;
    const memberToken = await issueToken(core, administrator, member, { scope: 'user' });
    const ownerToken = await issueToken(core, administrator, owner, { scope: 'user' });

    const memberAgentBefore = await connectAgent(core, memberToken.token);
    expect(await memberAgentBefore.tools()).toContain('task_start');

    const statement = serverUserProhibition(
      'restrict-member-turn-launch',
      administrator.userId,
      member.userId,
      ['turn.run', 'runtime.launch']
    );
    const proposal = await proposePolicy(core, provider, administrator, (document) => ({
      ...document,
      statements: [...document.statements, statement],
    }));
    ok(await core.call('administration.configuration-apply', proposal, administrator.session));

    // Member is refused task.start by session and loses task_start in /mcp discovery and call.
    const deniedSession = await core.call(
      'task.start',
      {
        workspaceId,
        threadId,
        input: 'Should be refused by Server Policy.',
        requestId: randomUUID(),
      },
      member.session
    );
    expect(deniedSession.status).toBe(403);
    expect(await memberAgentBefore.tools()).not.toContain('task_start');
    const deniedMcp = await memberAgentBefore.use('task_start', {
      workspaceId,
      threadId,
      input: 'Should be refused over MCP.',
      requestId: randomUUID(),
    });
    expect(deniedMcp.refused).toBe(true);

    // Non-prohibited writes and reads of member stay open, and owner keeps task_start.
    ok(await core.call('workspace.read', { workspaceId }, member.session));
    ok(await core.call('thread.create', { workspaceId, name: 'Still Allowed' }, member.session));
    const ownerAgent = await connectAgent(core, ownerToken.token);
    expect(await ownerAgent.tools()).toContain('task_start');
  });

  it('refuses locking out the only administrator on both Tool proposal and configuration-apply, and binds a restricted administrator when another usable administrator remains', async () => {
    // A-POL-39, A-POL-75
    const expectedLockoutText =
      'With this change, no active administrator could change the Policy any more. Leave at least one active administrator the right to change it.';

    const core = await openDeployment();
    const { workspaceId, administrator, owner } = seed.team;
    const threadId = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Admin Restriction', visibility: 'workspace' },
        owner.session
      )
    ).id as string;

    // Taking turn.run or llm.gateway.use from the sole usable human administrator must fail with
    // policy_no_administrator_left and the exact public refusal text on the Tool proposal path.
    const lockout = serverUserProhibition(
      'lockout-only-admin',
      administrator.userId,
      administrator.userId,
      ['turn.run']
    );
    await expect(
      proposePolicy(core, provider, administrator, (document) => ({
        ...document,
        statements: [...document.statements, lockout],
      }))
    ).rejects.toThrow(
      new RegExp(
        `"code":"policy_no_administrator_left".*${expectedLockoutText.replaceAll('.', '\\.')}`
      )
    );
    const modelLockout = serverUserProhibition(
      'lockout-only-admin-model',
      administrator.userId,
      administrator.userId,
      ['llm.gateway.use']
    );
    await expect(
      proposePolicy(core, provider, administrator, (document) => ({
        ...document,
        statements: [...document.statements, modelLockout],
      }))
    ).rejects.toThrow(
      new RegExp(
        `"code":"policy_no_administrator_left".*${expectedLockoutText.replaceAll('.', '\\.')}`
      )
    );

    // Prepare a valid candidate while a second administrator exists, then revoke the second admin's
    // token before configuration-apply: configuration-apply must return 409 policy_no_administrator_left
    // with the exact same public refusal text.
    const temporaryAdminToken = await issueToken(core, administrator, owner, {
      scope: 'server-admin',
    });
    const staleProposal = await proposePolicy(core, provider, administrator, (document) => ({
      ...document,
      statements: [...document.statements, lockout],
    }));
    ok(
      await core.call(
        'credential.revoke',
        { kind: 'access-token', id: temporaryAdminToken.tokenId },
        administrator.session
      )
    );
    const applyRefused = await core.call(
      'administration.configuration-apply',
      staleProposal,
      administrator.session
    );
    expect(applyRefused.status, applyRefused.raw).toBe(409);
    expect(applyRefused.body).toMatchObject({
      code: 'policy_no_administrator_left',
      message: expectedLockoutText,
    });

    // Once a second usable administrator remains, restricting the first administrator is accepted and binds them.
    await issueToken(core, administrator, owner, { scope: 'server-admin' });
    const secondAdmin = await openSession(core, 'owner', 'sign-in');
    const proposal = await proposePolicy(core, provider, administrator, (document) => ({
      ...document,
      statements: [...document.statements, lockout],
    }));
    ok(await core.call('administration.configuration-apply', proposal, administrator.session));

    // Restricted administrator is now bound by the restriction (A-POL-75).
    expect(
      (
        await core.call(
          'task.start',
          {
            workspaceId,
            threadId,
            input: 'Restricted admin cannot launch.',
          },
          administrator.session
        )
      ).status
    ).toBe(403);
    expect(
      (
        await core.call(
          'administration.conversation-submit',
          { input: 'Restricted admin cannot run administration conversation.' },
          administrator.session
        )
      ).status
    ).toBe(403);

    // Second administrator still changes Policy and removes the restriction to restore the first administrator.
    const restore = await proposePolicy(core, provider, secondAdmin, (document) => ({
      ...document,
      statements: document.statements.filter((entry: { id: string }) => entry.id !== lockout.id),
    }));
    ok(await core.call('administration.configuration-apply', restore, secondAdmin.session));
    ok(
      await core.call(
        'administration.conversation-submit',
        { input: 'Restored admin can inspect configuration again.' },
        administrator.session
      )
    );
  });

  it('keeps self-protection open when api.call and workspace.leave are restricted, including revoking one own credential and leaving a Workspace', async () => {
    // A-POL-38, A-POL-39
    const core = await openDeployment();
    const { workspaceId, administrator, owner, member } = seed.team;
    const token = await issueToken(core, administrator, member, { scope: 'user' });
    const bearer = { authorization: `Bearer ${token.token}` };
    ok(await core.call('workspace.create', { name: 'Before Api Restrict' }, bearer));

    const statement = serverUserProhibition(
      'restrict-member-api-and-leave',
      administrator.userId,
      member.userId,
      ['api.call', 'workspace.leave']
    );
    const proposal = await proposePolicy(core, provider, administrator, (document) => ({
      ...document,
      statements: [...document.statements, statement],
    }));
    ok(await core.call('administration.configuration-apply', proposal, administrator.session));

    // Non-protective api.call operations are refused.
    expect(
      (
        await core.call(
          'memory.ask',
          { workspaceId, question: 'Should be refused by api.call prohibition.' },
          member.session
        )
      ).status
    ).toBe(403);

    // Reading who one is, listing/revoking one's own credential, leaving a Workspace, and sign-in/out stay open.
    expect(ok(await core.call('caller.read', {}, member.session)).userId).toBe(member.userId);
    const listed = ok(await core.call('credential.list', {}, member.session)).items as {
      kind: string;
      id: string;
    }[];
    expect(listed.some((item) => item.kind === 'access-token' && item.id === token.tokenId)).toBe(
      true
    );
    ok(
      await core.call(
        'credential.revoke',
        { kind: 'access-token', id: token.tokenId },
        member.session
      )
    );
    expect((await core.call('workspace.list', {}, bearer)).status).toBe(401);

    const { items: members } = ok(
      await core.call('workspace.member-list', { workspaceId }, owner.session)
    );
    const membership = members.find((item: { userId: string }) => item.userId === member.userId);
    ok(
      await core.call(
        'workspace.leave',
        { workspaceId, expectedRevision: membership.revision },
        member.session
      )
    );
    expect((await core.call('workspace.read', { workspaceId }, member.session)).status).toBe(403);

    const signedOut = await core.send(
      '/api/auth/sign-out',
      { headers: { 'content-type': 'application/json', origin: WEB_ORIGIN }, body: '{}' },
      member.session
    );
    expect(signedOut.ok).toBe(true);
    expect((await core.call('caller.read', {}, member.session)).status).toBe(401);
    const signedBackIn = await openSession(core, 'member', 'sign-in');
    expect(ok(await core.call('caller.read', {}, signedBackIn.session)).userId).toBe(member.userId);
  });

  it('refuses a running Worker next governed call while still letting the restricted person interrupt that running Turn', async () => {
    // A-POL-39
    const { workspaceId, administrator, owner, member } = seed.team;
    const { core, host } = await openWorkers(seed);
    host.exported = (path, turn) =>
      path.endsWith('report.md') ? Buffer.from(REPORT) : turn.transcript(path);
    host.worker = (turn) => turn.start();

    const task = await startTask(core, workspaceId, member);
    const worker = await workerTurn(host, task);
    accepted(await submitReport(worker, 'before-policy'));
    const [beforeQuestion, afterQuestion] = [`Before ${randomUUID()}`, `After ${randomUUID()}`];
    accepted(await worker.infer(beforeQuestion));
    expect(timesAsked(beforeQuestion)).toBe(1);

    const artifacts = async () =>
      ok(await core.call('artifact.list', { workspaceId }, owner.session)).items as {
        turnId: string;
      }[];
    expect(await artifacts()).toHaveLength(1);

    // Restrict member while their Worker is already running.
    const statement = serverUserProhibition(
      'restrict-running-worker-member',
      administrator.userId,
      member.userId,
      ['turn.run', 'runtime.launch', 'artifact.write', 'llm.gateway.use']
    );
    const proposal = await proposePolicy(core, provider, administrator, (document) => ({
      ...document,
      statements: [...document.statements, statement],
    }));
    ok(await core.call('administration.configuration-apply', proposal, administrator.session));

    // Running Worker's next governed calls are refused (no new artifact, no model request).
    await submitReport(worker, 'after-policy');
    expect(await artifacts()).toHaveLength(1);
    expect((await worker.infer(afterQuestion)).status).toBeGreaterThanOrEqual(400);
    expect(timesAsked(afterQuestion)).toBe(0);

    // Member cannot start a new Task, yet can still interrupt their own running Turn.
    expect(
      (
        await core.call(
          'task.start',
          {
            workspaceId,
            threadId: task.threadId,
            input: 'Blocked launch.',
            requestId: randomUUID(),
          },
          member.session
        )
      ).status
    ).toBe(403);
    ok(await core.call('turn.interrupt', { ...task }, member.session));
    await expect
      .poll(
        () =>
          host.commands.some(
            ({ operation, body }) => operation === 'turn.interrupt' && body?.turnId === task.turnId
          ),
        {
          timeout: 20_000,
        }
      )
      .toBe(true);
    accepted(await worker.finish());

    // Member restricted from turn.run cannot interrupt another person's running Turn.
    const ownerTask = await startTask(core, workspaceId, owner);
    const ownerWorker = await workerTurn(host, ownerTask);
    const interruptOther = await core.call('turn.interrupt', { ...ownerTask }, member.session);
    expect(interruptOther.status, interruptOther.raw).toBe(403);
    expect(interruptOther.body.code).toBe('workspace_access_denied');
    expect(
      host.commands.some(
        ({ operation, body }) =>
          operation === 'turn.interrupt' && body?.turnId === ownerWorker.lineage.turnId
      )
    ).toBe(false);
  });

  it('refuses scheduled work for a restricted User and still runs scheduled work for unaffected members', async () => {
    // A-POL-39, A-POL-26
    const { workspaceId, administrator, owner, member } = seed.team;
    const { core, host } = await openWorkers(seed);
    const due = new Date(Date.now() + 8_000).toISOString();
    const kept = await scheduleWork(core, workspaceId, owner, due);
    const lost = await scheduleWork(core, workspaceId, member, due);

    const statement = serverUserProhibition(
      'restrict-scheduled-member',
      administrator.userId,
      member.userId,
      ['turn.run', 'runtime.launch']
    );
    const proposal = await proposePolicy(core, provider, administrator, (document) => ({
      ...document,
      statements: [...document.statements, statement],
    }));
    ok(await core.call('administration.configuration-apply', proposal, administrator.session));

    const newest = async ({ automationId }: { automationId: string }) =>
      ok(await core.call('automation.history', { automationId }, owner.session)).items[0]?.record;
    await expect
      .poll(async () => (await newest(lost))?.state, { timeout: 30_000 })
      .toBe('admission-failed');
    await expect
      .poll(async () => (await newest(kept))?.state, { timeout: 30_000 })
      .toBe('admission-accepted');
    await expect.poll(() => host.turns.length, { timeout: 30_000 }).toBe(1);
    expect(host.turns.map(({ lineage }) => lineage.threadId)).toEqual([kept.threadId]);
  });

  it('can remove only Workspace creation while keeping Workspace writes open, and restores access when the statement is taken back across a restart', async () => {
    // A-POL-36, A-POL-38, A-POL-39
    let core = await openDeployment();
    const { workspaceId, administrator, member } = seed.team;
    const userToken = await issueToken(core, administrator, member, { scope: 'user' });
    const userBearer = { authorization: `Bearer ${userToken.token}` };
    const agent = await connectAgent(core, userToken.token);

    // User-container prohibition narrows only workspace.create (the sole User-targeted workspace.write op).
    const statement = serverUserProhibition(
      'restrict-member-workspace-create-only',
      administrator.userId,
      member.userId,
      ['workspace.write'],
      { owner: { kind: 'user', userId: member.userId }, kind: 'user', id: member.userId }
    );
    const applyRestriction = await proposePolicy(core, provider, administrator, (document) => ({
      ...document,
      statements: [...document.statements, statement],
    }));
    ok(
      await core.call('administration.configuration-apply', applyRestriction, administrator.session)
    );

    // Workspace creation is refused across session, User Token, and /mcp, while Workspace writes stay open.
    expect(
      (await core.call('workspace.create', { name: 'Blocked Create' }, member.session)).status
    ).toBe(403);
    expect(
      (await core.call('workspace.create', { name: 'Blocked Token Create' }, userBearer)).status
    ).toBe(403);
    expect(await shows(agent, 'workspace.create')).toBe(false);
    expect(
      (await agent.call('workspace.create', { name: 'Blocked MCP Create' }, randomUUID())).refused
    ).toBe(true);
    ok(
      await core.call('thread.create', { workspaceId, name: 'Still Writes Inside' }, member.session)
    );

    // Taking the statement back restores Workspace creation immediately and after a crash-and-restart.
    const withdraw = await proposePolicy(core, provider, administrator, (document) => ({
      ...document,
      statements: document.statements.filter((entry: { id: string }) => entry.id !== statement.id),
    }));
    ok(await core.call('administration.configuration-apply', withdraw, administrator.session));

    for (const restarted of [false, true]) {
      if (restarted) {
        await closeAgents();
        core = await crashAndRestart(core);
      }
      const currentAgent = await connectAgent(core, userToken.token);
      ok(
        await core.call(
          'workspace.create',
          { name: `Restored Session ${restarted ? 'after' : 'before'}` },
          member.session
        )
      );
      ok(
        await core.call(
          'workspace.create',
          { name: `Restored Token ${restarted ? 'after' : 'before'}` },
          userBearer
        )
      );
      expect(await shows(currentAgent, 'workspace.create')).toBe(true);
      const restoredMcp = await currentAgent.call(
        'workspace.create',
        { name: `Restored MCP ${restarted ? 'after' : 'before'}` },
        randomUUID()
      );
      expect(restoredMcp.refused, restoredMcp.texts[0]).toBe(false);
    }
  });

  it('keeps the full public Policy-change path working when the only administrator is restricted from every product operation outside the lockout set', async () => {
    // A-POL-39, A-POL-75, A-POL-83
    const core = await openDeployment();
    const { workspaceId, administrator, owner, member } = seed.team;
    const threadId = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Lockout Completeness', visibility: 'workspace' },
        owner.session
      )
    ).id as string;

    const policyAdminRights = new Set([
      'workspace.configure',
      'turn.run',
      'llm.gateway.use',
      'workspace.read',
      'thread.read',
      'artifact.read',
    ]);
    const allOtherOperations = Object.keys(PRODUCT_OPERATION_ACCESS_RIGHTS).filter(
      (operation) => !policyAdminRights.has(operation)
    );
    expect(allOtherOperations).toEqual(
      expect.arrayContaining(['api.call', 'workspace.write', 'artifact.write', 'runtime.launch'])
    );

    const restrictAdmin = serverUserProhibition(
      'restrict-only-admin-everything-else',
      administrator.userId,
      administrator.userId,
      allOtherOperations
    );
    const applyAdminRestriction = await proposePolicy(
      core,
      provider,
      administrator,
      (document) => ({
        ...document,
        statements: [...document.statements, restrictAdmin],
      })
    );
    ok(
      await core.call(
        'administration.configuration-apply',
        applyAdminRestriction,
        administrator.session
      )
    );

    // Confirm restricted operations (including api.call and workspace.write) are actually blocked.
    expect(
      (await core.call('workspace.create', { name: 'Blocked For Admin' }, administrator.session))
        .status
    ).toBe(403);
    expect(
      (
        await core.call(
          'memory.ask',
          { workspaceId, question: 'Blocked api.call for admin.' },
          administrator.session
        )
      ).status
    ).toBe(403);

    // The restricted sole administrator can still run the full public Policy-change path:
    // administration.conversation-submit -> thread.read + artifact.read -> configuration-apply,
    // both adding and withdrawing a statement on another person.
    const restrictMember = serverUserProhibition(
      'restrict-member-turn-run-while-admin-narrowed',
      administrator.userId,
      member.userId,
      ['turn.run']
    );
    const addMemberProposal = await proposePolicy(core, provider, administrator, (document) => ({
      ...document,
      statements: [...document.statements, restrictMember],
    }));
    const candidate = addMemberProposal.candidate as { artifactId: string };
    const { items: workspaces } = ok(
      await core.call('workspace.list', {}, administrator.session)
    ) as { items: { workspace: { id: string; kind?: string }; ownerUserId: string }[] };
    const personalWs = workspaces.find((item) => item.ownerUserId === administrator.userId)!
      .workspace.id;
    const { items: adminThreads } = ok(
      await core.call('thread.list', { workspaceId: personalWs }, administrator.session)
    ) as { items: { id: string; entryPath?: string }[] };
    const adminThread = adminThreads.find((t) => t.entryPath === 'administration')!;
    ok(
      await core.call(
        'thread.read',
        { workspaceId: personalWs, threadId: adminThread.id },
        administrator.session
      )
    );
    ok(
      await core.call(
        'artifact.read',
        { workspaceId: personalWs, artifactId: candidate.artifactId },
        administrator.session
      )
    );
    ok(
      await core.call(
        'administration.configuration-apply',
        addMemberProposal,
        administrator.session
      )
    );

    expect(
      (
        await core.call(
          'task.start',
          {
            workspaceId,
            threadId,
            input: 'Blocked by restricted admin policy.',
          },
          member.session
        )
      ).status
    ).toBe(403);

    // Withdraw the statement on member through the full public way.
    const withdrawMemberProposal = await proposePolicy(
      core,
      provider,
      administrator,
      (document) => ({
        ...document,
        statements: document.statements.filter(
          (entry: { id: string }) => entry.id !== restrictMember.id
        ),
      })
    );
    ok(
      await core.call(
        'administration.configuration-apply',
        withdrawMemberProposal,
        administrator.session
      )
    );
    ok(
      await core.call(
        'task.start',
        {
          workspaceId,
          threadId,
          input: 'Allowed again after withdrawal.',
        },
        member.session
      )
    );

    // Attempting to withdraw one's own restriction reaches preparePolicyConfiguration and hits A-POL-83
    // (no self-widening), proving administration itself stayed open.
    await expect(
      proposePolicy(core, provider, administrator, (document) => ({
        ...document,
        statements: document.statements.filter(
          (entry: { id: string }) => entry.id !== restrictAdmin.id
        ),
      }))
    ).rejects.toThrow(/Policy authors cannot widen their own authority\./);
  });

  it('applies Server Policy model restrictions on public model routes without Workspace metadata while keeping unrestricted callers working', async () => {
    // A-POL-36, A-POL-39
    const core = await openDeployment();
    const { administrator, owner, member } = seed.team;
    const memberToken = await issueToken(core, administrator, member, { scope: 'user' });
    const ownerToken = await issueToken(core, administrator, owner, { scope: 'user' });
    const memberBearer = { authorization: `Bearer ${memberToken.token}` };
    const ownerBearer = { authorization: `Bearer ${ownerToken.token}` };

    const callResponses = (caller: Record<string, string>, prompt: string) =>
      core.send(
        '/v1/responses',
        {
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'core', input: prompt }),
        },
        caller
      );
    const callChat = (caller: Record<string, string>, prompt: string) =>
      core.send(
        '/v1/chat/completions',
        {
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'core', messages: [{ role: 'user', content: prompt }] }),
        },
        caller
      );

    // Unrestricted callers (including User-scoped bearer Tokens) continue to work without metadata.
    expect((await callResponses(member.session, `Before session ${randomUUID()}`)).status).toBe(
      200
    );
    expect((await callResponses(memberBearer, `Before token ${randomUUID()}`)).status).toBe(200);
    expect((await callResponses(ownerBearer, `Before owner ${randomUUID()}`)).status).toBe(200);

    const statement = serverUserProhibition(
      'restrict-member-model-use',
      administrator.userId,
      member.userId,
      ['llm.gateway.use']
    );
    const proposal = await proposePolicy(core, provider, administrator, (document) => ({
      ...document,
      statements: [...document.statements, statement],
    }));
    ok(await core.call('administration.configuration-apply', proposal, administrator.session));

    const blockedSessionPrompt = `Blocked session ${randomUUID()}`;
    const blockedTokenPrompt = `Blocked token ${randomUUID()}`;
    const blockedChatPrompt = `Blocked chat ${randomUUID()}`;

    expect((await callResponses(member.session, blockedSessionPrompt)).status).toBe(403);
    expect((await callResponses(memberBearer, blockedTokenPrompt)).status).toBe(403);
    expect((await callChat(memberBearer, blockedChatPrompt)).status).toBe(403);
    expect(timesAsked(blockedSessionPrompt)).toBe(0);
    expect(timesAsked(blockedTokenPrompt)).toBe(0);
    expect(timesAsked(blockedChatPrompt)).toBe(0);

    // Unrestricted caller keeps working with session and User-scoped bearer Token.
    const allowedOwnerPrompt = `Allowed owner ${randomUUID()}`;
    expect((await callResponses(owner.session, `Allowed session ${randomUUID()}`)).status).toBe(
      200
    );
    expect((await callResponses(ownerBearer, allowedOwnerPrompt)).status).toBe(200);
    expect(timesAsked(allowedOwnerPrompt)).toBe(1);
  });

  it('rechecks turn.run before starting a waiting Turn once a Host connects', async () => {
    // A-POL-39
    const { workspaceId, administrator, member } = seed.team;
    const first = await openBeforeTheHost(seed);
    const waiting = await startTask(first.core, workspaceId, member, undefined, 'Wait for Host.');
    const turnOnly = serverUserProhibition(
      'restrict-waiting-turn-run-only',
      administrator.userId,
      member.userId,
      ['turn.run']
    );
    const proposalA = await proposePolicy(first.core, provider, administrator, (document) => ({
      ...document,
      statements: [...document.statements, turnOnly],
    }));
    ok(
      await first.core.call('administration.configuration-apply', proposalA, administrator.session)
    );
    await first.host.connect();
    const endedA = await endOfTask(first.core, first.host, waiting, member);
    expect(endedA.status).toBe('failed');
    expect(endedA.error?.code).toBe('workspace_access_denied');
    expect(first.host.turns).toHaveLength(0);
  });

  it('keeps enforcing the loaded Server Policy across all authorization paths when config on disk changes without reload', async () => {
    // A-POL-39
    const { workspaceId, administrator, member } = seed.team;
    const second = await openBeforeTheHost(seed);
    const waitingDisk = await startTask(
      second.core,
      workspaceId,
      member,
      undefined,
      'Wait for Host with disk drift.'
    );
    const loadedRestriction = serverUserProhibition(
      'restrict-waiting-loaded-policy',
      administrator.userId,
      member.userId,
      ['turn.run', 'runtime.launch']
    );
    const serverConfigPath = join(second.core.dataRoot, 'config', 'server.jsonc');
    const beforeRestrictionFile = await readFile(serverConfigPath, 'utf8');
    const proposalB = await proposePolicy(second.core, provider, administrator, (document) => ({
      ...document,
      statements: [...document.statements, loadedRestriction],
    }));
    ok(
      await second.core.call('administration.configuration-apply', proposalB, administrator.session)
    );
    // Revert server.jsonc on disk to the pre-restriction bytes without reloading the running Core.
    await writeFile(serverConfigPath, beforeRestrictionFile, 'utf8');

    await second.host.connect();
    const endedB = await endOfTask(second.core, second.host, waitingDisk, member);
    expect(endedB.status).toBe('failed');
    expect(endedB.error?.code).toBe('workspace_access_denied');
    expect(second.host.turns).toHaveLength(0);
  });

  it('does not run the Goal Coordinator model for a User whose turn.run is restricted', async () => {
    // A-POL-39
    const core = await openDeployment();
    const { workspaceId, administrator, owner, member } = seed.team;

    const statement = serverUserProhibition(
      'restrict-member-goal-coordinator-turn-run',
      administrator.userId,
      member.userId,
      ['turn.run']
    );
    const proposal = await proposePolicy(core, provider, administrator, (document) => ({
      ...document,
      statements: [...document.statements, statement],
    }));
    ok(await core.call('administration.configuration-apply', proposal, administrator.session));

    const blockedIntent = `Restricted Goal ${randomUUID()}`;
    ok(await core.call('goal.create', { workspaceId, intent: blockedIntent }, member.session));

    const allowedIntent = `Allowed Goal ${randomUUID()}`;
    ok(await core.call('goal.create', { workspaceId, intent: allowedIntent }, owner.session));
    await expect
      .poll(() => timesAsked(allowedIntent), { timeout: 20_000 })
      .toBeGreaterThanOrEqual(1);
    await delay(500);
    expect(timesAsked(blockedIntent)).toBe(0);
  });

  it('restricts server-wide credential listing and revoking other Users credentials while keeping own credential revocation open', async () => {
    // A-POL-39, A-POL-75
    const core = await openDeployment();
    const { administrator, owner, member } = seed.team;
    await issueToken(core, administrator, owner, { scope: 'server-admin' });
    const memberToken = await issueToken(core, administrator, member, { scope: 'user' });
    const adminOwnToken = await issueToken(core, administrator, administrator, { scope: 'user' });
    const memberBearer = { authorization: `Bearer ${memberToken.token}` };
    const adminOwnBearer = { authorization: `Bearer ${adminOwnToken.token}` };

    const statement = serverUserProhibition(
      'restrict-admin-api-call-credentials',
      administrator.userId,
      administrator.userId,
      ['api.call']
    );
    const proposal = await proposePolicy(core, provider, administrator, (document) => ({
      ...document,
      statements: [...document.statements, statement],
    }));
    ok(await core.call('administration.configuration-apply', proposal, administrator.session));

    const listed = ok(await core.call('credential.list', {}, administrator.session)) as {
      canManageServerCredentials: boolean;
      canManageOperationsDelegation: boolean;
      items: { kind: string; id: string }[];
    };
    expect(listed.canManageServerCredentials).toBe(false);
    expect(listed.canManageOperationsDelegation).toBe(false);
    expect(listed.items.some((item) => item.id === memberToken.tokenId)).toBe(false);
    expect(listed.items.some((item) => item.kind === 'nanohost-transport')).toBe(false);
    expect(listed.items.some((item) => item.id === adminOwnToken.tokenId)).toBe(true);

    // Revoking another person's token is refused and leaves it usable.
    const revokeOther = await core.call(
      'credential.revoke',
      { kind: 'access-token', id: memberToken.tokenId },
      administrator.session
    );
    expect(revokeOther.status, revokeOther.raw).toBe(403);
    expect(revokeOther.body.code).toBe('workspace_access_denied');
    ok(await core.call('workspace.list', {}, memberBearer));

    // Revoking one's own token remains open.
    ok(
      await core.call(
        'credential.revoke',
        { kind: 'access-token', id: adminOwnToken.tokenId },
        administrator.session
      )
    );
    expect((await core.call('workspace.list', {}, adminOwnBearer)).status).toBe(401);
  });

  it('refuses disabling the last active person who can change Policy while a restriction is active, while still allowing disabling restricted accounts', async () => {
    // A-POL-39, A-POL-75
    const expectedDisableLockoutText =
      'If this person is disabled, nobody could change the Policy any more. First withdraw the restriction of another active person, or register one more person.';

    // Without an active restriction, user.disable stays unchanged.
    const unrestrictedCore = await openDeployment();
    ok(
      await unrestrictedCore.call(
        'user.disable',
        { targetUserId: seed.team.member.userId },
        seed.team.administrator.session
      )
    );
    await unrestrictedCore.stop();

    // With an active restriction: owner holds server-admin (for api.call) but is restricted from turn.run,
    // member and outsider are restricted from turn.run, leaving only administrator able to change Policy.
    const core = await openDeployment();
    const { administrator, owner, member, outsider } = seed.team;
    await issueToken(core, administrator, owner, { scope: 'server-admin' });
    const ownerAdmin = await openSession(core, 'owner', 'sign-in');

    const restrictOwner = serverUserProhibition(
      'restrict-owner-turn-run-disable-guard',
      administrator.userId,
      owner.userId,
      ['turn.run']
    );
    const restrictMember = serverUserProhibition(
      'restrict-member-turn-run-disable-guard',
      administrator.userId,
      member.userId,
      ['turn.run']
    );
    const restrictOutsider = serverUserProhibition(
      'restrict-outsider-turn-run-disable-guard',
      administrator.userId,
      outsider.userId,
      ['turn.run']
    );
    const applyRestrictions = await proposePolicy(core, provider, administrator, (document) => ({
      ...document,
      statements: [...document.statements, restrictOwner, restrictMember, restrictOutsider],
    }));
    ok(
      await core.call(
        'administration.configuration-apply',
        applyRestrictions,
        administrator.session
      )
    );

    // Disabling a restricted account always works.
    ok(await core.call('user.disable', { targetUserId: member.userId }, ownerAdmin.session));

    // Disabling the last active person who could change Policy is refused with 409 policy_no_administrator_left.
    const refusedDisable = await core.call(
      'user.disable',
      { targetUserId: administrator.userId },
      ownerAdmin.session
    );
    expect(refusedDisable.status, refusedDisable.raw).toBe(409);
    expect(refusedDisable.body).toMatchObject({
      code: 'policy_no_administrator_left',
      message: expectedDisableLockoutText,
    });
    expect(ok(await core.call('caller.read', {}, administrator.session)).userId).toBe(
      administrator.userId
    );

    // After withdrawing owner's restriction, another active person can change Policy, so disabling administrator succeeds.
    const withdrawOwner = await proposePolicy(core, provider, administrator, (document) => ({
      ...document,
      statements: document.statements.filter(
        (entry: { id: string }) => entry.id !== restrictOwner.id
      ),
    }));
    ok(await core.call('administration.configuration-apply', withdrawOwner, administrator.session));
    ok(await core.call('user.disable', { targetUserId: administrator.userId }, ownerAdmin.session));
  });

  it('keeps own credential management and own Turn interruption available when Server Policy is unadmitted while refusing operations on others with 503', async () => {
    // A-POL-39, A-POL-75
    const { workspaceId, administrator, owner, member } = seed.team;
    const before = await openBeforeTheHost(seed);
    const memberOwnToken = await issueToken(before.core, administrator, member, {
      scope: 'workspace',
      workspaceIds: [workspaceId],
    });
    const otherToken = await issueToken(before.core, administrator, owner, {
      scope: 'workspace',
      workspaceIds: [workspaceId],
    });
    const memberExtraSession = await openSession(before.core, 'member', 'sign-in');
    const memberTurn = await startTask(
      before.core,
      workspaceId,
      member,
      undefined,
      'Own waiting task under unadmitted policy.'
    );
    const ownerTurn = await startTask(
      before.core,
      workspaceId,
      owner,
      undefined,
      'Another person waiting task under unadmitted policy.'
    );
    const beforeMemberCreds = ok(
      await before.core.call('credential.list', {}, memberExtraSession.session)
    ) as { items: { kind: string; id: string; current?: boolean }[] };
    const extraSessionId = beforeMemberCreds.items.find(
      (item) => item.kind === 'auth-session' && item.current
    )?.id;
    expect(extraSessionId).toBeTruthy();

    const dataRoot = before.core.dataRoot;
    await before.core.stop();

    // Keep the head and damage its normalized group evidence on the stopped Core.
    const db = new Database(coreTarget(dataRoot).dbPath, { fileMustExist: true });
    try {
      const changed = db
        .prepare(
          `INSERT INTO policy_revision_groups (scope_kind, scope_id, revision_id, group_ordinal, group_id)
         SELECT scope_kind, scope_id, revision_id, 1, 'unadmitted-hand-edit'
         FROM policy_heads WHERE scope_kind = 'server' AND scope_id = 'server'`
        )
        .run();
      expect(changed.changes).toBe(1);
      db.pragma('wal_checkpoint(TRUNCATE)');
    } finally {
      db.close();
    }

    // Keep work paused while checking which interruption and credential operations remain available.
    const serverConfigPath = join(dataRoot, 'config', 'server.jsonc');
    const rawConfig = await readFile(serverConfigPath, 'utf8');
    const edited = applyEdits(
      rawConfig,
      modify(rawConfig, ['security', 'pauseAgentWork'], true, {
        formattingOptions: { insertSpaces: true, tabSize: 2 },
      })
    );
    await writeFile(serverConfigPath, edited, 'utf8');

    const core = await startCore({ dataRoot, mode: 'server' });

    // Listing own credentials stays available (200) and hides server-wide credentials.
    const memberList = ok(await core.call('credential.list', {}, member.session)) as {
      canManageServerCredentials: boolean;
      items: { kind: string; id: string }[];
    };
    expect(memberList.canManageServerCredentials).toBe(false);
    expect(memberList.items.some((item) => item.id === memberOwnToken.tokenId)).toBe(true);
    expect(memberList.items.some((item) => item.id === otherToken.tokenId)).toBe(false);

    const adminList = ok(await core.call('credential.list', {}, administrator.session)) as {
      canManageServerCredentials: boolean;
      canManageOperationsDelegation: boolean;
      items: { kind: string; id: string }[];
    };
    expect(adminList.canManageServerCredentials).toBe(false);
    expect(adminList.canManageOperationsDelegation).toBe(false);
    expect(adminList.items.some((item) => item.id === otherToken.tokenId)).toBe(false);
    expect(adminList.items.some((item) => item.kind === 'nanohost-transport')).toBe(false);

    // Revoking an own Token and an own session stay available (200).
    ok(
      await core.call(
        'credential.revoke',
        { kind: 'access-token', id: memberOwnToken.tokenId },
        member.session
      )
    );
    ok(
      await core.call(
        'credential.revoke',
        { kind: 'auth-session', id: extraSessionId },
        member.session
      )
    );

    // Stopping an own Turn stays available (200).
    ok(
      await core.call(
        'turn.interrupt',
        { workspaceId, threadId: memberTurn.threadId, turnId: memberTurn.turnId },
        member.session
      )
    );

    // Operations on other people's credentials or Turns fail closed with typed 503.
    const revokeOther = await core.call(
      'credential.revoke',
      { kind: 'access-token', id: otherToken.tokenId },
      administrator.session
    );
    expect(revokeOther.status, revokeOther.raw).toBe(503);
    expect(revokeOther.body.code).toBe('policy_admission_unavailable');

    const interruptOther = await core.call(
      'turn.interrupt',
      { workspaceId, threadId: ownerTurn.threadId, turnId: ownerTurn.turnId },
      administrator.session
    );
    expect(interruptOther.status, interruptOther.raw).toBe(503);
    expect(interruptOther.body.code).toBe('policy_admission_unavailable');
  });

  it('applies a Server Policy restriction naming vault.admin to withdrawal while keeping a vault.withdraw restriction narrower than vault.admin', async () => {
    // A-POL-36, A-POL-39, A-IDN-21
    const core = await openDeployment();
    const { workspaceId, administrator, owner } = seed.team;
    // Give owner a server-admin Token so restricting administrator leaves another unrestricted administrator.
    await issueToken(core, administrator, owner, { scope: 'server-admin' });

    const secretForOwner = ok(
      await core.call(
        'vault.secret-create',
        { workspaceId, secretKind: 'api-key', material: `secret-${randomUUID()}` },
        administrator.session
      )
    );
    const grantForOwner = ok(
      await core.call(
        'vault.grant-create',
        {
          workspaceId,
          referenceId: secretForOwner.referenceId,
          injectionPath: 'gateway-only',
          destination: 'https://tool.example.test',
        },
        administrator.session
      )
    );
    const secretForAdmin = ok(
      await core.call(
        'vault.secret-create',
        { workspaceId, secretKind: 'api-key', material: `secret-${randomUUID()}` },
        administrator.session
      )
    );
    const grantForAdmin = ok(
      await core.call(
        'vault.grant-create',
        {
          workspaceId,
          referenceId: secretForAdmin.referenceId,
          injectionPath: 'gateway-only',
          destination: 'https://tool.example.test',
        },
        administrator.session
      )
    );

    // Pre-existing Policy written with only vault.admin refuses Workspace withdrawal (vault.withdraw) too.
    const denyOwnerVaultAdmin = serverUserProhibition(
      'restrict-owner-vault-admin',
      administrator.userId,
      owner.userId,
      ['vault.admin']
    );
    const proposal1 = await proposePolicy(core, provider, administrator, (document) => ({
      ...document,
      statements: [...document.statements, denyOwnerVaultAdmin],
    }));
    ok(await core.call('administration.configuration-apply', proposal1, administrator.session));

    expect(
      (
        await core.call(
          'vault.grant-revoke',
          { workspaceId, grantId: grantForOwner.grantId },
          owner.session
        )
      ).status
    ).toBe(403);
    expect(
      (
        await core.call(
          'vault.secret-revoke',
          { workspaceId, referenceId: secretForOwner.referenceId },
          owner.session
        )
      ).status
    ).toBe(403);

    // The stored Server Policy rule stays unchanged on disk (names only vault.admin, no rewrite).
    const storedServer = await readAdmittedPolicyDocumentOffMain(core.dataRoot);
    const storedRule = storedServer.statements.find((entry) => entry.id === denyOwnerVaultAdmin.id);
    expect(storedRule?.scope?.actions).toEqual(['vault.admin']);

    // Removing the vault.admin restriction restores owner withdrawal.
    const proposal2 = await proposePolicy(core, provider, administrator, (document) => ({
      ...document,
      statements: document.statements.filter(
        (entry: { id: string }) => entry.id !== denyOwnerVaultAdmin.id
      ),
    }));
    ok(await core.call('administration.configuration-apply', proposal2, administrator.session));
    const ownerWithdrew = ok(
      await core.call(
        'vault.grant-revoke',
        { workspaceId, grantId: grantForOwner.grantId },
        owner.session
      )
    );
    expect(ownerWithdrew.status).toBe('revoked');

    // Prohibiting only vault.withdraw refuses withdrawal for administrator but leaves vault.admin open.
    const denyAdminWithdraw = serverUserProhibition(
      'restrict-admin-vault-withdraw',
      owner.userId,
      administrator.userId,
      ['vault.withdraw']
    );
    const proposal3 = await proposePolicy(core, provider, owner, (document) => ({
      ...document,
      statements: [...document.statements, denyAdminWithdraw],
    }));
    ok(await core.call('administration.configuration-apply', proposal3, owner.session));

    expect(
      (
        await core.call(
          'vault.grant-revoke',
          { workspaceId, grantId: grantForAdmin.grantId },
          administrator.session
        )
      ).status
    ).toBe(403);
    expect(
      (
        await core.call(
          'vault.secret-revoke',
          { workspaceId, referenceId: secretForAdmin.referenceId },
          administrator.session
        )
      ).status
    ).toBe(403);

    const createdWhileWithdrawRestricted = ok(
      await core.call(
        'vault.secret-create',
        { workspaceId, secretKind: 'api-key', material: `secret-${randomUUID()}` },
        administrator.session
      )
    );
    expect(createdWhileWithdrawRestricted.status).toBe('active');
  });

  it('keeps a stored active gate on vault.grant-issue under vault.admin while the rest of the deployment serves', async () => {
    // A-POL-36, A-VLT-8
    const dataRoot = await copyRoot(seed.team.dataRoot);
    let core = await startCore({ dataRoot, mode: 'server' });
    const { workspaceId, administrator, owner } = seed.team;

    const secret = ok(
      await core.call(
        'vault.secret-create',
        { workspaceId, secretKind: 'git-login', material: `secret-${randomUUID()}` },
        administrator.session
      )
    );
    const { id: threadId } = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Grant gate thread', visibility: 'workspace' },
        owner.session
      )
    );
    const requestId = randomUUID();
    const { approvalRequestId, raisingTurnId: turnId } = ok(
      await core.call(
        'vault.grant-request',
        {
          workspaceId,
          threadId,
          requestId,
          terms: {
            referenceId: secret.referenceId,
            ownerScope: 'workspace',
            lifetime: 'workspace',
            injectionPath: 'runtime-token',
          },
        },
        owner.session,
        requestId
      )
    );
    ok(
      await core.call(
        'approval.respond',
        { workspaceId, threadId, turnId, approvalRequestId, decision: 'granted' },
        administrator.session,
        randomUUID()
      )
    );

    await core.stop();
    await arrangeMissingCheck(dataRoot, administrator.userId, {
      workspaceId,
      operation: 'vault.grant-issue',
      right: 'vault.admin',
    });
    core = await startCore({ dataRoot, mode: 'server' });

    // The stored Policy validates and the rest of the deployment continues serving.
    expect((await core.call('workspace.list', {}, owner.session)).status).toBe(200);
    expect((await core.call('thread.list', { workspaceId }, administrator.session)).status).toBe(
      200
    );

    // The stored active gate on vault.grant-issue still refuses issuance and creates no grant.
    const issued = await core.call(
      'vault.grant-issue',
      { workspaceId, threadId, approvalRequestId },
      administrator.session
    );
    expect(issued.status, issued.raw).toBe(403);
    expect(
      ok(await core.call('vault.grant-list', { workspaceId }, administrator.session)).items
    ).toEqual([]);
  });

  it('enforces a stored vault.admin restriction on Server and on Workspace across Vault lists, grant requests, and grant issuance while keeping personal Login sharing for unrestricted members', async () => {
    // A-POL-36, A-POL-39, A-VLT-8
    const dataRoot = await copyRoot(seed.team.dataRoot);
    const { workspaceId, administrator, owner, member } = seed.team;

    // Seed a personal Codex Login owned by member on the stopped Data Root.
    const serverCfg = JSON.parse(
      await readFile(join(dataRoot, 'config', 'server.jsonc'), 'utf8')
    ) as {
      vault?: { encryptedFile?: { keyFilePath?: string } };
    };
    const keyFilePath = serverCfg.vault?.encryptedFile?.keyFilePath;
    expect(keyFilePath).toBeTruthy();
    const masterKey = await readFile(keyFilePath!);
    const vault = createVaultUnlockState({ dataRoot });
    await vault.unlock({ masterKey });
    const loginRefId = allocateEntityId('vault');
    await vault.backend().store(
      {
        referenceId: loginRefId,
        material: JSON.stringify({ tokens: { access_token: 'fixture-login-token' } }),
        metadata: { ownerScope: 'user', userId: member.userId },
      },
      async (_version, sealed) => {
        const created = await createVaultReferenceOffMain(dataRoot, {
          sealed,
          actor: { kind: 'system', id: 'core', responsibleUserId: null },
          referenceId: loginRefId,
          ownerScope: 'user',
          userId: member.userId,
          displayName: 'Member Codex Login',
          secretKind: 'codex-auth-json',
          login: { provider: 'codex', accountId: 'acct-member', quarantined: false },
        });
        return created.reference;
      }
    );
    await shutdownCoreStorageClient(dataRoot);
    await shutdownFileWorker();

    const core = await startCore({ dataRoot, mode: 'server' });
    const secret = ok(
      await core.call(
        'vault.secret-create',
        { workspaceId, secretKind: 'git-login', material: `secret-${randomUUID()}` },
        administrator.session
      )
    );
    const openThread = async (name: string) =>
      ok(
        await core.call(
          'thread.create',
          { workspaceId, name, visibility: 'workspace' },
          member.session
        )
      ).id as string;

    const lists = ['vault.reference-list', 'vault.grant-list'] as const;

    // Unrestricted plain member reads the Vault lists and shares their own personal Login.
    for (const op of lists) {
      expect((await core.call(op, { workspaceId }, member.session)).status, op).toBe(200);
    }
    const sharedLogin = ok(
      await core.call(
        'vault.share-create',
        {
          workspaceId,
          referenceId: loginRefId,
          audience: 'own-work',
          workersMayHold: false,
        },
        member.session
      )
    );
    expect(sharedLogin.shareId).toEqual(expect.any(String));
    const loginShareId = sharedLogin.shareId as string;
    const revokeShare = ok(
      await core.call(
        'vault.share-create',
        {
          workspaceId,
          referenceId: loginRefId,
          audience: 'own-work',
          workersMayHold: false,
        },
        member.session
      )
    );
    expect(revokeShare.shareId).toEqual(expect.any(String));
    expect(revokeShare.shareId).not.toBe(loginShareId);
    const loginTerms = {
      referenceId: loginRefId,
      ownerScope: 'workspace' as const,
      lifetime: 'workspace' as const,
      injectionPath: 'runtime-token' as const,
      shareId: loginShareId,
    };
    const consentThread = await openThread('Member login consent');
    const withoutShare = await core.call(
      'vault.grant-request',
      {
        workspaceId,
        threadId: consentThread,
        requestId: randomUUID(),
        terms: {
          referenceId: loginRefId,
          ownerScope: 'workspace',
          lifetime: 'workspace',
          injectionPath: 'runtime-token',
        },
      },
      member.session,
      randomUUID()
    );
    expect(withoutShare.status).toBeGreaterThanOrEqual(400);
    expect(withoutShare.status).toBeLessThan(500);
    const consentRequestId = randomUUID();
    const consentReq = ok(
      await core.call(
        'vault.grant-request',
        {
          workspaceId,
          threadId: consentThread,
          requestId: consentRequestId,
          terms: loginTerms,
        },
        member.session,
        consentRequestId
      )
    );
    const memberApproval = await core.call(
      'approval.respond',
      {
        workspaceId,
        threadId: consentThread,
        turnId: consentReq.raisingTurnId,
        approvalRequestId: consentReq.approvalRequestId,
        decision: 'granted',
      },
      member.session,
      randomUUID()
    );
    expect(memberApproval.status, memberApproval.raw).toBe(403);
    ok(
      await core.call(
        'approval.respond',
        {
          workspaceId,
          threadId: consentThread,
          turnId: consentReq.raisingTurnId,
          approvalRequestId: consentReq.approvalRequestId,
          decision: 'granted',
        },
        administrator.session,
        randomUUID()
      )
    );
    const issuedConsent = ok(
      await core.call(
        'vault.grant-issue',
        {
          workspaceId,
          threadId: consentThread,
          approvalRequestId: consentReq.approvalRequestId,
        },
        administrator.session
      )
    );
    expect(issuedConsent.grantId).toBeTruthy();
    const grantIds = async () => {
      const { items } = ok(
        await core.call('vault.grant-list', { workspaceId }, administrator.session)
      );
      return new Set(items.map(({ grantId }: { grantId: string }) => grantId));
    };
    const unrestrictedGrants = await grantIds();
    expect(unrestrictedGrants).toContain(issuedConsent.grantId);

    // Prepare approved personal Login requests to test grant-issue under Server and Workspace vault.admin restrictions.
    const prepareApprovedLoginRequest = async (name: string) => {
      const threadId = await openThread(name);
      const requestId = randomUUID();
      const requested = ok(
        await core.call(
          'vault.grant-request',
          {
            workspaceId,
            threadId,
            requestId,
            terms: loginTerms,
          },
          member.session,
          requestId
        )
      );
      ok(
        await core.call(
          'approval.respond',
          {
            workspaceId,
            threadId,
            turnId: requested.raisingTurnId,
            approvalRequestId: requested.approvalRequestId,
            decision: 'granted',
          },
          administrator.session,
          randomUUID()
        )
      );
      return { threadId, approvalRequestId: requested.approvalRequestId as string };
    };
    const approvedServerScope = await prepareApprovedLoginRequest('Approved for Server check');
    const approvedWorkspaceScope = await prepareApprovedLoginRequest(
      'Approved for Workspace check'
    );
    const approvedAdminServer = await prepareApprovedLoginRequest(
      'Approved for administrator Server check'
    );
    const approvedAdminWorkspace = await prepareApprovedLoginRequest(
      'Approved for administrator Workspace check'
    );
    const requestThread = await openThread('Request check thread');

    const assertRestricted = async (
      label: string,
      approved: { readonly threadId: string; readonly approvalRequestId: string }
    ) => {
      for (const op of lists) {
        const reply = await core.call(op, { workspaceId }, member.session);
        expect(reply.status, `${label} ${op}: ${reply.raw}`).toBe(403);
      }
      const reqWorkspaceSecret = await core.call(
        'vault.grant-request',
        {
          workspaceId,
          threadId: requestThread,
          requestId: randomUUID(),
          terms: {
            referenceId: secret.referenceId,
            ownerScope: 'workspace',
            lifetime: 'workspace',
            injectionPath: 'runtime-token',
          },
        },
        member.session,
        randomUUID()
      );
      expect(reqWorkspaceSecret.status, `${label} grant-request workspace`).toBe(403);
      const reqLogin = await core.call(
        'vault.grant-request',
        {
          workspaceId,
          threadId: requestThread,
          requestId: randomUUID(),
          terms: loginTerms,
        },
        member.session,
        randomUUID()
      );
      expect(reqLogin.status, `${label} grant-request login`).toBe(403);
      const memberIssue = await core.call(
        'vault.grant-issue',
        {
          workspaceId,
          threadId: approved.threadId,
          approvalRequestId: approved.approvalRequestId,
        },
        member.session
      );
      expect(memberIssue.status, `${label} member grant-issue login`).toBe(403);
      // A-VLT-29: an eligible issuer cannot replace the requester's lost authority.
      const administratorIssue = await core.call(
        'vault.grant-issue',
        { workspaceId, ...approved },
        administrator.session
      );
      expect(administratorIssue.status, `${label} administrator grant-issue login`).toBe(403);
      expect(await grantIds(), label).toEqual(unrestrictedGrants);
      // Another unrestricted member still reads the lists.
      for (const op of lists) {
        const reply = await core.call(op, { workspaceId }, owner.session);
        expect(reply.status, `${label} owner ${op}: ${reply.raw}`).toBe(200);
      }
    };

    const assertAdministratorIssueRestricted = async (
      label: string,
      approved: { readonly threadId: string; readonly approvalRequestId: string }
    ) => {
      // The requester still has the Workspace read right in both issuer-only cases.
      ok(await core.call('vault.grant-list', { workspaceId }, member.session));
      const issueLogin = await core.call(
        'vault.grant-issue',
        {
          workspaceId,
          threadId: approved.threadId,
          approvalRequestId: approved.approvalRequestId,
        },
        administrator.session
      );
      expect(issueLogin.status, `${label} administrator grant-issue login`).toBe(403);
    };

    // 1. Server-scoped prohibition naming only vault.admin.
    const denyServer = serverUserProhibition(
      'restrict-member-vault-admin-server',
      administrator.userId,
      member.userId,
      ['vault.admin']
    );
    const applyServer = await proposePolicy(core, provider, administrator, (document) => ({
      ...document,
      statements: [...document.statements, denyServer],
    }));
    ok(await core.call('administration.configuration-apply', applyServer, administrator.session));
    await assertRestricted('server-vault-admin', approvedServerScope);
    // A-VLT-34: the User takes the own share back under a restriction.
    const restrictedRevoke = ok(
      await core.call('vault.share-revoke', { shareId: revokeShare.shareId }, member.session)
    );
    expect(restrictedRevoke.shareId).toBe(revokeShare.shareId);

    // 2. Workspace-scoped prohibition naming only vault.admin.
    const denyWorkspace = serverUserProhibition(
      'restrict-member-vault-admin-workspace',
      administrator.userId,
      member.userId,
      ['vault.admin'],
      { owner: { kind: 'workspace', workspaceId }, kind: 'workspace', id: workspaceId }
    );
    const applyWorkspace = await proposePolicy(core, provider, administrator, (document) => ({
      ...document,
      statements: [
        ...document.statements.filter((entry: { id: string }) => entry.id !== denyServer.id),
        denyWorkspace,
      ],
    }));
    ok(
      await core.call('administration.configuration-apply', applyWorkspace, administrator.session)
    );
    await assertRestricted('workspace-vault-admin', approvedWorkspaceScope);

    // A-POL-83: replacing a Server prohibition with a Workspace one needs a different administrator from the restricted issuer.
    await issueToken(core, administrator, owner, { scope: 'server-admin' });
    const secondAdmin = await openSession(core, 'owner', 'sign-in');
    const denyAdminServer = serverUserProhibition(
      'restrict-admin-vault-admin-server',
      secondAdmin.userId,
      administrator.userId,
      ['vault.admin']
    );
    const applyAdminServer = await proposePolicy(core, provider, secondAdmin, (document) => ({
      ...document,
      statements: [
        ...document.statements.filter((entry: { id: string }) => entry.id !== denyWorkspace.id),
        denyAdminServer,
      ],
    }));
    ok(
      await core.call('administration.configuration-apply', applyAdminServer, secondAdmin.session)
    );
    await assertAdministratorIssueRestricted('server-admin-vault-admin', approvedAdminServer);

    const denyAdminWorkspace = serverUserProhibition(
      'restrict-admin-vault-admin-workspace',
      secondAdmin.userId,
      administrator.userId,
      ['vault.admin'],
      { owner: { kind: 'workspace', workspaceId }, kind: 'workspace', id: workspaceId }
    );
    const applyAdminWorkspace = await proposePolicy(core, provider, secondAdmin, (document) => ({
      ...document,
      statements: [
        ...document.statements.filter((entry: { id: string }) => entry.id !== denyAdminServer.id),
        denyAdminWorkspace,
      ],
    }));
    ok(
      await core.call(
        'administration.configuration-apply',
        applyAdminWorkspace,
        secondAdmin.session
      )
    );
    await assertAdministratorIssueRestricted('workspace-admin-vault-admin', approvedAdminWorkspace);
  });

  it('keeps a Server prohibition and a required gate in force after their authoring administrator loses the server-admin Token', async () => {
    // A-POL-93
    const core = await openDeployment();
    const { workspaceId, administrator, owner, member } = seed.team;
    await issueToken(core, administrator, owner, { scope: 'server-admin' });
    const ownerAdmin = await openSession(core, 'owner', 'sign-in');

    const secret = ok(
      await core.call(
        'vault.secret-create',
        { workspaceId, secretKind: 'git-login', material: `secret-${randomUUID()}` },
        administrator.session
      )
    );
    const prepareApprovedGrant = async (name: string) => {
      const { id: threadId } = ok(
        await core.call(
          'thread.create',
          { workspaceId, name, visibility: 'workspace' },
          ownerAdmin.session
        )
      );
      const requestId = randomUUID();
      const requested = ok(
        await core.call(
          'vault.grant-request',
          {
            workspaceId,
            threadId,
            requestId,
            terms: {
              referenceId: secret.referenceId,
              ownerScope: 'workspace',
              lifetime: 'workspace',
              injectionPath: 'runtime-token',
            },
          },
          ownerAdmin.session,
          requestId
        )
      );
      ok(
        await core.call(
          'approval.respond',
          {
            workspaceId,
            threadId,
            turnId: requested.raisingTurnId,
            approvalRequestId: requested.approvalRequestId,
            decision: 'granted',
          },
          ownerAdmin.session,
          randomUUID()
        )
      );
      return {
        threadId: threadId as string,
        approvalRequestId: requested.approvalRequestId as string,
      };
    };
    const approvedBefore = await prepareApprovedGrant('Required gate thread before revocation');
    const approvedAfter = await prepareApprovedGrant('Required gate thread after revocation');

    // Administrator authors both a Server prohibition on member and a required deterministic gate on vault.grant-issue for owner.
    const workspaceContainer = {
      owner: { kind: 'workspace' as const, workspaceId },
      kind: 'workspace' as const,
      id: workspaceId,
    };
    const gateScope = {
      subjects: [{ kind: 'human' as const, id: owner.userId }],
      actions: ['vault.admin'],
      resources: [{ kind: 'container' as const, container: workspaceContainer }],
    };
    const prohibition = serverUserProhibition(
      'deny-member-write-outlives-admin-token',
      administrator.userId,
      member.userId,
      ['workspace.write']
    );
    const requiredGate = {
      id: 'required-grant-issue-gate-outlives-admin-token',
      kind: 'binding' as const,
      state: 'active' as const,
      operation: 'vault.grant-issue',
      stage: 'decide' as const,
      mode: 'gate' as const,
      participant: {
        kind: 'deterministic' as const,
        id: 'required-grant-gate',
        version: policyDigest({ gate: 'required-grant-gate' }),
      },
      author: { kind: 'human' as const, id: administrator.userId },
      authority: { kind: 'human' as const, userId: administrator.userId },
      authoredAt: '2026-12-25T00:00:00.000Z',
      scope: gateScope,
      inputDisclosure: gateScope,
      order: 0,
      timeoutMs: 1_000,
      failure: 'error' as const,
      circuit: { failures: 2, recoveryAfterMs: 1_000 },
      lifetime: { anchor: workspaceContainer },
    };
    const proposal = await proposePolicy(core, provider, administrator, (document) => ({
      ...document,
      statements: [...document.statements, prohibition, requiredGate],
    }));
    ok(await core.call('administration.configuration-apply', proposal, administrator.session));

    // Before Token revocation: both the Server prohibition and the required gate refuse.
    expect(
      (
        await core.call(
          'thread.create',
          { workspaceId, name: 'Member blocked before revocation', visibility: 'workspace' },
          member.session
        )
      ).status
    ).toBe(403);
    expect(
      (await core.call('vault.grant-issue', { workspaceId, ...approvedBefore }, ownerAdmin.session))
        .status
    ).toBe(403);

    // Revoke administrator's server-admin Token so administrator loses authority.
    ok(
      await core.call(
        'credential.revoke',
        { kind: 'access-token', id: seed.team.setup.record.tokenId },
        ownerAdmin.session
      )
    );
    expect((await core.call('vault.status', {}, administrator.session)).status).toBe(403);

    // After Token revocation: both the Server prohibition and the required gate stay in force.
    expect(
      (
        await core.call(
          'thread.create',
          { workspaceId, name: 'Member blocked after revocation', visibility: 'workspace' },
          member.session
        )
      ).status
    ).toBe(403);
    const issuedAfterLoss = await core.call(
      'vault.grant-issue',
      { workspaceId, ...approvedAfter },
      ownerAdmin.session
    );
    expect(issuedAfterLoss.status, issuedAfterLoss.raw).toBe(403);
    expect(
      ok(await core.call('vault.grant-list', { workspaceId }, ownerAdmin.session)).items
    ).toEqual([]);
  });

  it('restricts showing a known Workspace item with vault.read and still permits adding an item', async () => {
    // A-POL-128
    const core = await openDeployment();
    const { workspaceId, administrator, member } = seed.team;
    const item = () => ({
      workspaceId,
      secretKind: 'api-key',
      fields: [{ id: 'key', type: 'concealed', value: randomUUID() }],
      peopleMaySee: true,
    });
    const { referenceId } = ok(
      await core.call('vault.secret-create', item(), administrator.session)
    );
    const show = async () =>
      (
        await core.call(
          'vault.secret-reveal',
          { workspaceId, referenceId, confirmed: true },
          member.session
        )
      ).status;
    expect(await show()).toBe(200);

    const statement = serverUserProhibition(
      'restrict-member-vault-read',
      administrator.userId,
      member.userId,
      ['vault.read']
    );
    const proposal = await proposePolicy(core, provider, administrator, (document) => ({
      ...document,
      statements: [...document.statements, statement],
    }));
    ok(await core.call('administration.configuration-apply', proposal, administrator.session));
    expect((await core.call('vault.reference-list', { workspaceId }, member.session)).status).toBe(
      403
    );
    expect(
      ok(await core.call('vault.secret-create', item(), member.session)).referenceId
    ).toBeTruthy();
    expect(await show()).toBe(403);
  });
});
