// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  recordConfigApplyStartOffMain,
  recordPermissionDecisionOffMain,
} from '../policy/policy-storage.js';
import { shutdownCoreStorageClient } from '../storage/core-write-entry.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import {
  type Core,
  copyRoot,
  disposeCores,
  ok,
  type Person,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  lastToolResult,
  type ModelProvider,
  proposeConversationDefaults,
  startModelProvider,
  useModelProvider,
} from '../test-support/model-provider-stub.js';

let team: Awaited<ReturnType<typeof seedTeam>>;
let provider: ModelProvider;
let core: Core;

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider();
  await useModelProvider(team.dataRoot, provider);
  core = await startCore({ dataRoot: await copyRoot(team.dataRoot), mode: 'server' });
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

async function proposeProviderRename(
  targetCore: Core,
  targetProvider: ModelProvider,
  administrator: Person,
  displayName: string
): Promise<Readonly<Record<string, unknown>>> {
  const before = targetProvider.answer;
  // biome-ignore lint/suspicious/noExplicitAny: The candidate is passed back unread.
  let proposal: any;
  targetProvider.answer = (request) => {
    // biome-ignore lint/suspicious/noExplicitAny: Tool replies follow the administration schema.
    const result = lastToolResult(request) as any;
    if (!result) {
      return {
        toolCalls: [
          {
            name: 'administration_configuration_read',
            arguments: { targetFamily: 'provider', targetId: 'provider_stand_in' },
          },
        ],
      };
    }
    if (result.candidate) {
      proposal = result;
      return { text: 'The provider candidate is ready for review.' };
    }
    return {
      toolCalls: [
        {
          name: 'administration_configuration_propose',
          arguments: {
            targetFamily: 'provider',
            targetId: 'provider_stand_in',
            expectedRevision: result.expectedRevision,
            changes: { displayName },
          },
        },
      ],
    };
  };
  try {
    ok(
      await targetCore.call(
        'administration.conversation-submit',
        { input: `Rename stand-in provider to ${displayName}.` },
        administrator.session
      )
    );
  } finally {
    targetProvider.answer = before;
  }
  if (!proposal) throw new Error('The administration conversation prepared no provider candidate.');
  return {
    candidate: proposal.candidate,
    confirmation: proposal.confirmation,
  };
}

