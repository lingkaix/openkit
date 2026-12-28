// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { allocateEntityId, writeRetainedV1 } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import {
  type AdministrationConfigurationOwner,
  createAdministrationConfigurationTools,
  proposeDirectPolicy,
} from '../administration/configuration-tools.js';
import { ADMINISTRATION_AGENT_ID } from '../administration/conversation-identity.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { RuntimeConfigFileService } from '../config/runtime-config-files.js';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import { connectArtifacts } from '../files/artifacts.js';
import { administrationInvocationOperations } from '../history/administration-invocation.js';
import { submitConversationTurn } from '../history/conversation-turns.js';
import { workspaceHistory } from '../history/work-history.js';
import { endTurn } from '../history/work-history-writes.js';
import { ToolOutcomeUnknown } from '../internal-agents/internal-agent-loop.js';
import { requireAdministratorOperation } from '../policy/operation-authorizer.js';
import {
  ensureInitialPolicyRevisionInTx,
  readActiveCompiledPolicyInTx,
} from '../policy/policy-revision-kind.js';
import { controlStoreFor } from './control-store.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import { getCoreStorageClient, shutdownCoreStorageClient } from './core-write-entry.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS } from './storage-caller.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';

const fixtures: StorageFixture[] = [];
afterEach(async () => {
  for (const fixture of fixtures.splice(0)) await fixture.close();
});

async function restart(fixture: StorageFixture) {
  fixture.core.close();
  fixture.workspace.close();
  await shutdownCoreStorageClient(fixture.dataRoot, { drain: true });
}

async function setup() {
  const userId = allocateEntityId('usr');
  const fixture = createStorageFixture([userId]);
  fixtures.push(fixture);
  const { dataRoot, workspaceId, core, workspace } = fixture;
  core
    .prepare(
      `INSERT INTO users(id,display_name,email,kind,status,personal_workspace_id) VALUES (?,'Administrator','administrator@example.test','local','active',?)`
    )
    .run(userId, workspaceId);
  workspace
    .prepare(`UPDATE control_workspaces SET record_json='{"kind":"personal"}' WHERE id=?`)
    .run(workspaceId);
  const expectedRevision = controlStoreFor(core).write((tx) => {
    ensureInitialPolicyRevisionInTx(tx, { kind: 'server' });
    return readActiveCompiledPolicyInTx(tx, { kind: 'server' }).headRevisionId;
  });
  controlStoreFor(workspace).write((tx) =>
    ensureInitialPolicyRevisionInTx(tx, { kind: 'workspace', workspaceId })
  );
  mkdirSync(join(dataRoot, 'config'), { recursive: true });
  writeFileSync(join(dataRoot, 'config', 'server.jsonc'), JSON.stringify(writeRetainedV1({})));
  const manager = createRuntimeConfigManager({ dataRoot });
  const actor = { kind: 'local' as const, userId };
  const history = workspaceHistory(dataRoot, workspaceId, {
    kind: 'user',
    userId,
    closed: EMPTY_CLOSED_THREADS,
    isDeploymentAdministrator: true,
  });
  const { turn } = await submitConversationTurn(history, {
    actor: { kind: 'user', id: userId },
    authentication: { credentialKind: 'local', credentialId: null },
    userId,
    entryPath: 'administration',
    threadId: null,
    name: 'Administration',
    agentId: ADMINISTRATION_AGENT_ID,
    text: 'Review the Server Policy',
    logicalModelId: null,
    targetRef: 'internal-role:administration',
    requestId: randomUUID(),
    captureCoverage: { scope: 'server', value: 'on' },
  });
  const request = {
    targetFamily: 'policy' as const,
    targetId: 'server' as const,
    expectedRevision,
    changes: {
      proposed: { schemaVersion: 1 as const, statements: [] },
      rationale: 'Review the current defaults.',
    },
  };
  const dispatch = vi.fn(async () => {
    requireAdministratorOperation({ dataRoot }, actor, 'turn.run');
  });
  const owner: AdministrationConfigurationOwner = {
    history,
    threadId: turn.threadId,
    turnId: turn.id,
    assertCurrent: dispatch,
    dataRoot,
    actor,
    mode: 'local',
    snapshot: manager.current(),
    runtimeConfig: () => manager.current(),
    files: new RuntimeConfigFileService({
      dataRoot,
      workspaceIds: [],
      userId,
      runtimeConfigManager: manager,
      readRuntimeConfigStatus: () => manager.status(),
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    }).asyncView(),
    publish: async () => {
      throw new Error('Generic publication cannot issue Policy.');
    },
    dispatch: async () => {
      throw new Error('Not a Git repair.');
    },
    readTurn: async () => {
      throw new Error('Not a Worker Turn.');
    },
  };
  const tool = createAdministrationConfigurationTools(owner)[2];
  const current = <T>(use: () => Promise<T>) =>
    withWorkerWorkspaceMembership(
      { dataRoot },
      { mode: 'workspace', workspaceId, actor, memberUserIds: [userId] },
      use
    );
  const invoke = (toolOccurrence: number, proposal = request) =>
    current(() =>
      tool.execute(proposal, {
        toolOccurrence,
        callId: randomUUID(),
        signal: new AbortController().signal,
      })
    );
  const inspect = async (stepOrdinal: number, proposal = request) => {
    const connection = await connectArtifacts(history, 'read');
    return connection.client.read(
      connection.target,
      administrationInvocationOperations.ops.inspect,
      {
        ...connection.request,
        credential: actor,
        serverMode: false,
        stepOrdinal,
        turnId: turn.id,
        threadId: turn.threadId,
        callId: allocateEntityId('cap'),
        request: proposal,
      }
    );
  };
  const direct = (requestId: string, proposal = request) =>
    current(() => proposeDirectPolicy(owner, history, turn.threadId, requestId, proposal));
  const count = () => {
    const reader = new Database(workspace.name, { readonly: true });
    try {
      return reader.prepare('SELECT count(*) FROM artifact_version_heads').pluck().get();
    } finally {
      reader.close();
    }
  };
  return { fixture, owner, turn, tool, request, dispatch, invoke, inspect, direct, count };
}

