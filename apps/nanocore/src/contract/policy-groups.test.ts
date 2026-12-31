// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import {
  POLICY_DOCUMENT_MAX_GROUP_MEMBERSHIPS,
  POLICY_GROUP_MAX_MEMBERS,
  type PolicyDocumentV1,
} from '@openkit/protocol';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { readAdmittedPolicyDocumentOffMain } from '../policy/admitted-document.js';
import { comparePermissionDecisionRules } from '../policy/decision-rules.js';
import { listWorkspacePermissionDecisionsOffMain } from '../policy/permission-decisions.js';
import {
  readWorkspacePolicyHeadForResourceRequest,
  validateWorkspaceResourcePolicyGroups,
} from '../policy/resource-policy-requests.js';
import { validatePolicyDocument } from '../policy/statements.js';
import { evaluatePolicyKernel } from '../policy/workspace-access.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { BirdApp } from '../test-support/app-actions.js';
import {
  applyStandingConfig,
  type Core,
  copyRoot,
  disposeCores,
  joinWorkspace,
  ok,
  openSession,
  type Person,
  readStandingConfig,
  startCore,
  stopCores,
} from '../test-support/core-process.js';
import { mcpToolDef } from '../test-support/mcp-action-fixture.js';
import { createMcpHttpStub, type McpHttpStub } from '../test-support/mcp-http-stub.js';
import {
  lastToolResult,
  type ModelProvider,
  proposePolicy,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import { closeAgents, connectAgent, issueToken } from '../test-support/outside-agent.js';
import {
  accepted,
  endOfTask,
  openBeforeTheHost,
  openWorkers,
  seedWorkers,
  startTask,
  WORKER_AGENT,
  type WorkerSeed,
  type WorkerTurn,
  workerTurn,
} from '../test-support/outside-host.js';
import { openOperator, registerTool } from '../test-support/stored-credentials.js';

/*
 * Contract for sprint-access section 4.2 (Groups of persons in a restriction):
 * - Moving a person into and out of a Policy group via member-only edits updates direct requests,
 *   Worker Tool calls, queued Turn launches, and decision rule comparisons without changing
 *   statement bytes.
 * - Restrictions naming a group survive restarts and author departure (A-POL-93), prevent
 *   self-widening and administrator lockout, surface unknown-member count warnings in preview,
 *   and never leak group names or members to non-Policy callers.
 * - An open require_approval Action approval invalidates after a member-only group edit.
 * - A document at the 4,096 total-memberships limit saves, restarts, and evaluates cleanly.
 */

const SERVER = 'team-tool';
let upstream: McpHttpStub;
let provider: ModelProvider;
let seed: WorkerSeed;

function workspaceContainer(workspaceId: string) {
  return {
    kind: 'container' as const,
    container: {
      owner: { kind: 'workspace' as const, workspaceId },
      kind: 'workspace' as const,
      id: workspaceId,
    },
  };
}

function serverAnchor() {
  return { owner: { kind: 'server' as const }, kind: 'server' as const, id: 'server' };
}

function workspaceAnchor(workspaceId: string) {
  return {
    owner: { kind: 'workspace' as const, workspaceId },
    kind: 'workspace' as const,
    id: workspaceId,
  };
}

async function applyPolicy(
  core: Core,
  administrator: Person,
  mutate: (document: Record<string, unknown>) => Record<string, unknown>
) {
  const candidate = await proposePolicy(
    core,
    provider,
    administrator,
    mutate as Parameters<typeof proposePolicy>[3]
  );
  ok(await core.call('administration.configuration-apply', candidate, administrator.session));
  return candidate;
}

beforeAll(async () => {
  upstream = await createMcpHttpStub({ toolNames: ['echo'] });
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
  const { dataRoot, administrator } = seed.team;
  const core = await startCore({ dataRoot, mode: 'server', identified: true });
  const agentKey = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'agent',
    instanceId: WORKER_AGENT,
  };
  const currentAgent = await readStandingConfig(core, administrator.session, agentKey);
  await applyStandingConfig(
    core,
    administrator.session,
    agentKey,
    { ...currentAgent.document, mcp: [{ id: SERVER }] },
    currentAgent,
    `Attach ${SERVER} MCP server to ${WORKER_AGENT} for policy-groups test fixture.`
  );
  const operator = await openOperator(core, administrator);
  await registerTool(core, operator, { kind: 'server' }, upstream.url);
  const { referenceId: personRef } = ok(
    await core.call(
      'vault.server-mcp-secret-create',
      { material: `fixture-person-${randomUUID()}` },
      operator
    )
  );
  const { grantId: personGrantId } = ok(
    await core.call(
      'vault.server-mcp-grant-create',
      {
        referenceId: personRef,
        actionMcpTarget: { serverId: SERVER, endpoint: upstream.url, slot: 'token' },
      },
      operator
    )
  );
  const { entry, readSet, credentialBindings } = ok(
    await core.call('administration.server-mcp-read', { mcpId: SERVER }, operator)
  );
  ok(
    await core.call(
      'administration.server-mcp-update-binding',
      {
        mcpId: SERVER,
        expectedReadSet: readSet,
        bindingRevision: entry.bindingRevision,
        allowedTools: ['echo'],
        enabled: true,
        schemaPolicy: 'tracking',
        timeoutMs: 10_000,
        personActions: {
          tools: [{ name: 'echo', effect: 'read', definition: mcpToolDef('echo') }],
          credentialBindings: [
            {
              slot: 'token',
              vaultGrantId: personGrantId,
              sink: { kind: 'header', name: 'Authorization' },
              presentation: 'bearer',
            },
          ],
        },
        credentialBindings,
      },
      operator
    )
  );
  await core.stop();
}, 300_000);