describe('Configuration apply, runtime administration, and Policy worker-side paging (A-PRT-102, A-PRT-105)', () => {
  it('applies confirmed policy and provider candidates once, replays identically, refuses conflicting requestId reuse, and refuses non-administrators', async () => {
    const proposal = await proposeConversationDefaults(core, provider, team.administrator);

    const denied = await core.call(
      'administration.configuration-apply',
      proposal,
      team.owner.session,
      randomUUID()
    );
    expect(denied.status, denied.raw).toBe(403);
    expect(denied.body.code).toBe('deployment_admin_required');

    const requestId = randomUUID();
    const applied = ok(
      await core.call(
        'administration.configuration-apply',
        proposal,
        team.administrator.session,
        requestId
      )
    );
    expect(applied).toMatchObject({
      candidate: proposal.candidate,
      persisted: true,
      revision: expect.any(String),
      reload: 'applied',
      restartRequired: false,
    });

    const replayed = ok(
      await core.call(
        'administration.configuration-apply',
        proposal,
        team.administrator.session,
        requestId
      )
    );
    expect(replayed).toEqual(applied);

    const providerProposal = await proposeProviderRename(
      core,
      provider,
      team.administrator,
      'Stand-in model provider v2'
    );
    const conflict = await core.call(
      'administration.configuration-apply',
      providerProposal,
      team.administrator.session,
      requestId
    );
    expect(conflict.status, conflict.raw).toBe(409);
    expect(conflict.body.code).toBe('idempotency_key_conflict');

    const providerApplied = ok(
      await core.call(
        'administration.configuration-apply',
        providerProposal,
        team.administrator.session,
        randomUUID()
      )
    );
    expect(providerApplied).toMatchObject({
      candidate: providerProposal.candidate,
      persisted: true,
      revision: expect.any(String),
      reload: 'applied',
    });
  });

  it('refuses recovery_required when a prior apply start fence exists without a completed receipt', async () => {
    const isolatedRoot = await copyRoot(team.dataRoot);
    const isolatedCore = await startCore({ dataRoot: isolatedRoot, mode: 'server' });
    const proposal = await proposeConversationDefaults(isolatedCore, provider, team.administrator);
    provider.answer = () => ({ text: 'Home located.' });
    const located = ok(
      await isolatedCore.call(
        'administration.conversation-submit',
        { input: 'Locate home.' },
        team.administrator.session
      )
    );
    const personalWorkspaceId = located.originatingWorkspaceId as string;
    await isolatedCore.stop();

    const interruptedRequestId = randomUUID();
    await recordConfigApplyStartOffMain(isolatedRoot, {
      caller: {
        kind: 'user',
        userId: team.administrator.userId,
        isDeploymentAdministrator: true,
      },
      sender: { actor: { kind: 'user', id: team.administrator.userId } },
      requestId: interruptedRequestId,
      scope: { actorId: team.administrator.userId, workspaceId: personalWorkspaceId },
      semanticInput: { request: { ...proposal, requestId: interruptedRequestId } },
      resource: 'policy:server',
      summary: 'Interrupted apply start fence.',
    });
    await shutdownCoreStorageClient(isolatedRoot);

    const restarted = await startCore({ dataRoot: isolatedRoot, mode: 'server' });
    const refused = await restarted.call(
      'administration.configuration-apply',
      proposal,
      team.administrator.session,
      interruptedRequestId
    );
    expect(refused.status, refused.raw).toBe(409);
    expect(refused.body.code).toBe('recovery_required');
    await restarted.stop();
  });

  it('serves runtime.* administration to deployment administrators, guards workspace.policy edits, and refuses unavailable native environment reads', async () => {
    const deniedList = await core.call('runtime.file-list', {}, team.owner.session);
    expect(deniedList.status, deniedList.raw).toBe(403);
    expect(deniedList.body.code).toBe('deployment_admin_required');

    const deniedReload = await core.call(
      'runtime.reload',
      { dryRun: true, mode: 'safe' },
      team.owner.session
    );
    expect(deniedReload.status, deniedReload.raw).toBe(403);
    expect(deniedReload.body.code).toBe('deployment_admin_required');

    const listed = ok(await core.call('runtime.file-list', {}, team.administrator.session));
    expect(listed.files.some((file: { id: string }) => file.id === 'server.jsonc')).toBe(true);

    const readServer = ok(
      await core.call('runtime.file-read', { id: 'server.jsonc' }, team.administrator.session)
    );
    expect(readServer.file.id).toBe('server.jsonc');

    const schemas = ok(await core.call('runtime.schemas', {}, team.administrator.session));
    expect(Array.isArray(schemas.schemas)).toBe(true);

    const validated = ok(
      await core.call('runtime.validate', { files: [] }, team.administrator.session)
    );
    expect(validated.valid).toBe(true);

    const reloaded = ok(
      await core.call('runtime.reload', { dryRun: true, mode: 'safe' }, team.administrator.session)
    );
    expect(reloaded.status).toBe('dry-run');

    const workspaceFile = listed.files.find(
      (file: { id: string; kind: string }) => file.kind === 'workspace'
    ) as { id: string; exists: boolean; revision: string | null } | undefined;
    expect(workspaceFile).toBeDefined();
    const policyPayload = JSON.stringify({
      schemaVersion: 1,
      workspace: {
        policy: {
          mediation: {
            schemaVersion: 1,
            statements: [],
          },
        },
      },
    });
    const policyEdit = workspaceFile!.exists
      ? await core.call(
          'runtime.file-update',
          {
            id: workspaceFile!.id,
            kind: 'workspace',
            expectedRevision: workspaceFile!.revision,
            content: policyPayload,
          },
          team.administrator.session
        )
      : await core.call(
          'runtime.file-create',
          {
            id: workspaceFile!.id,
            kind: 'workspace',
            content: policyPayload,
          },
          team.administrator.session
        );
    expect(policyEdit.status, policyEdit.raw).toBe(409);
    expect(policyEdit.body.code).toBe('resource_policy_confirmation_required');

    const unavailableNative = await core.call(
      'runtime.agent-environment-read',
      { fileId: 'agents/default.agent.jsonc' },
      team.administrator.session
    );
    expect(unavailableNative.status, unavailableNative.raw).toBe(503);
    expect(unavailableNative.body.code).toBe('runtime_unavailable');
  });

  it('pages permission.server-list and permission.workspace-list in the storage worker and omits hidden private Threads', async () => {
    const deniedServer = await core.call('permission.server-list', {}, team.owner.session);
    expect(deniedServer.status, deniedServer.raw).toBe(403);

    const serverIds: string[] = [];
    let serverCursor: string | null | undefined;
    for (let pages = 0; pages < 20; pages += 1) {
      const page = ok(
        await core.call(
          'permission.server-list',
          { limit: 1, ...(serverCursor ? { cursor: serverCursor } : {}) },
          team.administrator.session
        )
      );
      expect(page.permissionDecisions.length).toBeLessThanOrEqual(1);
      for (const decision of page.permissionDecisions) {
        serverIds.push(decision.decisionId);
      }
      serverCursor = page.nextCursor;
      if (!serverCursor) break;
    }
    expect(serverIds.length).toBeGreaterThanOrEqual(2);
    expect(new Set(serverIds).size).toBe(serverIds.length);
    expect(serverCursor).toBeNull();

    const badServerCursor = await core.call(
      'permission.server-list',
      { cursor: 'not-a-valid-cursor' },
      team.administrator.session
    );
    expect(badServerCursor.status, badServerCursor.raw).toBe(400);

    const isolatedRoot = await copyRoot(team.dataRoot);
    const setupCore = await startCore({ dataRoot: isolatedRoot, mode: 'server' });
    const privateThread = ok(
      await setupCore.call(
        'thread.create',
        { workspaceId: team.workspaceId, name: 'Private Thread', visibility: 'private' },
        team.owner.session
      )
    );
    const sharedThread = ok(
      await setupCore.call(
        'thread.create',
        { workspaceId: team.workspaceId, name: 'Shared Thread', visibility: 'workspace' },
        team.owner.session
      )
    );
    const otherWorkspaceId = ok(
      await setupCore.call('workspace.create', { name: 'Second Workspace' }, team.owner.session)
    ).id as string;
    await setupCore.stop();

    const target = await workspaceTarget(isolatedRoot, team.workspaceId);
    const d1 = allocateEntityId('pd');
    const d2 = allocateEntityId('pd');
    const d3 = allocateEntityId('pd');
    const baseDecision = {
      policyEngineVersion: 'policy-kernel:v1',
      policySnapshotId: 'snap_test',
      subjectSummary: { kind: 'user', id: team.owner.userId },
      action: 'workspace.read',
      resourceSummary: { kind: 'workspace', id: team.workspaceId },
      result: 'allow' as const,
      reasonCode: 'allowed',
      enforcementPoint: 'workspace.read@decide',
    };
    await recordPermissionDecisionOffMain(isolatedRoot, target, {
      ownerScope: 'workspace',
      workspaceId: team.workspaceId,
      decision: {
        ...baseDecision,
        decisionId: d1,
        contextSummary: { label: 'workspace-level' },
        now: '2026-12-22T10:00:00.000Z',
      },
    });
    await recordPermissionDecisionOffMain(isolatedRoot, target, {
      ownerScope: 'workspace',
      workspaceId: team.workspaceId,
      decision: {
        ...baseDecision,
        decisionId: d2,
        contextSummary: { threadId: privateThread.id, label: 'private-thread' },
        now: '2026-12-22T10:01:00.000Z',
      },
    });
    await recordPermissionDecisionOffMain(isolatedRoot, target, {
      ownerScope: 'workspace',
      workspaceId: team.workspaceId,
      decision: {
        ...baseDecision,
        decisionId: d3,
        contextSummary: { threadId: sharedThread.id, label: 'shared-thread' },
        now: '2026-12-22T10:02:00.000Z',
      },
    });
    await shutdownCoreStorageClient(isolatedRoot);

    const readCore = await startCore({ dataRoot: isolatedRoot, mode: 'server' });

    const ownerSeen: string[] = [];
    let ownerCursor: string | null | undefined;
    let firstOwnerCursor: string | null = null;
    for (let pages = 0; pages < 10; pages += 1) {
      const page = ok(
        await readCore.call(
          'permission.workspace-list',
          {
            workspaceId: team.workspaceId,
            limit: 1,
            ...(ownerCursor ? { cursor: ownerCursor } : {}),
          },
          team.owner.session
        )
      );
      if (pages === 0) firstOwnerCursor = page.nextCursor;
      for (const decision of page.permissionDecisions) {
        ownerSeen.push(decision.decisionId);
      }
      ownerCursor = page.nextCursor;
      if (!ownerCursor) break;
    }
    expect(ownerSeen).toEqual([d3, d2, d1]);
    expect(ownerCursor).toBeNull();
    expect(firstOwnerCursor).toEqual(expect.any(String));

    const memberSeen: string[] = [];
    let memberCursor: string | null | undefined;
    let memberPages = 0;
    for (let pages = 0; pages < 10; pages += 1) {
      const page = ok(
        await readCore.call(
          'permission.workspace-list',
          {
            workspaceId: team.workspaceId,
            limit: 1,
            ...(memberCursor ? { cursor: memberCursor } : {}),
          },
          team.member.session
        )
      );
      memberPages += 1;
      for (const decision of page.permissionDecisions) {
        memberSeen.push(decision.decisionId);
      }
      memberCursor = page.nextCursor;
      if (!memberCursor) break;
    }
    expect(memberSeen).toEqual([d3, d1]);
    expect(memberPages).toBe(2);
    expect(memberCursor).toBeNull();

    const crossWorkspaceCursor = await readCore.call(
      'permission.workspace-list',
      { workspaceId: otherWorkspaceId, cursor: firstOwnerCursor! },
      team.owner.session
    );
    expect(crossWorkspaceCursor.status, crossWorkspaceCursor.raw).toBe(400);

    await readCore.stop();
  });
});