it('A-PRT-101–107: a human command has one dedicated Turn, no Tool and the same receipt after restart', async () => {
  const { fixture, turn, request, direct, count } = await setup();
  const requestId = randomUUID();
  await expect(direct(requestId)).rejects.toMatchObject({
    code: 'conflict',
    storageCheck: 'proposal-thread-busy',
  });
  expect(count()).toBe(0);
  await endTurn(workspaceHistory(fixture.dataRoot, fixture.workspaceId, CORE_CALLER), turn.id, {
    outcome: 'completed',
    completedAt: new Date().toISOString(),
  });
  const ref = await direct(requestId);
  expect(ref).toMatchObject({ historyWorkspaceId: fixture.workspaceId, artifactVersion: 1 });
  const row = fixture.workspace
    .prepare('SELECT turn_id FROM artifact_version_heads WHERE artifact_id=?')
    .pluck()
    .get(ref.artifactId);
  expect(row).toEqual(expect.any(String));
  expect(row).not.toBe(turn.id);
  expect(
    fixture.workspace
      .prepare('SELECT count(*) FROM capability_calls WHERE step_ordinal IS NOT NULL')
      .pluck()
      .get()
  ).toBe(0);
  await restart(fixture);
  expect(await direct(requestId)).toEqual(ref);
  await expect(
    direct(requestId, { ...request, changes: { ...request.changes, rationale: 'Changed.' } })
  ).rejects.toMatchObject({ code: 'idempotency_key_conflict' });
  expect(count()).toBe(1);
});

it('A-PRT-101–107: only one live dispatch wins a position; the same edit at another position has its own proof', async () => {
  const { fixture, tool, request, dispatch, invoke, inspect, count } = await setup();
  expect(
    tool.input.safeParse({ ...request, changes: { ...request.changes, proposer: 'other' } }).success
  ).toBe(false);
  const outcomes = await Promise.allSettled([invoke(1), invoke(1)]);
  expect(outcomes.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
  expect(outcomes.find((result) => result.status === 'rejected')?.reason).toBeInstanceOf(
    ToolOutcomeUnknown
  );
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(count()).toBe(1);
  expect((await invoke(3)).isError).toBeFalsy();
  const first = await inspect(1);
  expect(first).toMatchObject({ artifactVersion: 1 });
  expect(await inspect(3)).not.toEqual(first);
  expect(
    fixture.workspace
      .prepare(
        `SELECT count(DISTINCT request_id) FROM capability_calls WHERE step_ordinal IN(1,3) AND status='succeeded'`
      )
      .pluck()
      .get()
  ).toBe(2);
  await restart(fixture);
  expect(await inspect(1)).toEqual(first);
  await expect(
    inspect(1, { ...request, changes: { ...request.changes, rationale: 'Changed.' } })
  ).rejects.toMatchObject({ code: 'idempotency_key_conflict' });
  await expect(invoke(1)).rejects.toBeInstanceOf(ToolOutcomeUnknown);
  expect(dispatch).toHaveBeenCalledTimes(2);
  expect(count()).toBe(2);
});

it.each(['admit', 'settle'] as const)(
  'A-PRT-101–107: losing the %s response stops the live chain and never grants dispatch on replay',
  async (stage) => {
    const { fixture, dispatch, invoke, inspect, count, request } = await setup();
    const client = getCoreStorageClient(fixture.dataRoot);
    const write = client.write.bind(client) as (...args: unknown[]) => Promise<never>;
    let commits = 0;
    const loss = vi.spyOn(client, 'write').mockImplementation(async (...args) => {
      if (args[1].op !== administrationInvocationOperations.ops[stage].op || commits)
        return write(...args);
      await write(...args);
      commits++;
      throw new ControlStoreWorkerError('commit-unknown', 'unknown');
    });
    try {
      await expect(invoke(1)).rejects.toBeInstanceOf(ToolOutcomeUnknown);
    } finally {
      loss.mockRestore();
    }
    expect(commits).toBe(1);
    await restart(fixture);
    if (stage === 'admit') {
      await expect(
        inspect(1, { ...request, changes: { ...request.changes, rationale: 'Changed.' } })
      ).rejects.toMatchObject({ code: 'recovery_required' });
    } else {
      expect(await inspect(1)).toMatchObject({ artifactVersion: 1 });
    }
    await expect(invoke(1)).rejects.toBeInstanceOf(ToolOutcomeUnknown);
    expect(dispatch).toHaveBeenCalledTimes(stage === 'admit' ? 0 : 1);
    expect(count()).toBe(stage === 'admit' ? 0 : 1);
  }
);

it('A-POL-83: rejection after admission seals the failed call and never publishes a candidate', async () => {
  const { invoke, inspect, request, count, dispatch } = await setup();
  const stale = { ...request, expectedRevision: `sha256:${'a'.repeat(64)}` };
  expect((await invoke(1, stale)).isError).toBe(true);
  expect(await inspect(1, stale)).toBe('failed');
  await expect(invoke(1, stale)).rejects.toBeInstanceOf(ToolOutcomeUnknown);
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(count()).toBe(0);
});
