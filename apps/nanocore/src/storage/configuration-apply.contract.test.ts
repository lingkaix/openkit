// openkit-test-platform: posix
import { createHash, randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { workspaceHistory } from '../history/work-history.js';
import { createTurn, endTurn } from '../history/work-history-writes.js';
import { outputArtifact } from '../history/workspace-artifacts.js';
import {
  recordConfigApplyStartOffMain,
  recordPermissionDecisionOffMain,
} from '../policy/permission-decisions.js';
import {
  applyStandingConfig,
  type Core,
  copyRoot,
  disposeCores,
  ok,
  openSession,
  type Person,
  readStandingConfig,
  runRestoreCommand,
  SERVER_RUNTIME_KEY,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  configureModelProvider,
  lastToolResult,
  type ModelProvider,
  proposeConversationDefaults,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import { shutdownCoreStorageClient } from './core-write-entry.js';
import { CORE_CALLER } from './storage-caller.js';
import { coreTarget, workspaceTarget } from './workspace-target.js';

type ServerPermissionDecision = {
  readonly decisionId: string;
  readonly action: string;
  readonly result: string;
  readonly enforcementPoint: string;
  readonly contextSummary?: {
    readonly operation?: string;
    readonly requestId?: string;
  };
};

type ServerAuditEvent = {
  readonly id: string;
  readonly action: string;
  readonly outcome: string;
  readonly summary?: string;
  readonly requestId?: string | null;
};

function isConfigApplyAllowDecision(
  decision: ServerPermissionDecision,
  requestId?: string
): boolean {
  return (
    decision.action === 'api.call' &&
    decision.enforcementPoint === 'config.apply@decide' &&
    decision.result === 'allow' &&
    decision.contextSummary?.operation === 'config.apply' &&
    (requestId === undefined
      ? typeof decision.contextSummary?.requestId === 'string' &&
        decision.contextSummary.requestId.length > 0
      : decision.contextSummary?.requestId === requestId)
  );
}

let team: Awaited<ReturnType<typeof seedTeam>>;
let provider: ModelProvider;
let core: Core;

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider();
  const setup = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  await configureModelProvider(setup, team.administrator.session, provider);
  await setup.stop();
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
            ...(result.readSet !== undefined ? { readSet: result.readSet } : {}),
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

async function proposeGatewayModelRename(
  targetCore: Core,
  targetProvider: ModelProvider,
  administrator: Person,
  displayName: string
): Promise<{
  readonly candidate: {
    readonly artifactId: string;
    readonly artifactVersion: number;
    readonly contentDigest: string;
  };
  readonly confirmation: Readonly<Record<string, unknown>>;
  readonly workspaceId: string;
  readonly turnId: string;
}> {
  const before = targetProvider.answer;
  // biome-ignore lint/suspicious/noExplicitAny: Tool replies follow the administration schema.
  let proposal: any;
  targetProvider.answer = (request) => {
    // biome-ignore lint/suspicious/noExplicitAny: Tool replies follow the administration schema.
    const result = lastToolResult(request) as any;
    if (!result) {
      return {
        toolCalls: [
          {
            name: 'administration_configuration_read',
            arguments: { targetFamily: 'gateway', targetId: 'gateway' },
          },
        ],
      };
    }
    if (result.candidate) {
      proposal = result;
      return { text: 'The gateway candidate is ready for review.' };
    }
    const logicalModels = (result.configuration?.logicalModels ?? []) as Array<
      Record<string, unknown>
    >;
    const updatedModels = logicalModels.map((model, index) =>
      index === 0 ? { ...model, displayName } : model
    );
    return {
      toolCalls: [
        {
          name: 'administration_configuration_propose',
          arguments: {
            targetFamily: 'gateway',
            targetId: 'gateway',
            expectedRevision: result.expectedRevision,
            ...(result.readSet !== undefined ? { readSet: result.readSet } : {}),
            changes: { logicalModels: updatedModels },
          },
        },
      ],
    };
  };
  try {
    const submitted = ok(
      await targetCore.call(
        'administration.conversation-submit',
        { input: `Rename first gateway logical model to ${displayName}.` },
        administrator.session
      )
    );
    if (!proposal) {
      throw new Error('The administration conversation prepared no gateway candidate.');
    }
    return {
      candidate: proposal.candidate,
      confirmation: proposal.confirmation,
      workspaceId: submitted.originatingWorkspaceId as string,
      turnId: submitted.turn.id as string,
    };
  } finally {
    targetProvider.answer = before;
  }
}

async function locateAdminPersonalWorkspace(
  targetCore: Core,
  targetProvider: ModelProvider,
  administrator: Person
): Promise<string> {
  const before = targetProvider.answer;
  targetProvider.answer = () => ({ text: 'Home located.' });
  try {
    const located = ok(
      await targetCore.call(
        'administration.conversation-submit',
        { input: 'Locate home.' },
        administrator.session
      )
    );
    return located.originatingWorkspaceId as string;
  } finally {
    targetProvider.answer = before;
  }
}

async function importPublicArtifact(
  targetCore: Core,
  workspaceId: string,
  caller: Person,
  requestId: string,
  title: string,
  content: string
) {
  const bytes = Buffer.from(content, 'utf8');
  const contentDigest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  const query = new URLSearchParams({
    workspaceId,
    title,
    mediaType: 'text/plain',
    byteLength: String(bytes.byteLength),
    contentDigest,
  });
  return await targetCore.request(
    `/api/app/operations/artifact.import?${query.toString()}`,
    {
      headers: {
        'content-type': 'application/octet-stream',
        'x-openkit-request-id': requestId,
      },
      body: bytes,
    },
    caller.session
  );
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

    const providerRequestId = randomUUID();
    const providerApplied = ok(
      await core.call(
        'administration.configuration-apply',
        providerProposal,
        team.administrator.session,
        providerRequestId
      )
    );
    expect(providerApplied).toMatchObject({
      candidate: providerProposal.candidate,
      persisted: true,
      revision: expect.any(String),
      reload: 'applied',
    });
    const providerReplayed = ok(
      await core.call(
        'administration.configuration-apply',
        providerProposal,
        team.administrator.session,
        providerRequestId
      )
    );
    expect(providerReplayed).toEqual(providerApplied);
  });

  it('replays a completed application after ordinary 7-day receipt expiry, refuses changed candidates with idempotency_key_conflict, and requires finish Audit even on live receipts (A-PRT-103, A-PRT-105, A-PRT-106)', async () => {
    const isolatedRoot = await copyRoot(team.dataRoot);
    const firstCore = await startCore({ dataRoot: isolatedRoot, mode: 'server' });
    const policyProposal = await proposeConversationDefaults(
      firstCore,
      provider,
      team.administrator
    );
    const requestId = randomUUID();
    const applied = ok(
      await firstCore.call(
        'administration.configuration-apply',
        policyProposal,
        team.administrator.session,
        requestId
      )
    );
    const providerProposal = await proposeProviderRename(
      firstCore,
      provider,
      team.administrator,
      'Stand-in after expiry'
    );
    await firstCore.stop();

    // Age only the matching Core receipt to a 7-day window ending 2020-01-01, keeping Audits and outcome intact.
    const coreDbPath = coreTarget(isolatedRoot).dbPath;
    {
      const db = new Database(coreDbPath, { fileMustExist: true });
      try {
        const updated = db
          .prepare(
            `UPDATE idempotency_requests
             SET created_at = '2019-12-25T00:00:00.000Z',
                 expires_at = '2020-01-01T00:00:00.000Z'
             WHERE command_name = 'config-revision.policy.server.publish' AND request_id = ?`
          )
          .run(requestId);
        expect(updated.changes).toBe(1);
        db.pragma('wal_checkpoint(TRUNCATE)');
      } finally {
        db.close();
      }
    }

    const restarted = await startCore({ dataRoot: isolatedRoot, mode: 'server' });
    const replayed = ok(
      await restarted.call(
        'administration.configuration-apply',
        policyProposal,
        team.administrator.session,
        requestId
      )
    );
    expect(replayed).toEqual(applied);

    const conflict = await restarted.call(
      'administration.configuration-apply',
      providerProposal,
      team.administrator.session,
      requestId
    );
    expect(conflict.status, conflict.raw).toBe(409);
    expect(conflict.body.code).toBe('idempotency_key_conflict');

    // A live receipt whose finish Audit is missing must fail closed with recovery_required.
    const liveRequestId = randomUUID();
    ok(
      await restarted.call(
        'administration.configuration-apply',
        providerProposal,
        team.administrator.session,
        liveRequestId
      )
    );
    await restarted.stop();
    {
      const db = new Database(coreDbPath, { fileMustExist: true });
      try {
        const deleted = db
          .prepare(
            `DELETE FROM audit_events
             WHERE request_id = ? AND action IN ('policy.write', 'administration.configuration.apply')`
          )
          .run(liveRequestId);
        expect(deleted.changes).toBe(1);
        db.pragma('wal_checkpoint(TRUNCATE)');
      } finally {
        db.close();
      }
    }

    const verifiedLive = await startCore({ dataRoot: isolatedRoot, mode: 'server' });
    const missingProof = await verifiedLive.call(
      'administration.configuration-apply',
      providerProposal,
      team.administrator.session,
      liveRequestId
    );
    expect(missingProof.status, missingProof.raw).toBe(409);
    expect(missingProof.body.code).toBe('recovery_required');
    await verifiedLive.stop();
  });

  it('keeps configuration-apply outcome identity disjoint from public artifact.import on the personal Workspace in both orders (A-PRT-102, A-PRT-104)', async () => {
    const isolatedRoot = await copyRoot(team.dataRoot);
    const isolatedCore = await startCore({ dataRoot: isolatedRoot, mode: 'server' });
    const personalWorkspaceId = await locateAdminPersonalWorkspace(
      isolatedCore,
      provider,
      team.administrator
    );

    // Order 1: public artifact.import with R1 first, then administration.configuration-apply with R1.
    const requestId1 = randomUUID();
    const importFirst = ok(
      await importPublicArtifact(
        isolatedCore,
        personalWorkspaceId,
        team.administrator,
        requestId1,
        'Admin note before apply',
        'Public import bytes before configuration apply.'
      )
    );
    const policyProposal = await proposeConversationDefaults(
      isolatedCore,
      provider,
      team.administrator
    );
    const applySecond = ok(
      await isolatedCore.call(
        'administration.configuration-apply',
        policyProposal,
        team.administrator.session,
        requestId1
      )
    );
    expect(applySecond.persisted).toBe(true);
    expect(
      ok(
        await isolatedCore.call(
          'administration.configuration-apply',
          policyProposal,
          team.administrator.session,
          requestId1
        )
      )
    ).toEqual(applySecond);
    expect(
      ok(
        await importPublicArtifact(
          isolatedCore,
          personalWorkspaceId,
          team.administrator,
          requestId1,
          'Admin note before apply',
          'Public import bytes before configuration apply.'
        )
      )
    ).toEqual(importFirst);

    // Order 1b: public artifact.import with R1b first, then provider administration.configuration-apply (keepConfigurationOutcome path) with R1b.
    const requestId1b = randomUUID();
    const importBeforeProvider = ok(
      await importPublicArtifact(
        isolatedCore,
        personalWorkspaceId,
        team.administrator,
        requestId1b,
        'Admin note before provider apply',
        'Public import bytes before provider configuration apply.'
      )
    );
    const providerBeforeOrder2 = await proposeProviderRename(
      isolatedCore,
      provider,
      team.administrator,
      'Stand-in order one provider'
    );
    const applyProviderSecond = ok(
      await isolatedCore.call(
        'administration.configuration-apply',
        providerBeforeOrder2,
        team.administrator.session,
        requestId1b
      )
    );
    expect(applyProviderSecond.persisted).toBe(true);
    expect(
      ok(
        await isolatedCore.call(
          'administration.configuration-apply',
          providerBeforeOrder2,
          team.administrator.session,
          requestId1b
        )
      )
    ).toEqual(applyProviderSecond);
    expect(
      ok(
        await importPublicArtifact(
          isolatedCore,
          personalWorkspaceId,
          team.administrator,
          requestId1b,
          'Admin note before provider apply',
          'Public import bytes before provider configuration apply.'
        )
      )
    ).toEqual(importBeforeProvider);

    // Order 2: administration.configuration-apply with R2 first, then public artifact.import with R2.
    const requestId2 = randomUUID();
    const providerProposal = await proposeProviderRename(
      isolatedCore,
      provider,
      team.administrator,
      'Stand-in order two'
    );
    const applyFirst = ok(
      await isolatedCore.call(
        'administration.configuration-apply',
        providerProposal,
        team.administrator.session,
        requestId2
      )
    );
    expect(applyFirst.persisted).toBe(true);
    const importSecond = ok(
      await importPublicArtifact(
        isolatedCore,
        personalWorkspaceId,
        team.administrator,
        requestId2,
        'Admin note after apply',
        'Public import bytes after configuration apply.'
      )
    );
    expect(importSecond.artifactId).not.toBe(importFirst.artifactId);
    expect(
      ok(
        await isolatedCore.call(
          'administration.configuration-apply',
          providerProposal,
          team.administrator.session,
          requestId2
        )
      )
    ).toEqual(applyFirst);

    await isolatedCore.stop();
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

  it('refuses a Provider candidate reviewed before a whole-deployment restore and a revision-only candidate while keeping old evidence inspectable, then succeeds on fresh approval and replays identically', async () => {
    const providerKey = {
      scopeKind: 'server' as const,
      ownerId: 'server',
      kind: 'provider' as const,
      instanceId: 'provider_stand_in',
    };
    const sourceRoot = await copyRoot(team.dataRoot);
    const g1Core = await startCore({ dataRoot: sourceRoot, mode: 'server' });
    let proposalG1: {
      readonly candidate: {
        readonly artifactId: string;
        readonly artifactVersion: number;
        readonly contentDigest: string;
      };
      readonly confirmation: Readonly<Record<string, unknown>>;
    };
    let backupId: string;
    let adminWorkspaceId: string;
    let candidateBodyG1: Record<string, unknown>;
    let candidateOriginThreadId: string;
    try {
      adminWorkspaceId = await locateAdminPersonalWorkspace(g1Core, provider, team.administrator);
      proposalG1 = (await proposeProviderRename(
        g1Core,
        provider,
        team.administrator,
        'Stand-in across restore'
      )) as typeof proposalG1;
      const storedArtifact = ok(
        await g1Core.call(
          'artifact.read',
          { workspaceId: adminWorkspaceId, artifactId: proposalG1.candidate.artifactId },
          team.administrator.session
        )
      );
      candidateOriginThreadId = storedArtifact.origin.threadId as string;
      candidateBodyG1 = JSON.parse(storedArtifact.content.body as string) as Record<
        string,
        unknown
      >;
      expect(candidateBodyG1.readSet).toMatchObject({
        expectedRevision: candidateBodyG1.expectedRevision,
        targetGeneration: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
        dependencies: expect.any(Array),
      });
      backupId = ok(await g1Core.call('backup.create', {}, team.administrator.session)).backupId;
    } finally {
      await g1Core.stop();
    }

    const backupCopy = await copyRoot(join(`${sourceRoot}.backups`, backupId));
    const restoredRoot = join(dirname(backupCopy), 'restored');
    const restoreResult = await runRestoreCommand(
      '--backup-root',
      backupCopy,
      '--data-root',
      restoredRoot,
      '--replaces',
      sourceRoot
    );
    expect(restoreResult.code, restoreResult.output).toBe(0);

    // Store a genuine prior revision-only candidate artifact (same body without readSet) via a real Turn in the admin Thread while stopped.
    const { readSet: _strippedReadSet, ...revisionOnlyBody } = candidateBodyG1;
    const adminHistory = workspaceHistory(restoredRoot, adminWorkspaceId, CORE_CALLER);
    const legacyTurnId = allocateEntityId('tu');
    const legacyNow = new Date().toISOString();
    await createTurn(adminHistory, {
      turn: {
        id: legacyTurnId,
        owner: { kind: 'workspace', workspaceId: adminWorkspaceId },
        threadId: candidateOriginThreadId,
        triggerActor: { kind: 'user', id: team.administrator.userId },
        agentId: 'administration',
        error: null,
        configVersion: null,
        startedAt: legacyNow,
        completedAt: null,
        durationMs: null,
      },
      preview: 'Historical revision-only candidate',
      start: true,
      captureCoverage: { scope: 'server', value: 'on' },
    });
    const legacyArtifact = await outputArtifact(adminHistory, {
      turnId: legacyTurnId,
      requestId: randomUUID(),
      artifactId: allocateEntityId('ar'),
      kind: 'report',
      title: 'Configuration candidate and outcome',
      content: { format: 'json', body: JSON.stringify(revisionOnlyBody) },
    });
    await endTurn(adminHistory, legacyTurnId, {
      outcome: 'completed',
      completedAt: legacyNow,
      error: null,
      requestId: randomUUID(),
    });
    await shutdownCoreStorageClient(restoredRoot);

    const g2Core = await startCore({ dataRoot: restoredRoot, mode: 'server' });
    try {
      const g2Admin = await openSession(g2Core, 'administrator');
      const headG2 = await readStandingConfig(g2Core, g2Admin.session, providerKey);
      expect(headG2.currentRevisionId).toBe(candidateBodyG1.expectedRevision);
      expect(headG2.targetGeneration).not.toBe(
        (candidateBodyG1.readSet as { targetGeneration?: string }).targetGeneration
      );

      const auditsBefore = ok(
        await g2Core.call('audit.server-list', { limit: 100 }, g2Admin.session)
      ).auditEvents as ServerAuditEvent[];
      const decisionsBefore = ok(
        await g2Core.call('permission.server-list', { limit: 100 }, g2Admin.session)
      ).permissionDecisions as ServerPermissionDecision[];
      const seenAuditIds = new Set(auditsBefore.map((event) => event.id));
      const seenDecisionIds = new Set(decisionsBefore.map((decision) => decision.decisionId));

      // 1. Stale generation (G1 -> G2) with unchanged Provider revision must be refused and record linked start and failure Audits.
      const staleApplyReqId = randomUUID();
      const staleApply = await g2Core.call(
        'administration.configuration-apply',
        proposalG1,
        g2Admin.session,
        staleApplyReqId
      );
      expect(staleApply.status, staleApply.raw).toBe(409);
      expect(staleApply.body.code).toBe('config_read_set_conflict');
      expect(String(staleApply.body.message)).toMatch(/read|approve/i);

      const auditsAfterStale = (
        ok(await g2Core.call('audit.server-list', { limit: 100 }, g2Admin.session))
          .auditEvents as ServerAuditEvent[]
      ).filter((event) => !seenAuditIds.has(event.id));
      expect(
        auditsAfterStale.filter(
          (event) =>
            event.action === 'administration.configuration.apply.start' &&
            event.outcome === 'succeeded' &&
            event.requestId === staleApplyReqId
        )
      ).toHaveLength(1);
      expect(
        auditsAfterStale.filter(
          (event) =>
            event.action === 'administration.configuration.apply' &&
            event.outcome === 'failed' &&
            event.requestId === staleApplyReqId
        )
      ).toHaveLength(1);

      // 2. Prior revision-only candidate stays inspectable via artifact.read, but apply refuses pre-admission with config_read_set_required.
      const inspectedLegacy = ok(
        await g2Core.call(
          'artifact.read',
          { workspaceId: adminWorkspaceId, artifactId: legacyArtifact.id },
          g2Admin.session
        )
      );
      expect(JSON.parse(inspectedLegacy.content.body as string)).not.toHaveProperty('readSet');
      const legacyApply = await g2Core.call(
        'administration.configuration-apply',
        {
          candidate: {
            artifactId: legacyArtifact.id,
            artifactVersion: 1,
            contentDigest: legacyArtifact.contentDigest,
          },
          confirmation: {
            action: 'administration.configuration.apply',
            contentDigest: legacyArtifact.contentDigest,
          },
        },
        g2Admin.session,
        randomUUID()
      );
      expect(legacyApply.status, legacyApply.raw).toBe(409);
      expect(legacyApply.body.code).toBe('config_read_set_required');
      expect(String(legacyApply.body.message)).toMatch(/read|approve/i);

      // Assert zero target write, zero Policy allow decision, and zero succeeded Audit across both refusals.
      const headAfterRefusals = await readStandingConfig(g2Core, g2Admin.session, providerKey);
      expect(headAfterRefusals.currentRevisionId).toBe(headG2.currentRevisionId);
      expect(headAfterRefusals.document).toEqual(headG2.document);

      const decisionsAfterRefusals = (
        ok(await g2Core.call('permission.server-list', { limit: 100 }, g2Admin.session))
          .permissionDecisions as ServerPermissionDecision[]
      ).filter((decision) => !seenDecisionIds.has(decision.decisionId));
      expect(
        decisionsAfterRefusals.filter((decision) => isConfigApplyAllowDecision(decision))
      ).toEqual([]);

      const auditsAfterRefusals = (
        ok(await g2Core.call('audit.server-list', { limit: 100 }, g2Admin.session))
          .auditEvents as ServerAuditEvent[]
      ).filter((event) => !seenAuditIds.has(event.id));
      expect(
        auditsAfterRefusals.filter(
          (event) =>
            (event.action === 'config.apply' ||
              event.action === 'administration.configuration.apply') &&
            event.outcome === 'succeeded'
        )
      ).toEqual([]);
      expect(
        auditsAfterRefusals.filter(
          (event) =>
            event.action === 'administration.configuration.apply' && event.outcome === 'failed'
        )
      ).toHaveLength(1);

      // 3. Fresh read & approval under G2 records exactly one Policy allow decision and one succeeded Audit, and matching retry neither replays the write nor grows either count.
      const freshProposal = await proposeProviderRename(
        g2Core,
        provider,
        g2Admin,
        'Stand-in fresh G2'
      );
      const freshReqId = randomUUID();
      const applied = ok(
        await g2Core.call(
          'administration.configuration-apply',
          freshProposal,
          g2Admin.session,
          freshReqId
        )
      );
      expect(applied).toMatchObject({
        candidate: freshProposal.candidate,
        persisted: true,
        reload: 'applied',
        restartRequired: false,
      });

      const decisionsAfterFresh = (
        ok(await g2Core.call('permission.server-list', { limit: 100 }, g2Admin.session))
          .permissionDecisions as ServerPermissionDecision[]
      ).filter((decision) => !seenDecisionIds.has(decision.decisionId));
      expect(
        decisionsAfterFresh.filter((decision) => isConfigApplyAllowDecision(decision, freshReqId))
      ).toHaveLength(1);
      expect(
        decisionsAfterFresh.filter((decision) => isConfigApplyAllowDecision(decision))
      ).toHaveLength(1);

      const auditsAfterFresh = (
        ok(await g2Core.call('audit.server-list', { limit: 100 }, g2Admin.session))
          .auditEvents as ServerAuditEvent[]
      ).filter((event) => !seenAuditIds.has(event.id));
      expect(
        auditsAfterFresh.filter(
          (event) => event.action === 'config.apply' && event.outcome === 'succeeded'
        )
      ).toHaveLength(1);
      expect(
        auditsAfterFresh.filter(
          (event) =>
            event.action === 'administration.configuration.apply' && event.outcome === 'succeeded'
        )
      ).toHaveLength(1);

      const replayed = ok(
        await g2Core.call(
          'administration.configuration-apply',
          freshProposal,
          g2Admin.session,
          freshReqId
        )
      );
      expect(replayed).toEqual(applied);

      const decisionsAfterRetry = (
        ok(await g2Core.call('permission.server-list', { limit: 100 }, g2Admin.session))
          .permissionDecisions as ServerPermissionDecision[]
      ).filter((decision) => !seenDecisionIds.has(decision.decisionId));
      expect(
        decisionsAfterRetry.filter((decision) => isConfigApplyAllowDecision(decision, freshReqId))
      ).toHaveLength(1);
      expect(
        decisionsAfterRetry.filter((decision) => isConfigApplyAllowDecision(decision))
      ).toHaveLength(1);

      const auditsAfterRetry = (
        ok(await g2Core.call('audit.server-list', { limit: 100 }, g2Admin.session))
          .auditEvents as ServerAuditEvent[]
      ).filter((event) => !seenAuditIds.has(event.id));
      expect(
        auditsAfterRetry.filter(
          (event) => event.action === 'config.apply' && event.outcome === 'succeeded'
        )
      ).toHaveLength(1);
      expect(
        auditsAfterRetry.filter(
          (event) =>
            event.action === 'administration.configuration.apply' && event.outcome === 'succeeded'
        )
      ).toHaveLength(1);

      const headAfterFresh = await readStandingConfig(g2Core, g2Admin.session, providerKey);
      expect(headAfterFresh.currentRevisionId).toBe(applied.revision);
      expect(headAfterFresh.currentRevisionId).not.toBe(headG2.currentRevisionId);
    } finally {
      await g2Core.stop();
    }
  }, 120_000);

  it('refuses a Gateway candidate when a referenced Provider moves before apply, while unrelated heads still publish and fresh approval replays without growing decisions or Audits', async () => {
    const providerKey = {
      scopeKind: 'server' as const,
      ownerId: 'server',
      kind: 'provider' as const,
      instanceId: 'provider_stand_in',
    };
    const gatewayKey = {
      scopeKind: 'server' as const,
      ownerId: 'server',
      kind: 'gateway' as const,
      instanceId: 'default',
    };
    const isolatedRoot = await copyRoot(team.dataRoot);
    const isolatedCore = await startCore({ dataRoot: isolatedRoot, mode: 'server' });

    try {
      // 1. Referenced Provider moves P1 -> P2 (keeping the model listed, fixed generation & Gateway revision): post-proposal drift reaches ordered publication in administration.configuration-apply and refuses with 409 config_read_set_conflict.
      const staleGatewayProposal = await proposeGatewayModelRename(
        isolatedCore,
        provider,
        team.administrator,
        'Fast Under Stale Provider P1'
      );
      const gatewayBeforeRefusal = await readStandingConfig(
        isolatedCore,
        team.administrator.session,
        gatewayKey
      );
      const providerP1 = await readStandingConfig(
        isolatedCore,
        team.administrator.session,
        providerKey
      );
      await applyStandingConfig(
        isolatedCore,
        team.administrator.session,
        providerKey,
        {
          ...(providerP1.document as Record<string, unknown>),
          displayName: 'Stand-in P2 (same model)',
        },
        providerP1,
        'Move referenced Provider P1 -> P2 while keeping model listed.'
      );

      const auditsBefore = ok(
        await isolatedCore.call('audit.server-list', { limit: 100 }, team.administrator.session)
      ).auditEvents as ServerAuditEvent[];
      const decisionsBefore = ok(
        await isolatedCore.call(
          'permission.server-list',
          { limit: 100 },
          team.administrator.session
        )
      ).permissionDecisions as ServerPermissionDecision[];
      const seenAuditIds = new Set(auditsBefore.map((event) => event.id));
      const seenDecisionIds = new Set(decisionsBefore.map((decision) => decision.decisionId));

      const refusedStaleProviderReqId = randomUUID();
      const refusedStaleProvider = await isolatedCore.call(
        'administration.configuration-apply',
        {
          candidate: staleGatewayProposal.candidate,
          confirmation: staleGatewayProposal.confirmation,
        },
        team.administrator.session,
        refusedStaleProviderReqId
      );
      expect(refusedStaleProvider.status, refusedStaleProvider.raw).toBe(409);
      expect(refusedStaleProvider.body.code).toBe('config_read_set_conflict');
      expect(String(refusedStaleProvider.body.message)).toMatch(/read|approve/i);

      const gatewayAfterRefusal = await readStandingConfig(
        isolatedCore,
        team.administrator.session,
        gatewayKey
      );
      expect(gatewayAfterRefusal.currentRevisionId).toBe(gatewayBeforeRefusal.currentRevisionId);
      expect(gatewayAfterRefusal.document).toEqual(gatewayBeforeRefusal.document);

      const newDecisions = (
        ok(
          await isolatedCore.call(
            'permission.server-list',
            { limit: 100 },
            team.administrator.session
          )
        ).permissionDecisions as ServerPermissionDecision[]
      ).filter((decision) => !seenDecisionIds.has(decision.decisionId));
      expect(newDecisions.filter((decision) => isConfigApplyAllowDecision(decision))).toEqual([]);

      const newAudits = (
        ok(await isolatedCore.call('audit.server-list', { limit: 100 }, team.administrator.session))
          .auditEvents as ServerAuditEvent[]
      ).filter((event) => !seenAuditIds.has(event.id));
      expect(
        newAudits.filter(
          (event) =>
            (event.action === 'config.apply' ||
              event.action === 'administration.configuration.apply') &&
            event.outcome === 'succeeded'
        )
      ).toEqual([]);
      expect(
        newAudits.filter(
          (event) =>
            event.action === 'administration.configuration.apply.start' &&
            event.outcome === 'succeeded' &&
            event.requestId === refusedStaleProviderReqId
        )
      ).toHaveLength(1);
      expect(
        newAudits.filter(
          (event) =>
            event.action === 'administration.configuration.apply' &&
            event.outcome === 'failed' &&
            event.requestId === refusedStaleProviderReqId
        )
      ).toHaveLength(1);

      // 2. Fresh read & approval under P2 records exactly one Policy allow decision and one succeeded Audit, and matching retry returns the same outcome without growing either count.
      const freshAtP2 = await proposeGatewayModelRename(
        isolatedCore,
        provider,
        team.administrator,
        'Fast Fresh At P2'
      );
      const freshP2ReqId = randomUUID();
      const freshP2Applied = ok(
        await isolatedCore.call(
          'administration.configuration-apply',
          { candidate: freshAtP2.candidate, confirmation: freshAtP2.confirmation },
          team.administrator.session,
          freshP2ReqId
        )
      );
      expect(freshP2Applied).toMatchObject({ persisted: true, reload: 'applied' });

      const decisionsAfterFreshP2 = (
        ok(
          await isolatedCore.call(
            'permission.server-list',
            { limit: 100 },
            team.administrator.session
          )
        ).permissionDecisions as ServerPermissionDecision[]
      ).filter((decision) => !seenDecisionIds.has(decision.decisionId));
      expect(
        decisionsAfterFreshP2.filter((decision) =>
          isConfigApplyAllowDecision(decision, freshP2ReqId)
        )
      ).toHaveLength(1);
      expect(
        decisionsAfterFreshP2.filter((decision) => isConfigApplyAllowDecision(decision))
      ).toHaveLength(1);

      const auditsAfterFreshP2 = (
        ok(await isolatedCore.call('audit.server-list', { limit: 100 }, team.administrator.session))
          .auditEvents as ServerAuditEvent[]
      ).filter((event) => !seenAuditIds.has(event.id));
      expect(
        auditsAfterFreshP2.filter(
          (event) => event.action === 'config.apply' && event.outcome === 'succeeded'
        )
      ).toHaveLength(1);
      expect(
        auditsAfterFreshP2.filter(
          (event) =>
            event.action === 'administration.configuration.apply' && event.outcome === 'succeeded'
        )
      ).toHaveLength(1);

      expect(
        ok(
          await isolatedCore.call(
            'administration.configuration-apply',
            { candidate: freshAtP2.candidate, confirmation: freshAtP2.confirmation },
            team.administrator.session,
            freshP2ReqId
          )
        )
      ).toEqual(freshP2Applied);

      const decisionsAfterRetryP2 = (
        ok(
          await isolatedCore.call(
            'permission.server-list',
            { limit: 100 },
            team.administrator.session
          )
        ).permissionDecisions as ServerPermissionDecision[]
      ).filter((decision) => !seenDecisionIds.has(decision.decisionId));
      expect(
        decisionsAfterRetryP2.filter((decision) =>
          isConfigApplyAllowDecision(decision, freshP2ReqId)
        )
      ).toHaveLength(1);
      expect(
        decisionsAfterRetryP2.filter((decision) => isConfigApplyAllowDecision(decision))
      ).toHaveLength(1);

      const auditsAfterRetryP2 = (
        ok(await isolatedCore.call('audit.server-list', { limit: 100 }, team.administrator.session))
          .auditEvents as ServerAuditEvent[]
      ).filter((event) => !seenAuditIds.has(event.id));
      expect(
        auditsAfterRetryP2.filter(
          (event) => event.action === 'config.apply' && event.outcome === 'succeeded'
        )
      ).toHaveLength(1);
      expect(
        auditsAfterRetryP2.filter(
          (event) =>
            event.action === 'administration.configuration.apply' && event.outcome === 'succeeded'
        )
      ).toHaveLength(1);

      const gatewayAfterP2 = await readStandingConfig(
        isolatedCore,
        team.administrator.session,
        gatewayKey
      );
      expect(gatewayAfterP2.currentRevisionId).toBe(freshP2Applied.revision);
      expect(gatewayAfterP2.currentRevisionId).not.toBe(gatewayBeforeRefusal.currentRevisionId);

      // 3. Control: moving an unrelated Server head (server.runtime) does not block a reviewed Gateway candidate, and retry does not grow decision or Audit counts.
      const unrelatedProposal = await proposeGatewayModelRename(
        isolatedCore,
        provider,
        team.administrator,
        'Fast After Unrelated Change'
      );
      const serverRuntime = await readStandingConfig(
        isolatedCore,
        team.administrator.session,
        SERVER_RUNTIME_KEY
      );
      await applyStandingConfig(
        isolatedCore,
        team.administrator.session,
        SERVER_RUNTIME_KEY,
        {
          ...(serverRuntime.document ?? { schemaVersion: 1 }),
          security: {
            ...((serverRuntime.document?.security as Record<string, unknown> | undefined) ?? {}),
            pauseAgentWork: false,
          },
        },
        serverRuntime,
        'Advance unrelated server.runtime head.'
      );
      const unrelatedBaselineAudits = new Set(
        (
          ok(
            await isolatedCore.call('audit.server-list', { limit: 100 }, team.administrator.session)
          ).auditEvents as ServerAuditEvent[]
        ).map((event) => event.id)
      );
      const unrelatedBaselineDecisions = new Set(
        (
          ok(
            await isolatedCore.call(
              'permission.server-list',
              { limit: 100 },
              team.administrator.session
            )
          ).permissionDecisions as ServerPermissionDecision[]
        ).map((decision) => decision.decisionId)
      );

      const unrelatedReqId = randomUUID();
      const unrelatedApplied = ok(
        await isolatedCore.call(
          'administration.configuration-apply',
          {
            candidate: unrelatedProposal.candidate,
            confirmation: unrelatedProposal.confirmation,
          },
          team.administrator.session,
          unrelatedReqId
        )
      );
      expect(unrelatedApplied).toMatchObject({ persisted: true, reload: 'applied' });
      expect(
        (
          ok(
            await isolatedCore.call(
              'permission.server-list',
              { limit: 100 },
              team.administrator.session
            )
          ).permissionDecisions as ServerPermissionDecision[]
        )
          .filter((decision) => !unrelatedBaselineDecisions.has(decision.decisionId))
          .filter((decision) => isConfigApplyAllowDecision(decision, unrelatedReqId))
      ).toHaveLength(1);
      expect(
        ok(
          await isolatedCore.call(
            'administration.configuration-apply',
            {
              candidate: unrelatedProposal.candidate,
              confirmation: unrelatedProposal.confirmation,
            },
            team.administrator.session,
            unrelatedReqId
          )
        )
      ).toEqual(unrelatedApplied);
      expect(
        (
          ok(
            await isolatedCore.call(
              'permission.server-list',
              { limit: 100 },
              team.administrator.session
            )
          ).permissionDecisions as ServerPermissionDecision[]
        )
          .filter((decision) => !unrelatedBaselineDecisions.has(decision.decisionId))
          .filter((decision) => isConfigApplyAllowDecision(decision))
      ).toHaveLength(1);
      const unrelatedRetryAudits = (
        ok(await isolatedCore.call('audit.server-list', { limit: 100 }, team.administrator.session))
          .auditEvents as ServerAuditEvent[]
      ).filter((event) => !unrelatedBaselineAudits.has(event.id));
      expect(
        unrelatedRetryAudits.filter(
          (event) => event.action === 'config.apply' && event.outcome === 'succeeded'
        )
      ).toHaveLength(1);
      expect(
        unrelatedRetryAudits.filter(
          (event) =>
            event.action === 'administration.configuration.apply' && event.outcome === 'succeeded'
        )
      ).toHaveLength(1);
    } finally {
      await isolatedCore.stop();
    }
  }, 120_000);

  it('round-trips configured provider cost.tiers through administration proposal, apply, restart, and export while refusing unknown nested fields', async () => {
    const providerKey = {
      scopeKind: 'server' as const,
      ownerId: 'server',
      kind: 'provider' as const,
      instanceId: 'provider_stand_in',
    };
    const isolatedRoot = await copyRoot(team.dataRoot);
    const isolatedCore = await startCore({ dataRoot: isolatedRoot, mode: 'server' });
    const configuredTiers = [
      { inputTokensAbove: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      { inputTokensAbove: 272_000, input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 },
    ];
    const configuredCost = {
      input: 2,
      output: 10,
      cache_read: 0.1,
      cache_write: 2.5,
      tiers: configuredTiers,
    };

    try {
      const headBefore = await readStandingConfig(
        isolatedCore,
        team.administrator.session,
        providerKey
      );
      const modelId = ((headBefore.document?.models as string[] | undefined) ?? [])[0]!;

      // 1. Unknown nested provider metadata and unknown nested gateway routing keys are refused by proposal validation.
      let rejectedProviderToolResult: Record<string, unknown> | undefined;
      let rejectedGatewayToolResult: Record<string, unknown> | undefined;
      const priorAnswer = provider.answer;
      provider.answer = (request) => {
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
        if (result.code) {
          rejectedProviderToolResult = result;
          return { text: 'Provider proposal refused as expected.' };
        }
        return {
          toolCalls: [
            {
              name: 'administration_configuration_propose',
              arguments: {
                targetFamily: 'provider',
                targetId: 'provider_stand_in',
                expectedRevision: result.expectedRevision,
                readSet: result.readSet,
                changes: {
                  modelMetadata: {
                    [modelId]: {
                      limit: { context: 64_000 },
                      cost: { ...configuredCost, extraField: 99 },
                    },
                  },
                },
              },
            },
          ],
        };
      };
      try {
        ok(
          await isolatedCore.call(
            'administration.conversation-submit',
            { input: 'Reject unknown nested metadata key.' },
            team.administrator.session
          )
        );
      } finally {
        provider.answer = priorAnswer;
      }
      expect(rejectedProviderToolResult?.code).toBeTruthy();
      expect(rejectedProviderToolResult?.candidate).toBeUndefined();

      provider.answer = (request) => {
        // biome-ignore lint/suspicious/noExplicitAny: Tool replies follow the administration schema.
        const result = lastToolResult(request) as any;
        if (!result) {
          return {
            toolCalls: [
              {
                name: 'administration_configuration_read',
                arguments: { targetFamily: 'gateway', targetId: 'gateway' },
              },
            ],
          };
        }
        if (result.code) {
          rejectedGatewayToolResult = result;
          return { text: 'Gateway proposal refused as expected.' };
        }
        const logicalModels = (result.configuration?.logicalModels ?? []) as Array<
          Record<string, unknown>
        >;
        return {
          toolCalls: [
            {
              name: 'administration_configuration_propose',
              arguments: {
                targetFamily: 'gateway',
                targetId: 'gateway',
                expectedRevision: result.expectedRevision,
                readSet: result.readSet,
                changes: {
                  logicalModels: logicalModels.map((model, index) =>
                    index === 0
                      ? { ...model, routing: { strategy: 'order', futureStrategy: 'refused' } }
                      : model
                  ),
                },
              },
            },
          ],
        };
      };
      try {
        ok(
          await isolatedCore.call(
            'administration.conversation-submit',
            { input: 'Reject unknown nested gateway routing key.' },
            team.administrator.session
          )
        );
      } finally {
        provider.answer = priorAnswer;
      }
      expect(rejectedGatewayToolResult?.code).toBeTruthy();
      expect(rejectedGatewayToolResult?.candidate).toBeUndefined();

      // 2. Valid complete cost.tiers (including explicit zero) proposes, applies, survives restart, and exports intact.
      // biome-ignore lint/suspicious/noExplicitAny: Tool replies follow the administration schema.
      let validProposal: any;
      provider.answer = (request) => {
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
          validProposal = result;
          return { text: 'Provider tier metadata candidate is ready.' };
        }
        return {
          toolCalls: [
            {
              name: 'administration_configuration_propose',
              arguments: {
                targetFamily: 'provider',
                targetId: 'provider_stand_in',
                expectedRevision: result.expectedRevision,
                readSet: result.readSet,
                changes: {
                  modelMetadata: {
                    [modelId]: {
                      limit: { context: 1_000_000, output: 128_000 },
                      cost: configuredCost,
                    },
                  },
                },
              },
            },
          ],
        };
      };
      try {
        ok(
          await isolatedCore.call(
            'administration.conversation-submit',
            { input: 'Add complete tiered model pricing.' },
            team.administrator.session
          )
        );
      } finally {
        provider.answer = priorAnswer;
      }
      expect(validProposal?.candidate).toBeDefined();

      const applied = ok(
        await isolatedCore.call(
          'administration.configuration-apply',
          {
            candidate: validProposal.candidate,
            confirmation: validProposal.confirmation,
          },
          team.administrator.session,
          randomUUID()
        )
      );
      expect(applied).toMatchObject({ persisted: true, reload: 'applied' });
    } finally {
      await isolatedCore.stop();
    }

    const restartedCore = await startCore({ dataRoot: isolatedRoot, mode: 'server' });
    try {
      const readAfterRestart = await readStandingConfig(
        restartedCore,
        team.administrator.session,
        providerKey
      );
      const modelId = ((readAfterRestart.document?.models as string[] | undefined) ?? [])[0]!;
      const restartedMetadata =
        (readAfterRestart.document?.modelMetadata as
          | Record<string, { cost?: unknown }>
          | undefined) ?? {};
      expect(restartedMetadata[modelId]?.cost).toEqual(configuredCost);

      const exported = ok(
        await restartedCore.call('config.export', { key: providerKey }, team.administrator.session)
      );
      expect(JSON.parse(exported.text as string).modelMetadata[modelId].cost).toEqual(
        configuredCost
      );
    } finally {
      await restartedCore.stop();
    }
  }, 120_000);
});