afterEach(async () => {
  await closeAgents();
  await stopCores();
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
  await upstream?.close();
});

describe('Policy groups in restrictions contract (sprint-access 4.2)', () => {
  it('enforces member-only group edits across direct requests, Worker Tool calls, queued Turn launches, restarts, and A-POL-93 author departure without leaking group names', async () => {
    const { workspaceId, owner, member, administrator } = seed.team;
    const { core, host } = await openWorkers(seed);

    let releaseFirst = () => {};
    const firstDone = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    host.worker = async (turn) => {
      await turn.start();
      await firstDone;
      accepted(await turn.finish());
    };

    const task = await startTask(core, workspaceId, member);
    const turn: WorkerTurn = await workerTurn(host, task);

    // 1. Create group `contractors` with NO members, prohibiting workspace.write + Team Tool echo + turn.run.
    const statements = [
      {
        id: 'group-block-write',
        kind: 'permission',
        state: 'active',
        effect: 'prohibit',
        author: { kind: 'human', id: administrator.userId },
        authority: { kind: 'human', userId: administrator.userId },
        authoredAt: '2026-12-26T00:00:00.000Z',
        grant: { kind: 'ordinary' },
        lifetime: { anchor: serverAnchor() },
        scope: {
          subjects: [{ kind: 'group', id: 'contractors' }],
          actions: ['workspace.write'],
          resources: [workspaceContainer(workspaceId)],
        },
      },
      {
        id: 'group-block-echo',
        kind: 'permission',
        state: 'active',
        effect: 'prohibit',
        author: { kind: 'human', id: administrator.userId },
        authority: { kind: 'human', userId: administrator.userId },
        authoredAt: '2026-12-26T00:00:00.000Z',
        grant: { kind: 'ordinary' },
        lifetime: { anchor: workspaceAnchor(workspaceId) },
        scope: {
          subjects: [{ kind: 'group', id: 'contractors' }],
          actions: ['tool.use'],
          resources: [{ kind: 'mcp-tool', workspaceId, serverId: SERVER, toolName: 'echo' }],
        },
      },
    ];

    await applyPolicy(core, administrator, () => ({
      schemaVersion: 1,
      groups: [{ id: 'contractors', members: [] }],
      statements,
    }));

    // Not in group: direct request and Worker Tool call both succeed.
    ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Before group add', visibility: 'workspace' },
        member.session
      )
    );
    const echoBefore = await turn.tool(SERVER, 'echo', { message: 'ok-before' }, randomUUID());
    expect(echoBefore.status).toBe(200);
    expect(JSON.parse(echoBefore.text).result.isError).not.toBe(true);

    // 2. Member-only edit: add `member` to `contractors` (statement bytes unchanged!).
    await applyPolicy(core, administrator, (doc) => ({
      ...doc,
      groups: [{ id: 'contractors', members: [member.userId] }],
    }));

    // Direct request refused, and refusal leaks neither group name nor member list.
    const refusedDirect = await core.call(
      'thread.create',
      { workspaceId, name: 'Blocked while in group', visibility: 'workspace' },
      member.session
    );
    expect(refusedDirect.status).toBe(403);
    expect(JSON.stringify(refusedDirect.body)).not.toContain('contractors');
    expect(JSON.stringify(refusedDirect.body)).not.toContain(member.userId);

    // Worker acting for `member` is immediately blocked on the Tool call.
    const echoInGroup = await turn.tool(
      SERVER,
      'echo',
      { message: 'blocked-in-group' },
      randomUUID()
    );
    expect(echoInGroup.status).toBe(200);
    expect(JSON.parse(echoInGroup.text).result.isError).toBe(true);
    expect(echoInGroup.text).not.toContain('contractors');

    // Public list for `member` never leaks group names or evaluatedRules.
    const listedForMember = ok(
      await core.call('permission.workspace-list', { workspaceId }, member.session)
    );
    expect(JSON.stringify(listedForMember)).not.toContain('contractors');

    releaseFirst();
    expect(await endOfTask(core, host, task, owner)).toMatchObject({ status: 'completed' });

    // 3. Survives Core restart: member stays restricted after full restart.
    const persistedRoot = core.dataRoot;
    await core.stop();
    // Capture the exact stored Server Policy document (with server-stamped authoredAt) while `member`
    // is in `contractors`, before the member-only edit removes them.
    const savedServerWhileInGroup = await readAdmittedPolicyDocumentOffMain(persistedRoot);
    const restarted = await startCore({
      dataRoot: persistedRoot,
      mode: 'server',
      identified: true,
    });
    const refusedAfterRestart = await restarted.call(
      'thread.create',
      { workspaceId, name: 'Still blocked after restart', visibility: 'workspace' },
      member.session
    );
    expect(refusedAfterRestart.status).toBe(403);

    // 4. Member-only edit removes `member` from `contractors` -> direct request succeeds again.
    await applyPolicy(restarted, administrator, (doc) => ({
      ...doc,
      groups: [{ id: 'contractors', members: [] }],
    }));
    ok(
      await restarted.call(
        'thread.create',
        { workspaceId, name: 'Allowed after leaving group', visibility: 'workspace' },
        member.session
      )
    );

    // 5. Add a second admin who authors a group restriction on `member`, then disable that author -> A-POL-93 keeps restriction active!
    const secondAdmin = await openSession(restarted, 'second-admin-1', 'sign-up');
    await joinWorkspace(restarted, workspaceId, owner, secondAdmin);
    await issueToken(restarted, administrator, secondAdmin, { scope: 'server-admin' });
    const secondAdminSignedIn = await openSession(restarted, 'second-admin-1', 'sign-in');
    await applyPolicy(restarted, secondAdminSignedIn, () => ({
      schemaVersion: 1,
      groups: [{ id: 'departed-author-group', members: [member.userId] }],
      statements: [
        {
          id: 'group-outlives-author',
          kind: 'permission',
          state: 'active',
          effect: 'prohibit',
          author: { kind: 'human', id: secondAdmin.userId },
          authority: { kind: 'human', userId: secondAdmin.userId },
          authoredAt: '2026-12-26T00:00:00.000Z',
          grant: { kind: 'ordinary' },
          lifetime: { anchor: serverAnchor() },
          scope: {
            subjects: [{ kind: 'group', id: 'departed-author-group' }],
            actions: ['workspace.write'],
            resources: [workspaceContainer(workspaceId)],
          },
        },
      ],
    }));
    ok(
      await restarted.call(
        'user.disable',
        { targetUserId: secondAdmin.userId },
        administrator.session
      )
    );
    const stillBlockedAfterAuthorLeft = await restarted.call(
      'thread.create',
      { workspaceId, name: 'Blocked after author disabled', visibility: 'workspace' },
      member.session
    );
    expect(stillBlockedAfterAuthorLeft.status).toBe(403);

    // Check decision-rules comparison: exact stored authoredAt gives `same` before the member edit,
    // and changing ONLY `groups` (keeping exact stored statement bytes & authoredAt) gives `changed`.
    await restarted.stop();
    const storedDecisions = await listWorkspacePermissionDecisionsOffMain(
      persistedRoot,
      workspaceId,
      CORE_CALLER
    );
    const groupToolDeny = storedDecisions.find(
      (row) =>
        row.enforcementPoint === 'worker.tool-call' &&
        row.evaluatedRules?.entries.some((entry) => entry.statementId === 'group-block-echo')
    );
    expect(groupToolDeny?.evaluatedRules?.entries).toEqual([
      expect.objectContaining({
        document: 'server',
        statementId: 'group-block-echo',
        role: 'decided',
      }),
    ]);
    expect(
      comparePermissionDecisionRules(groupToolDeny!, {
        server: savedServerWhileInGroup,
        workspace: null,
      })
    ).toEqual({
      rules: [
        {
          document: 'server',
          statementId: 'group-block-echo',
          role: 'decided',
          state: 'same',
        },
      ],
      rulesTruncated: false,
    });
    const policyAfterEmpty: PolicyDocumentV1 = {
      ...savedServerWhileInGroup,
      groups: [{ id: 'contractors', members: [] }],
    };
    const compared = comparePermissionDecisionRules(groupToolDeny!, {
      server: policyAfterEmpty,
      workspace: null,
    });
    expect(compared).toEqual({
      rules: [
        {
          document: 'server',
          statementId: 'group-block-echo',
          role: 'decided',
          state: 'changed',
        },
      ],
      rulesTruncated: false,
    });
  });

  it('invalidates an open require_approval Action approval on a member-only group edit and enforces self-widening, admin lockout, and unknown-member preview warnings', async () => {
    const { workspaceId, owner, member, administrator } = seed.team;
    const dataRoot = await copyRoot(seed.team.dataRoot);
    const core = await startCore({ dataRoot, mode: 'server', identified: true });

    // 1. Set up a Light App with an exported Action and a group `require_approval` rule on `action.execute`.
    const birds = await BirdApp.create(core, workspaceId, owner);
    const { token: memberSecret } = await issueToken(core, administrator, member, {
      scope: 'workspace',
      workspaceIds: [workspaceId],
    });
    const memberAgent = await connectAgent(core, memberSecret);
    const callPayload = (await birds.find(memberAgent))({ kind: 'egret', seen: 3 });

    const requireApprovalStmt = {
      id: 'group-action-approval',
      kind: 'permission',
      state: 'active',
      effect: 'require_approval',
      author: { kind: 'human', id: administrator.userId },
      authority: { kind: 'human', userId: administrator.userId },
      authoredAt: '2026-12-26T00:00:00.000Z',
      grant: { kind: 'ordinary' },
      lifetime: { anchor: workspaceAnchor(workspaceId) },
      scope: {
        subjects: [{ kind: 'group', id: 'action-gated' }],
        actions: ['action.execute'],
        resources: [workspaceContainer(workspaceId)],
      },
    };
    await applyPolicy(core, administrator, () => ({
      schemaVersion: 1,
      groups: [{ id: 'action-gated', members: [member.userId] }],
      statements: [requireApprovalStmt],
    }));

    // Call asks for approval bound to the group's effective statement digest.
    const firstAsk = await memberAgent.call('action.call', callPayload);
    expect(firstAsk.refused).toBe(true);
    expect(firstAsk.answer.code).toBe('approval_required');
    const {
      approvalRequestId,
      threadId: approvalThreadId,
      turnId: approvalTurnId,
    } = firstAsk.answer.details as {
      approvalRequestId: string;
      threadId: string;
      turnId: string;
    };

    // Member-only edit adds `owner` to `action-gated` (statement bytes unchanged).
    await applyPolicy(core, administrator, (doc) => ({
      ...doc,
      groups: [{ id: 'action-gated', members: [member.userId, owner.userId] }],
    }));

    // Approving the earlier request must NOT execute the Action because the group's effective digest changed.
    await core.call(
      'approval.respond',
      {
        workspaceId,
        approvalRequestId,
        threadId: approvalThreadId,
        turnId: approvalTurnId,
        decision: 'granted',
      },
      member.session
    );
    const followUp = await memberAgent.call('action.call', callPayload);
    expect(followUp.refused, followUp.texts[0]).toBe(true);
    expect(followUp.answer.code, followUp.texts[0]).toBe('action_not_run');
    expect(await birds.records()).toEqual([]);

    // 2. Admin lockout via group prohibition on `turn.run` is refused with 409 policy_no_administrator_left.
    const lockoutAttempt = await proposePolicy(core, provider, administrator, () => ({
      schemaVersion: 1,
      groups: [{ id: 'locked-admins', members: [administrator.userId] }],
      statements: [
        {
          id: 'lockout-group',
          kind: 'permission',
          state: 'active',
          effect: 'prohibit',
          author: { kind: 'human', id: administrator.userId },
          authority: { kind: 'human', userId: administrator.userId },
          authoredAt: '2026-12-26T00:00:00.000Z',
          grant: { kind: 'ordinary' },
          lifetime: { anchor: serverAnchor() },
          scope: {
            subjects: [{ kind: 'group', id: 'locked-admins' }],
            actions: ['turn.run'],
            resources: [{ kind: 'container', container: serverAnchor() }],
          },
        },
      ],
    })).catch((error: unknown) => error);
    expect(lockoutAttempt).toBeInstanceOf(Error);
    expect(String(lockoutAttempt)).toContain('policy_no_administrator_left');

    // 3. Self-widening via removing oneself from a restricting group is refused.
    const secondAdmin = await openSession(core, 'second-admin-2', 'sign-up');
    await joinWorkspace(core, workspaceId, owner, secondAdmin);
    await issueToken(core, administrator, secondAdmin, { scope: 'server-admin' });
    const secondAdminSignedIn = await openSession(core, 'second-admin-2', 'sign-in');
    await applyPolicy(core, administrator, () => ({
      schemaVersion: 1,
      groups: [{ id: 'no-write-admins', members: [secondAdmin.userId] }],
      statements: [
        {
          id: 'restrict-second-admin',
          kind: 'permission',
          state: 'active',
          effect: 'prohibit',
          author: { kind: 'human', id: administrator.userId },
          authority: { kind: 'human', userId: administrator.userId },
          authoredAt: '2026-12-26T00:00:00.000Z',
          grant: { kind: 'ordinary' },
          lifetime: { anchor: serverAnchor() },
          scope: {
            subjects: [{ kind: 'group', id: 'no-write-admins' }],
            actions: ['workspace.write'],
            resources: [workspaceContainer(workspaceId)],
          },
        },
      ],
    }));
    const selfWidenAttempt = await proposePolicy(core, provider, secondAdminSignedIn, (doc) => ({
      ...doc,
      groups: [{ id: 'no-write-admins', members: [] }],
    })).catch((error: unknown) => error);
    expect(selfWidenAttempt).toBeInstanceOf(Error);

    // 4. Unknown and disabled member User IDs produce a count warning without IDs (Q2), and an active
    // restriction referencing an empty group produces a preview warning without blocking save (Q4).
    ok(
      await core.call('user.disable', { targetUserId: secondAdmin.userId }, administrator.session)
    );
    const unknownA = 'usr_00000000-0000-7000-8000-000000009001';
    const prevAnswer = provider.answer;
    let previewResult: { plan?: { warnings?: { code: string; message: string }[] } } | undefined;
    provider.answer = (request) => {
      const result = lastToolResult(request) as Record<string, unknown> | undefined;
      if (!result)
        return {
          toolCalls: [
            {
              name: 'administration_configuration_read',
              arguments: { targetFamily: 'policy', targetId: 'server' },
            },
          ],
        };
      if (result.candidate) {
        previewResult = result as typeof previewResult;
        return { text: 'Prepared preview.' };
      }
      return {
        toolCalls: [
          {
            name: 'administration_configuration_propose',
            arguments: {
              targetFamily: 'policy',
              targetId: 'server',
              expectedRevision: result.expectedRevision,
              changes: {
                rationale:
                  'Add group with unknown and disabled members plus an active empty-group restriction',
                proposed: {
                  schemaVersion: 1,
                  groups: [
                    { id: 'external', members: [member.userId, secondAdmin.userId, unknownA] },
                    { id: 'empty-contractors', members: [] },
                  ],
                  statements: [
                    {
                      id: 'external-restrict',
                      kind: 'permission',
                      state: 'active',
                      effect: 'prohibit',
                      author: { kind: 'human', id: administrator.userId },
                      authority: { kind: 'human', userId: administrator.userId },
                      authoredAt: '2026-12-26T00:00:00.000Z',
                      grant: { kind: 'ordinary' },
                      lifetime: { anchor: serverAnchor() },
                      scope: {
                        subjects: [{ kind: 'group', id: 'external' }],
                        actions: ['workspace.write'],
                        resources: [workspaceContainer(workspaceId)],
                      },
                    },
                    {
                      id: 'empty-group-restrict',
                      kind: 'permission',
                      state: 'active',
                      effect: 'prohibit',
                      author: { kind: 'human', id: administrator.userId },
                      authority: { kind: 'human', userId: administrator.userId },
                      authoredAt: '2026-12-26T00:00:00.000Z',
                      grant: { kind: 'ordinary' },
                      lifetime: { anchor: serverAnchor() },
                      scope: {
                        subjects: [{ kind: 'group', id: 'empty-contractors' }],
                        actions: ['workspace.write'],
                        resources: [workspaceContainer(workspaceId)],
                      },
                    },
                  ],
                },
              },
            },
          },
        ],
      };
    };
    try {
      ok(
        await core.call(
          'administration.conversation-submit',
          { input: 'Preview group with unknown, disabled, and empty groups.' },
          administrator.session
        )
      );
    } finally {
      provider.answer = prevAnswer;
    }
    expect(previewResult?.plan?.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'policy_group_unknown_members',
          message: expect.stringContaining('2 member IDs'),
        }),
        expect.objectContaining({
          code: 'policy_group_empty',
          message: expect.stringContaining('1 active Policy group has no members'),
        }),
      ])
    );
    const unknownWarning = previewResult!.plan!.warnings!.find(
      (w) => w.code === 'policy_group_unknown_members'
    )!;
    expect(unknownWarning.message).not.toContain(unknownA);
    expect(unknownWarning.message).not.toContain(secondAdmin.userId);
  });

  it('prevents a single-Thread access request from altering existing groups or adding unreferenced groups, while allowing departed members in restrictions (Q1, R1, Q2)', async () => {
    const { workspaceId, owner, member, administrator } = seed.team;
    const dataRoot = await copyRoot(seed.team.dataRoot);
    const core = await startCore({ dataRoot, mode: 'server', identified: true });

    const secondMember = await openSession(core, 'second-member-q1', 'sign-up');
    await joinWorkspace(core, workspaceId, owner, secondMember);
    const departedMember = await openSession(core, 'departed-member-q2', 'sign-up');
    await joinWorkspace(core, workspaceId, owner, departedMember);

    const threadA = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Managed A', visibility: 'workspace' },
        owner.session
      )
    ).id as string;
    const threadB = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Managed B', visibility: 'workspace' },
        owner.session
      )
    ).id as string;
    const desk = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Desk', visibility: 'workspace' },
        owner.session
      )
    ).id as string;

    const wsOwner = { kind: 'workspace' as const, workspaceId };
    const wsAnchorObj = { owner: wsOwner, kind: 'workspace', id: workspaceId };
    const threadTarget = (id: string) => [
      { kind: 'container' as const, container: { owner: wsOwner, kind: 'thread', id } },
    ];
    const baseStmt = {
      author: { kind: 'human' as const, id: owner.userId },
      authority: { kind: 'human' as const, userId: owner.userId },
      authoredAt: '2026-12-26T00:00:00.000Z',
      state: 'active' as const,
      lifetime: { anchor: wsAnchorObj },
    };
    const makeThreadStatements = (threadId: string, groupId: string) => [
      {
        ...baseStmt,
        id: `boundary-${threadId}`,
        kind: 'managed-boundary' as const,
        scope: { subjects: [], actions: [], resources: threadTarget(threadId) },
      },
      {
        ...baseStmt,
        id: `allow-owner-${threadId}`,
        kind: 'permission' as const,
        effect: 'allow' as const,
        grant: { kind: 'ordinary' as const },
        scope: {
          subjects: [{ kind: 'human' as const, id: owner.userId }],
          actions: ['thread.read'],
          resources: threadTarget(threadId),
        },
      },
      {
        ...baseStmt,
        id: `allow-member-${threadId}`,
        kind: 'permission' as const,
        effect: 'allow' as const,
        grant: { kind: 'ordinary' as const },
        scope: {
          subjects: [{ kind: 'human' as const, id: member.userId }],
          actions: ['thread.read'],
          resources: threadTarget(threadId),
        },
      },
      {
        ...baseStmt,
        id: `prohibit-group-${threadId}`,
        kind: 'permission' as const,
        effect: 'prohibit' as const,
        grant: { kind: 'ordinary' as const },
        scope: {
          subjects: [{ kind: 'group' as const, id: groupId }],
          actions: ['thread.read'],
          resources: threadTarget(threadId),
        },
      },
    ];
    const applyThreadChange = async (
      targetThreadId: string,
      replacement: Record<string, unknown>
    ) => {
      const raised = ok(
        await core.call(
          'workspace.resource-access-request',
          {
            workspaceId,
            threadId: desk,
            change: {
              resource: { family: 'thread', id: targetThreadId },
              replacement,
            },
          },
          owner.session
        )
      );
      ok(
        await core.call(
          'approval.respond',
          {
            workspaceId,
            threadId: desk,
            approvalRequestId: raised.id,
            turnId: raised.turnId,
            decision: 'granted',
          },
          owner.session
        )
      );
      ok(
        await core.call(
          'workspace.resource-access-apply',
          {
            workspaceId,
            threadId: desk,
            approvalRequestId: raised.id,
            confirmation: 'APPLY WORKSPACE RESOURCE POLICY',
          },
          owner.session
        )
      );
    };

    // Restrict Thread B and Thread A using one shared group `contractors = [member, secondMember]`.
    const sharedGroup = { id: 'contractors', members: [member.userId, secondMember.userId] };
    await applyThreadChange(threadB, {
      schemaVersion: 1,
      groups: [sharedGroup],
      statements: makeThreadStatements(threadB, 'contractors'),
    });
    await applyThreadChange(threadA, {
      schemaVersion: 1,
      groups: [sharedGroup],
      statements: makeThreadStatements(threadA, 'contractors'),
    });

    // Confirm `member` is prohibited from reading Thread B.
    expect(
      (await core.call('thread.read', { workspaceId, threadId: threadB }, member.session)).status
    ).toBe(404);

    // 1. Thread A request shrinking existing `contractors` by 1 member is refused at request time.
    const shrinkRefused = await core.call(
      'workspace.resource-access-request',
      {
        workspaceId,
        threadId: desk,
        change: {
          resource: { family: 'thread', id: threadA },
          replacement: {
            schemaVersion: 1,
            groups: [{ id: 'contractors', members: [secondMember.userId] }],
            statements: makeThreadStatements(threadA, 'contractors'),
          },
        },
      },
      owner.session
    );
    expect(shrinkRefused.status).toBe(403);
    expect(
      (await core.call('thread.read', { workspaceId, threadId: threadB }, member.session)).status
    ).toBe(404);

    // 2. Boundary-only request for Thread A sending modified unused `contractors: []` is refused.
    const unusedModifyRefused = await core.call(
      'workspace.resource-access-request',
      {
        workspaceId,
        threadId: desk,
        change: {
          resource: { family: 'thread', id: threadA },
          replacement: {
            schemaVersion: 1,
            groups: [{ id: 'contractors', members: [] }],
            statements: [
              {
                ...baseStmt,
                id: `boundary-${threadA}`,
                kind: 'managed-boundary',
                scope: { subjects: [], actions: [], resources: threadTarget(threadA) },
              },
            ],
          },
        },
      },
      owner.session
    );
    expect(unusedModifyRefused.status).toBe(403);
    expect(
      (await core.call('thread.read', { workspaceId, threadId: threadB }, member.session)).status
    ).toBe(404);

    // 3. Request introducing an unreferenced new group is refused (400).
    const unreferencedNewGroup = await core.call(
      'workspace.resource-access-request',
      {
        workspaceId,
        threadId: desk,
        change: {
          resource: { family: 'thread', id: threadA },
          replacement: {
            schemaVersion: 1,
            groups: [{ id: 'rogue-unrelated', members: [member.userId] }],
            statements: [
              {
                ...baseStmt,
                id: `boundary-${threadA}`,
                kind: 'managed-boundary',
                scope: { subjects: [], actions: [], resources: threadTarget(threadA) },
              },
            ],
          },
        },
      },
      owner.session
    );
    expect(unreferencedNewGroup.status).toBe(400);

    // 4. Reordered equal member set `[secondMember, member]` is accepted and preserves existing order.
    await applyThreadChange(threadA, {
      schemaVersion: 1,
      groups: [{ id: 'contractors', members: [secondMember.userId, member.userId] }],
      statements: makeThreadStatements(threadA, 'contractors'),
    });
    const { document: workspaceAfterReorder } = await readWorkspacePolicyHeadForResourceRequest(
      { dataRoot },
      workspaceId
    );
    expect(workspaceAfterReorder.groups).toEqual([sharedGroup]);
    expect(
      (await core.call('thread.read', { workspaceId, threadId: threadB }, member.session)).status
    ).toBe(404);

    // 5. Apply-time check refuses against live Workspace Policy groups if the existing group changed.
    expect(() =>
      validateWorkspaceResourcePolicyGroups(workspaceAfterReorder, {
        schemaVersion: 1,
        groups: [{ id: 'contractors', members: [secondMember.userId] }],
        statements: makeThreadStatements(threadA, 'contractors'),
      })
    ).toThrow(/cannot modify the members of an existing Policy group/);

    // 6. Q2: After `departedMember` is disabled, a Thread `prohibit` restriction referencing a group
    // containing them is ACCEPTED (no refusal), while an `allow` statement for them is refused (403).
    ok(
      await core.call(
        'user.disable',
        { targetUserId: departedMember.userId },
        administrator.session
      )
    );
    await applyThreadChange(threadA, {
      schemaVersion: 1,
      groups: [
        sharedGroup,
        { id: 'former-contractors', members: [departedMember.userId, member.userId] },
      ],
      statements: makeThreadStatements(threadA, 'former-contractors'),
    });

    const allowDepartedRaised = ok(
      await core.call(
        'workspace.resource-access-request',
        {
          workspaceId,
          threadId: desk,
          change: {
            resource: { family: 'thread', id: threadA },
            replacement: {
              schemaVersion: 1,
              statements: [
                {
                  ...baseStmt,
                  id: `boundary-${threadA}`,
                  kind: 'managed-boundary',
                  scope: { subjects: [], actions: [], resources: threadTarget(threadA) },
                },
                {
                  ...baseStmt,
                  id: `allow-departed-${threadA}`,
                  kind: 'permission',
                  effect: 'allow',
                  grant: { kind: 'ordinary' },
                  scope: {
                    subjects: [{ kind: 'human', id: departedMember.userId }],
                    actions: ['thread.read'],
                    resources: threadTarget(threadA),
                  },
                },
              ],
            },
          },
        },
        owner.session
      )
    );
    const allowDepartedDecision = await core.call(
      'approval.respond',
      {
        workspaceId,
        threadId: desk,
        approvalRequestId: allowDepartedRaised.id,
        turnId: allowDepartedRaised.turnId,
        decision: 'granted',
      },
      owner.session
    );
    expect(allowDepartedDecision.status).toBe(403);
  });

  it('refuses a queued Turn at launch when a member-only group edit adds its person before the Host connects, and runs a later Turn after moving them out', async () => {
    seed.needHost();
    const { workspaceId, member, administrator } = seed.team;
    const { core, host } = await openBeforeTheHost(seed);
    let launchedCount = 0;
    host.worker = async (turn) => {
      launchedCount += 1;
      await turn.start();
      accepted(await turn.finish());
    };

    // Start with empty `no-turns` group prohibiting `turn.run`.
    await applyPolicy(core, administrator, () => ({
      schemaVersion: 1,
      groups: [{ id: 'no-turns', members: [] }],
      statements: [
        {
          id: 'group-block-turns',
          kind: 'permission',
          state: 'active',
          effect: 'prohibit',
          author: { kind: 'human', id: administrator.userId },
          authority: { kind: 'human', userId: administrator.userId },
          authoredAt: '2026-12-26T00:00:00.000Z',
          grant: { kind: 'ordinary' },
          lifetime: { anchor: serverAnchor() },
          scope: {
            subjects: [{ kind: 'group', id: 'no-turns' }],
            actions: ['turn.run'],
            resources: [workspaceContainer(workspaceId)],
          },
        },
      ],
    }));

    const threadId = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Queued group check', visibility: 'workspace' },
        member.session
      )
    ).id as string;
    const queuedTurn = ok(
      await core.call(
        'turn.start',
        { workspaceId, threadId, input: 'Wait for host', agentId: WORKER_AGENT },
        member.session
      )
    );
    const queuedTask = { workspaceId, threadId, turnId: queuedTurn.id as string };

    // Member-only edit moves `member` into `no-turns` before the Host connects.
    await applyPolicy(core, administrator, (doc) => ({
      ...doc,
      groups: [{ id: 'no-turns', members: [member.userId] }],
    }));

    await host.connect();
    const failedTurn = await endOfTask(core, host, queuedTask, member);
    expect(failedTurn.status).toBe('failed');
    expect((failedTurn.error as { code?: string })?.code).toBe('workspace_access_denied');
    expect(JSON.stringify(failedTurn.error)).not.toContain('no-turns');
    expect(launchedCount).toBe(0);

    // Move `member` back out with a member-only edit -> next Turn starts and completes.
    await applyPolicy(core, administrator, (doc) => ({
      ...doc,
      groups: [{ id: 'no-turns', members: [] }],
    }));
    const secondTurn = ok(
      await core.call(
        'turn.start',
        { workspaceId, threadId, input: 'Run after leaving group', agentId: WORKER_AGENT },
        member.session
      )
    );
    const secondEnd = await endOfTask(
      core,
      host,
      { workspaceId, threadId, turnId: secondTurn.id as string },
      member
    );
    expect(secondEnd.status).toBe('completed');
    expect(launchedCount).toBe(1);
  });

  it('saves, restarts, and evaluates a Policy document at the exact 4,096 total-memberships limit with bounded main-thread time (QUALITY-LEAD #4)', async () => {
    const { workspaceId, member, administrator } = seed.team;
    const dataRoot = await copyRoot(seed.team.dataRoot);
    // A 4,096-membership document is ~176 KB JSON; administration_configuration_propose echoes
    // `preview.{changes.proposed,after}` in the tool reply (~580 KB total on turn 3, ~206k est. tokens),
    // which fits a 400k-context model cleanly (200k models hit internal_agent_context_exceeded — noted as W-4 finding).
    const core = await startCore({ dataRoot, mode: 'server', identified: true });
    const providerKey = {
      scopeKind: 'server' as const,
      ownerId: 'server',
      kind: 'provider',
      instanceId: 'provider_stand_in',
    };
    const currentProvider = await readStandingConfig(core, administrator.session, providerKey);
    await applyStandingConfig(
      core,
      administrator.session,
      providerKey,
      {
        ...currentProvider.document,
        modelMetadata: {
          ...currentProvider.document.modelMetadata,
          'stand-in-model': {
            ...currentProvider.document.modelMetadata?.['stand-in-model'],
            limit: {
              ...currentProvider.document.modelMetadata?.['stand-in-model']?.limit,
              context: 400_000,
            },
          },
        },
      },
      currentProvider,
      'Raise stand-in model context limit to 400k for 4,096-membership Policy document test.'
    );

    const fakeUser = (index: number) =>
      `usr_00000000-0000-7000-8000-${index.toString(16).padStart(12, '0')}`;
    // The limits that an administrator can use in full.
    expect([POLICY_GROUP_MAX_MEMBERS, POLICY_DOCUMENT_MAX_GROUP_MEMBERSHIPS]).toEqual([1024, 4096]);
    // 4 groups x 1,024 members = 4,096 memberships, placing `member` at the very end (index 4095).
    const groups = Array.from({ length: 4 }, (_, groupIdx) => ({
      id: `bulk-group-${groupIdx}`,
      members: Array.from({ length: POLICY_GROUP_MAX_MEMBERS }, (_, memberIdx) => {
        const flat = groupIdx * POLICY_GROUP_MAX_MEMBERS + memberIdx;
        return flat === POLICY_DOCUMENT_MAX_GROUP_MEMBERSHIPS - 1
          ? member.userId
          : fakeUser(flat + 1);
      }),
    }));
    const fullDoc: PolicyDocumentV1 = {
      schemaVersion: 1,
      groups,
      statements: [
        {
          id: 'bulk-group-prohibit',
          kind: 'permission',
          state: 'active',
          effect: 'prohibit',
          author: { kind: 'human', id: administrator.userId },
          authority: { kind: 'human', userId: administrator.userId },
          authoredAt: '2026-12-26T00:00:00.000Z',
          grant: { kind: 'ordinary' },
          lifetime: { anchor: serverAnchor() },
          scope: {
            subjects: groups.map((group) => ({ kind: 'group' as const, id: group.id })),
            actions: ['workspace.write'],
            resources: [workspaceContainer(workspaceId)],
          },
        },
      ],
    };

    // Save through full native propose + apply.
    const saveStart = performance.now();
    await applyPolicy(core, administrator, () => fullDoc as unknown as Record<string, unknown>);
    const saveMs = performance.now() - saveStart;

    // Restart Core and verify the 4,096th member is enforced.
    const restartStart = performance.now();
    await core.stop();
    const restarted = await startCore({ dataRoot, mode: 'server', identified: true });
    const restartMs = performance.now() - restartStart;

    const decisionHttpStart = performance.now();
    const refused = await restarted.call(
      'thread.create',
      { workspaceId, name: 'Blocked at 4096 limit', visibility: 'workspace' },
      member.session
    );
    const decisionHttpMs = performance.now() - decisionHttpStart;
    expect(refused.status).toBe(403);

    // Measure pure main-thread evaluatePolicyKernel time at 4,096 memberships on the frozen validated
    // document (as Core holds in RuntimeConfigSnapshot) across 20 warm runs.
    const frozenFullDoc = validatePolicyDocument(fullDoc);
    const nowMs = Date.now();
    const samples: number[] = [];
    for (let i = 0; i < 20; i += 1) {
      const t0 = performance.now();
      const decision = evaluatePolicyKernel({
        facts: {
          userId: member.userId,
          activeUser: true,
          administrator: false,
          credential: { kind: 'session', current: true, workspaceBound: true, readOnly: false },
        },
        target: { kind: 'workspace', workspaceId, active: true, membership: 'member' },
        operation: 'workspace.write',
        mutating: true,
        serverPolicy: { document: frozenFullDoc, now: nowMs },
      });
      samples.push(performance.now() - t0);
      expect(decision.effect).toBe('deny');
    }
    samples.sort((a, b) => a - b);
    const medianKernelMs = samples[Math.floor(samples.length / 2)]!;
    const maxKernelMs = samples.at(-1)!;
    console.info(
      `POLICY_GROUPS_4096_BENCHMARK: save=${saveMs.toFixed(1)}ms restart=${restartMs.toFixed(1)}ms httpDecision=${decisionHttpMs.toFixed(1)}ms kernelMedian=${medianKernelMs.toFixed(3)}ms kernelMax=${maxKernelMs.toFixed(3)}ms`
    );
    expect(medianKernelMs).toBeLessThan(50);
  });
});
