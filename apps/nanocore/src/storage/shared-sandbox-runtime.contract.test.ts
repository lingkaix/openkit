// openkit-test-platform: posix
/**
 * Real-Core end-to-end contract witnesses for shared Sandboxes: multiple Workers with different
 * Harnesses sharing one Sandbox, live sharing boundaries, call-time parity fencing, withdrawn
 * credentials after bringer disposal, unproved member stop Draining, and automatic Draining cutoff
 * settlement across Core restart and deployment backup/restore.
 *
 * Anchors:
 * - docs/core/sandbox.md (A-SBX-14, A-SBX-15, A-SBX-16, A-SBX-18, A-SBX-19, A-SBX-21, A-SBX-23,
 *   A-SBX-26, A-SBX-29, A-SBX-31, A-SBX-32, A-SBX-34..40, A-SBX-44, A-SBX-46, A-SBX-50..52)
 * - docs/core/vault.md (A-VLT-13, A-VLT-22)
 * - docs/decisions/20261225-draining_and_multi_harness_sandbox_contract.md
 * - docs/decisions/20261225-worker_peer_tools_return_with_shared_sandbox.md
 */

import { createPublicKey, generateKeyPairSync, randomUUID, verify } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { sha256Hex } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  listOpenExecutionSandboxesOffMain,
  readLiveTurnSandboxDrainOffMain,
} from '../runtime/execution-turn-storage-ops.js';
import {
  SHARED_SANDBOX_ACCESS_CHANGED_MESSAGE,
  SHARED_SANDBOX_PARITY_UNAVAILABLE_MESSAGE,
} from '../runtime/sandbox-sharing-admission.js';
import { readWorkerStorageBindingsByRefsOffMain } from '../runtime/worker-storage-binding-storage-ops.js';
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
  snapshotDataRoot,
  startCore,
} from '../test-support/core-process.js';
import { restrictThread } from '../test-support/governed-change.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  activateImage,
  applyOneWorkerPerSandbox,
  CANCELLED,
  COMPLETED,
  completeTurn,
  configureHost,
  endOfTask,
  OutsideHost,
  openWorkers,
  prepareImage,
  readTask,
  seedWorkers,
  startTask,
  WORKER_AGENT,
  type WorkerSeed,
  type WorkerTask,
  type WorkerTurn,
  workerTurn,
} from '../test-support/outside-host.js';
import {
  countOpenSandboxes,
  SECRET_FILE,
  type StoredSecret,
  storeSecret,
} from '../test-support/worker-secret.js';
import { useTool } from '../test-support/worker-tools.js';
import { getCoreStorageClient, shutdownAllCoreStorageClients } from './core-write-entry.js';
import { coreDbPath, serverStoragePath } from './fs-layout.js';

const PI_AGENT = 'agent_pi';
const MULTI_HARNESS_REPORT = {
  contract: 'openkit-worker-v2',
  adapters: [
    { kind: 'codex', nativeVersion: '0.180.0', features: ['turn.steer'] },
    { kind: 'pi', nativeVersion: '1.11.0', features: ['turn.steer'] },
  ],
};
const PATIENCE = { timeout: 60_000, interval: 100 };

let provider: ModelProvider;
let seed: WorkerSeed;

beforeAll(async () => {
  provider = await startModelProvider();
  const baseSeed = await seedWorkers(provider);
  // Prepare and activate `agent_pi` alongside `agent_codex_host` through the real public API so
  // both Harnesses use the pinned image digest and can share one Sandbox.
  const place = await configureHost(baseSeed.team.dataRoot, baseSeed.place.slots);
  const prepCore = await startCore({
    dataRoot: baseSeed.team.dataRoot,
    mode: 'server',
    identified: true,
  });
  const prepHost = new OutsideHost(place, baseSeed.host);
  prepHost.report = MULTI_HARNESS_REPORT;
  await prepHost.connect();
  const piPrep = await prepareImage(prepCore, prepHost, baseSeed.team.administrator, PI_AGENT);
  if (piPrep.state !== 'resolved') {
    throw new Error(`Pi image preparation failed: ${JSON.stringify(piPrep)}`);
  }
  ok(await activateImage(prepCore, baseSeed.team.administrator, piPrep.result));
  await prepHost.disconnect();
  await prepCore.stop();
  seed = { ...baseSeed, host: prepHost };
}, 300_000);

afterAll(async () => {
  await shutdownAllCoreStorageClients();
  await disposeCores();
  await provider?.close();
});

async function startAgentTask(
  core: Core,
  workspaceId: string,
  caller: Readonly<Record<string, string>>,
  agentId: string,
  words = 'Do the work.',
  existingThreadId?: string,
  extra?: Readonly<Record<string, unknown>>
): Promise<WorkerTask> {
  const threadId =
    existingThreadId ??
    (ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Work', visibility: 'workspace' },
        caller
      )
    ).id as string);
  const { turn } = ok(
    await core.call(
      'task.start',
      { workspaceId, threadId, input: words, agentId, ...extra },
      caller
    )
  );
  return { workspaceId, threadId, turnId: turn.id as string };
}

function worktreePathOf(turn: WorkerTurn): string {
  const slots = turn.package.extensions.openkit.sessionWorkspace.layout.slots as readonly {
    readonly kind: string;
    readonly path: string;
  }[];
  const slot = slots.find((entry) => entry.kind === 'worktree');
  if (!slot) throw new Error('WorkerTurn has no worktree slot');
  return slot.path;
}

async function isStoredUnder(core: Core, bytes: Buffer): Promise<boolean> {
  return snapshotDataRoot(core).files.some((file) => file.bytes.includes(bytes));
}

async function publishSandboxAgentSecrets(
  core: Core,
  workspaceId: string,
  administrator: Person,
  agentIds: readonly string[],
  declarations: readonly object[],
  credentialBindings: readonly object[]
): Promise<void> {
  for (const agentId of agentIds) {
    const agentKey = {
      scopeKind: 'server' as const,
      ownerId: 'server',
      kind: 'agent',
      instanceId: agentId,
    };
    const currentAgent = await readStandingConfig(core, administrator.session, agentKey);
    await applyStandingConfig(
      core,
      administrator.session,
      agentKey,
      {
        ...currentAgent.document,
        sandbox: {
          ...(currentAgent.document.sandbox ?? {}),
          credentialDeclarations: declarations,
        },
      },
      currentAgent,
      `Configure ${agentId} credential declarations for shared-sandbox-runtime test`
    );
  }
  const wsKey = {
    scopeKind: 'workspace' as const,
    ownerId: workspaceId,
    kind: 'workspace.settings',
    instanceId: 'default',
  };
  const currentWs = await readStandingConfig(core, administrator.session, wsKey);
  const wsDoc = currentWs.document ?? { schemaVersion: 2 };
  await applyStandingConfig(
    core,
    administrator.session,
    wsKey,
    {
      ...wsDoc,
      agents: agentIds.map((agentId) => ({ agentId, credentialBindings })),
    },
    currentWs,
    'Configure Workspace Agent credential bindings for shared-sandbox-runtime test'
  );
}

function readSandboxMaxActiveTurns(dataRoot: string, sandboxId: string): number | null {
  const nh = new Database(serverStoragePath(dataRoot, 'nanohost'), { readonly: true });
  try {
    const row = nh
      .prepare(
        `SELECT max_active_turns AS maxActiveTurns FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?`
      )
      .get(sandboxId) as { readonly maxActiveTurns: number } | undefined;
    return row?.maxActiveTurns ?? null;
  } finally {
    nh.close();
  }
}

async function storeApprovedSecretGrant(
  from: WorkerSeed,
  material: string,
  injectionPath: 'runtime-token' | 'external-handle'
): Promise<{ readonly referenceId: string; readonly grantId: string }> {
  const { dataRoot, workspaceId, owner, administrator } = from.team;
  const core = await startCore({ dataRoot, mode: 'server', identified: true });
  try {
    const { referenceId } = ok(
      await core.call(
        'vault.secret-create',
        { workspaceId, secretKind: 'credential', material },
        administrator.session
      )
    ) as { readonly referenceId: string };
    const { id: threadId } = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: `Grant ${injectionPath}`, visibility: 'workspace' },
        owner.session
      )
    ) as { readonly id: string };
    const requestId = randomUUID();
    const { approvalRequestId, raisingTurnId } = ok(
      await core.call(
        'vault.grant-request',
        {
          workspaceId,
          threadId,
          requestId,
          terms: {
            referenceId,
            ownerScope: 'workspace',
            lifetime: 'workspace',
            injectionPath,
          },
        },
        owner.session,
        requestId
      )
    ) as { readonly approvalRequestId: string; readonly raisingTurnId: string };
    const decisionId = randomUUID();
    ok(
      await core.call(
        'approval.respond',
        {
          workspaceId,
          threadId,
          turnId: raisingTurnId,
          approvalRequestId,
          requestId: decisionId,
          decision: 'granted',
        },
        administrator.session,
        decisionId
      )
    );
    const { grantId } = ok(
      await core.call(
        'vault.grant-issue',
        { workspaceId, threadId, approvalRequestId },
        administrator.session
      )
    ) as { readonly grantId: string };
    return { referenceId, grantId };
  } finally {
    await core.stop();
  }
}

async function askCredentialHelper(turn: WorkerTurn, declarationId: string, request: object) {
  const { status, text } = await turn.control('credential-helper', {
    lineage: turn.lineage,
    declarationId,
    request,
  });
  return { status, body: JSON.parse(text) as Record<string, unknown> };
}

function readSandboxDrainState(dataRoot: string, sandboxId: string): string | null {
  const nh = new Database(serverStoragePath(dataRoot, 'nanohost'), { readonly: true });
  try {
    const row = nh
      .prepare(
        `SELECT drain_state AS drainState FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?`
      )
      .get(sandboxId) as { readonly drainState: string } | undefined;
    return row?.drainState ?? null;
  } finally {
    nh.close();
  }
}

function readSandboxStop(
  dataRoot: string,
  sandboxId: string
): { readonly lifecycleState: string; readonly stopRequestId: string | null } | undefined {
  const nh = new Database(serverStoragePath(dataRoot, 'nanohost'), { readonly: true });
  try {
    return nh
      .prepare(
        `SELECT lifecycle_state AS lifecycleState, stop_request_id AS stopRequestId
         FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?`
      )
      .get(sandboxId) as
      | { readonly lifecycleState: string; readonly stopRequestId: string | null }
      | undefined;
  } finally {
    nh.close();
  }
}

function backdateDrainCutoff(dataRoot: string, sandboxId: string): void {
  const nh = new Database(serverStoragePath(dataRoot, 'nanohost'));
  try {
    const key = `sbx-drain:${sandboxId}`;
    const row = nh
      .prepare(
        `SELECT intent_json AS intentJson FROM lifecycle_original_commits WHERE original_key = ?`
      )
      .get(key) as { readonly intentJson: string } | undefined;
    if (!row) {
      throw new Error(`Expected durable drain commit ${key} in nanohost.sqlite`);
    }
    const parsed = JSON.parse(row.intentJson) as {
      admittedParticipants?: Array<{ deadlineAt: string | null }>;
      missingDeadlineDecision?: { fallbackAt: string; reason: string };
    };
    const past = '2020-01-01T00:00:00.000Z';
    if (Array.isArray(parsed.admittedParticipants)) {
      for (const participant of parsed.admittedParticipants) {
        participant.deadlineAt = past;
      }
    }
    if (parsed.missingDeadlineDecision) {
      parsed.missingDeadlineDecision.fallbackAt = past;
    }
    const updatedJson = JSON.stringify(parsed);
    nh.prepare(
      `UPDATE lifecycle_original_commits
       SET intent_json = ?, receipt_digest = ?
       WHERE original_key = ?`
    ).run(updatedJson, sha256Hex(updatedJson), key);
    nh.pragma('wal_checkpoint(TRUNCATE)');
  } finally {
    nh.close();
  }
}

async function openMultiHarnessWorkers(
  from: WorkerSeed,
  author?: (dataRoot: string) => Promise<void>,
  capacity: 1 | 2 = 1
): Promise<{ core: Core; host: OutsideHost }> {
  const { core, host } = await openWorkers(from, author);
  await host.disconnect();
  host.capacity = capacity;
  host.report = MULTI_HARNESS_REPORT;
  await host.connect();
  return { core, host };
}

function makeControlledWorker(host: OutsideHost) {
  const gates = new Map<
    string,
    {
      readonly end: (status: 'completed' | 'cancelled') => void;
      readonly promise: Promise<'completed' | 'cancelled'>;
    }
  >();
  const ensureGate = (turnId: string) => {
    let gate = gates.get(turnId);
    if (!gate) {
      let resolveFn!: (status: 'completed' | 'cancelled') => void;
      const promise = new Promise<'completed' | 'cancelled'>((resolve) => {
        resolveFn = resolve;
      });
      gate = { end: resolveFn, promise };
      gates.set(turnId, gate);
    }
    return gate;
  };
  const previousAnswer = host.answer;
  host.answer = async (command, ordinary) => {
    if (command.operation === 'turn.interrupt') {
      const turnId = String(command.body.turnId ?? '');
      if (turnId) ensureGate(turnId).end('cancelled');
    }
    return previousAnswer(command, ordinary);
  };
  const archives = new Map<string, Buffer>();
  host.worker = async (turn) => {
    await turn.start();
    const archive = archives.get(turn.lineage.turnId);
    if (archive) host.leave(turn, archive);
    const outcome = await ensureGate(turn.lineage.turnId).promise;
    if (outcome === 'cancelled') {
      accepted(await turn.finish(CANCELLED));
    } else {
      turn.say(`Finished ${turn.lineage.turnId}.`);
      accepted(await turn.finish(COMPLETED));
    }
  };
  return {
    setArchive: (turnId: string, bytes: Buffer) => void archives.set(turnId, bytes),
    finish: (turnId: string) => ensureGate(turnId).end('completed'),
    cancel: (turnId: string) => ensureGate(turnId).end('cancelled'),
  };
}

describe('shared-Sandbox runtime end-to-end contract', () => {
  it('runs codex and pi concurrently in one Sandbox on a 1-slot Host, serves authorized peer tools, isolates per-Worker stop and file collection, and leaves 0 open Sandboxes', async () => {
    // A-SBX-15, A-SBX-19, A-SBX-21, A-SBX-23, A-SBX-50, A-SBX-51
    const { workspaceId, owner, member } = seed.team;
    const { core, host } = await openMultiHarnessWorkers(seed, undefined, 1);
    const ctrl = makeControlledWorker(host);

    // Seed a private Thread owned by `member` in the same Workspace to prove peer tools omit it completely.
    const privateThreadId = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Member Private Secret Thread', visibility: 'private' },
        member.session
      )
    ).id as string;

    const taskA = await startAgentTask(
      core,
      workspaceId,
      owner.session,
      WORKER_AGENT,
      'Alpha Codex prompt'
    );
    const turnA = await workerTurn(host, taskA);

    const taskB = await startAgentTask(
      core,
      workspaceId,
      owner.session,
      PI_AGENT,
      'Beta Pi prompt'
    );
    const turnB = await workerTurn(host, taskB);

    // 1. Both Workers share ONE Sandbox incarnation on a 1-slot Host with separate identities,
    //    Harness instances, worktree slots, and tokens.
    expect(turnA.place.spec.sandboxId).toBe(turnB.place.spec.sandboxId);
    expect(turnA.lineage.launchId).not.toBe(turnB.lineage.launchId);
    expect(worktreePathOf(turnA)).not.toBe(worktreePathOf(turnB));
    expect(turnA.capabilityToken).not.toBe(turnB.capabilityToken);
    expect(await countOpenSandboxes(core, seed)).toBe(1);

    const openCommands = host.commands.filter((cmd) => cmd.operation === 'session.open');
    expect(openCommands).toHaveLength(2);
    expect(new Set(openCommands.map((cmd) => cmd.harnessInstanceId)).size).toBe(2);
    expect(new Set(openCommands.map((cmd) => String(cmd.body.adapterId)))).toEqual(
      new Set(['codex', 'pi'])
    );

    // 2. Peer tools show authorized co-resident peer via opaque Turn-scoped handle and never leak private Threads.
    const peerList = (await useTool(turnA, 'work_peer_list', {})) as {
      readonly peers: readonly {
        readonly handle: string;
        readonly agentId: string;
        readonly runtime: string;
        readonly activeTurn: boolean;
      }[];
    };
    expect(peerList.peers).toHaveLength(1);
    expect(peerList.peers[0]).toMatchObject({
      agentId: PI_AGENT,
      runtime: 'pi',
      activeTurn: true,
    });
    expect(JSON.stringify(peerList)).not.toContain('Member Private Secret Thread');
    expect(JSON.stringify(peerList)).not.toContain(privateThreadId);

    const peerRead = (await useTool(turnA, 'work_peer_read', {
      handle: peerList.peers[0]!.handle,
      limit: 5,
    })) as {
      readonly items: readonly { readonly text?: string }[];
    };
    expect(peerRead.items.some((item) => item.text === 'Beta Pi prompt')).toBe(true);

    // Forged peer handle returns 404 not_found (isError true in MCP envelope).
    const forged = await turnA.tool('openkit-work', 'work_peer_read', {
      handle: 'peer_forged_handle_1225',
    });
    accepted(forged);
    expect(JSON.parse(forged.text).result.isError).toBe(true);

    // 3. Each Worker leaves distinct files in its own directory; stopping ONLY Worker A collects A's
    //    files and closes ONLY Worker A (J1 -> J2) while Worker B runs completely undisturbed!
    const archiveA = Buffer.from('OPENKIT_ARCHIVE_V1\nfile:alpha.txt\ncontent:from-codex-A-1225\n');
    const archiveB = Buffer.from('OPENKIT_ARCHIVE_V1\nfile:beta.txt\ncontent:from-pi-B-1225\n');
    host.leave(turnA, archiveA);
    host.leave(turnB, archiveB);

    ok(await core.call('turn.interrupt', { ...taskA }, owner.session));
    const endedA = await endOfTask(core, host, taskA, owner);
    expect(endedA.status).toBe('interrupted');

    // Wait for Worker A's exact session.close and file collection while Worker B is STILL RUNNING.
    await expect
      .poll(
        () =>
          host.commands.some(
            (cmd) =>
              cmd.operation === 'session.close' &&
              String(cmd.body.launchId) === turnA.lineage.launchId
          ),
        PATIENCE
      )
      .toBe(true);
    expect(await isStoredUnder(core, archiveA)).toBe(true);
    expect((await readTask(core, taskB, owner)).status).toBe('running');
    expect(await countOpenSandboxes(core, seed)).toBe(1);

    // Worker B's mediated inference still succeeds after Worker A disposed!
    const inferB = await turnB.infer('Confirm sibling B is alive.');
    expect(inferB.status, inferB.text).toBe(200);

    // 4. Worker B finishes cleanly -> B's files collected, Sandbox stops cleanly (0 open Sandboxes).
    ctrl.finish(taskB.turnId);
    const endedB = await endOfTask(core, host, taskB, owner);
    expect(endedB.status).toBe('completed');
    expect(await isStoredUnder(core, archiveB)).toBe(true);
    await expect.poll(() => countOpenSandboxes(core, seed), PATIENCE).toBe(0);
    expect(host.failure).toBeUndefined();
  }, 180_000);

  it('enforces sharing boundaries on real Core: Session vs Access Token, different people, and maxActiveTurnsPerSandbox = 1 each get separate Sandboxes', async () => {
    // A-SBX-16, A-SBX-18, A-SBX-26, shared-sandbox-same-person-1225
    const { workspaceId, administrator, owner, member } = seed.team;

    // (a) Interactive session vs Access Token of the SAME owner -> 2 separate Sandboxes.
    // (b) Different people (`owner` vs `member`) -> 2 separate Sandboxes.
    {
      const { core, host } = await openMultiHarnessWorkers(seed, undefined, 2);
      const ctrl = makeControlledWorker(host);
      const issued = ok(
        await core.call(
          'token.create',
          {
            scope: 'workspace',
            workspaceIds: [workspaceId],
            ownerUserId: owner.userId,
            expiresAt: '2999-01-01T00:00:00.000Z',
          },
          administrator.session
        )
      ) as { readonly token: string };
      const ownerTokenCaller = { authorization: `Bearer ${issued.token}` };

      const taskSession = await startAgentTask(core, workspaceId, owner.session, WORKER_AGENT);
      const turnSession = await workerTurn(host, taskSession);
      const taskToken = await startAgentTask(core, workspaceId, ownerTokenCaller, WORKER_AGENT);
      const turnToken = await workerTurn(host, taskToken);
      expect(turnToken.place.spec.sandboxId).not.toBe(turnSession.place.spec.sandboxId);

      ctrl.finish(taskToken.turnId);
      expect((await endOfTask(core, host, taskToken, owner)).status).toBe('completed');
      await expect.poll(() => countOpenSandboxes(core, seed), PATIENCE).toBe(1);

      // Different person (`member`) in the same Workspace gets a separate Sandbox.
      const taskMember = await startAgentTask(core, workspaceId, member.session, WORKER_AGENT);
      const turnMember = await workerTurn(host, taskMember);
      expect(turnMember.place.spec.sandboxId).not.toBe(turnSession.place.spec.sandboxId);

      ctrl.finish(taskSession.turnId);
      ctrl.finish(taskMember.turnId);
      expect((await endOfTask(core, host, taskSession, owner)).status).toBe('completed');
      expect((await endOfTask(core, host, taskMember, member)).status).toBe('completed');
      await expect.poll(() => countOpenSandboxes(core, seed), PATIENCE).toBe(0);
      await host.disconnect();
      await core.stop();
    }

    // (c) maxActiveTurnsPerSandbox = 1 uses the exact same code path and puts same-person same-Workspace
    //     Turns into 2 separate Sandboxes.
    {
      const { core, host } = await openMultiHarnessWorkers(seed, undefined, 2);
      await applyOneWorkerPerSandbox(core, administrator);
      const ctrl = makeControlledWorker(host);
      const t1 = await startAgentTask(core, workspaceId, owner.session, WORKER_AGENT);
      const w1 = await workerTurn(host, t1);
      const t2 = await startAgentTask(core, workspaceId, owner.session, PI_AGENT);
      const w2 = await workerTurn(host, t2);
      expect(w1.place.spec.sandboxId).not.toBe(w2.place.spec.sandboxId);
      ctrl.finish(t1.turnId);
      ctrl.finish(t2.turnId);
      expect((await endOfTask(core, host, t1, owner)).status).toBe('completed');
      expect((await endOfTask(core, host, t2, owner)).status).toBe('completed');
      await expect.poll(() => countOpenSandboxes(core, seed), PATIENCE).toBe(0);
      await host.disconnect();
      await core.stop();
    }
  }, 240_000);

  it('refuses 403 with neutral message, fences durably, and stops all siblings when mid-Turn Policy breaks sharing parity', async () => {
    // A-SBX-29, A-SBX-44
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openMultiHarnessWorkers(seed, undefined, 2);
    makeControlledWorker(host);

    const taskA = await startAgentTask(core, workspaceId, owner.session, WORKER_AGENT);
    const turnA = await workerTurn(host, taskA);
    const taskB = await startAgentTask(core, workspaceId, owner.session, PI_AGENT);
    const turnB = await workerTurn(host, taskB);
    expect(turnA.place.spec.sandboxId).toBe(turnB.place.spec.sandboxId);

    // Narrow Thread A's Policy so ONLY `agent_codex_host` (and NOT `agent_pi`) may read Thread A.
    // This breaks bidirectional peer-read parity for the shared Sandbox!
    await restrictThread(core, workspaceId, owner, {
      target: taskA.threadId,
      readers: [owner],
      actions: ['thread.read', 'workspace.write'],
      agent: { agentId: WORKER_AGENT, actions: ['thread.read', 'workspace.write'] },
    });

    // Next mediated Worker-token call returns 403 with a neutral message leaking zero neighbour IDs.
    const refusedTool = await turnB.tool('openkit-work', 'work_peer_list', {});
    expect(refusedTool.status, refusedTool.text).toBe(403);
    expect(refusedTool.text).toContain('shared_sandbox_access_changed');
    expect(refusedTool.text).not.toContain(taskA.threadId);
    expect(refusedTool.text).not.toContain(WORKER_AGENT);

    // Inference on the sibling's token is also refused 403 once the shared Sandbox is fenced.
    const refusedInfer = await turnA.infer('Try calling inference after parity broke.');
    expect(refusedInfer.status, refusedInfer.text).toBe(403);
    expect(refusedInfer.text).not.toContain(taskB.threadId);
    expect(refusedInfer.text).not.toContain(PI_AGENT);

    // Both siblings are interrupted and the whole Sandbox stops cleanly (final-status/result stayed open!).
    const endedA = await endOfTask(core, host, taskA, owner);
    const endedB = await endOfTask(core, host, taskB, owner);
    expect(endedA.status).toBe('interrupted');
    expect(endedB.status).toBe('interrupted');
    await expect.poll(() => countOpenSandboxes(core, seed), PATIENCE).toBe(0);
    expect(host.failure).toBeUndefined();
  }, 180_000);

  it('isolates runtime-file, runtime-env, and runtime-token secrets in both directions including across restart, keeps live binding-replace working, and lets SSH agent share while ending access on Worker exit', async () => {
    // A-VLT-21, A-SBX-46: value-bearing secret isolation and SSH agent sharing witness
    const { workspaceId, administrator, owner } = seed.team;

    // Helper: configures WORKER_AGENT (codex) with one declared secret while PI_AGENT remains plain,
    // and verifies BOTH directions (plain resident + secret joiner, secret resident + plain joiner),
    // persisted max_active_turns = 1, and restart isolation.
    const verifyValueSecretIsolation = async (opts: {
      readonly kind: 'runtime-file' | 'runtime-env' | 'runtime-token';
      readonly declaration: Record<string, unknown>;
      readonly requirementId: string;
      readonly seedGrant: (secretSeed: WorkerSeed) => Promise<{
        readonly referenceId: string;
        readonly grantId: string;
      }>;
      readonly afterBothStarted?: (ctx: {
        readonly core: Core;
        readonly secretSeed: WorkerSeed;
        readonly secretTurn: WorkerTurn;
        readonly secretTask: WorkerTask;
        readonly plainTask: WorkerTask;
        readonly referenceId: string;
      }) => Promise<void>;
    }) => {
      const secretRoot = await copyRoot(seed.team.dataRoot);
      const secretSeed: WorkerSeed = {
        ...seed,
        team: { ...seed.team, dataRoot: secretRoot },
      };
      const { referenceId, grantId } = await opts.seedGrant(secretSeed);
      const { core, host } = await openMultiHarnessWorkers(secretSeed, undefined, 2);
      await publishSandboxAgentSecrets(
        core,
        workspaceId,
        administrator,
        [WORKER_AGENT],
        [opts.declaration],
        [{ requirementId: opts.requirementId, vaultGrantId: grantId }]
      );
      const ctrl = makeControlledWorker(host);

      // Direction 1: Plain Worker resident first -> value-secret Worker joins NOBODY (own Sandbox)!
      const plainFirstTask = await startAgentTask(core, workspaceId, owner.session, PI_AGENT);
      const plainFirstTurn = await workerTurn(host, plainFirstTask);
      const secretSecondTask = await startAgentTask(core, workspaceId, owner.session, WORKER_AGENT);
      const secretSecondTurn = await workerTurn(host, secretSecondTask);
      expect(secretSecondTurn.place.spec.sandboxId).not.toBe(plainFirstTurn.place.spec.sandboxId);
      expect(
        readSandboxMaxActiveTurns(core.dataRoot, String(secretSecondTurn.place.spec.sandboxId))
      ).toBe(1);

      if (opts.afterBothStarted) {
        await opts.afterBothStarted({
          core,
          secretSeed,
          secretTurn: secretSecondTurn,
          secretTask: secretSecondTask,
          plainTask: plainFirstTask,
          referenceId,
        });
      }

      // Finish plainFirst while secretSecond stays resident, then start a second plain Worker:
      // Direction 2: value-secret Worker resident -> plain Worker CANNOT join it (own Sandbox)!
      ctrl.finish(plainFirstTask.turnId);
      expect((await endOfTask(core, host, plainFirstTask, owner)).status).toBe('completed');
      await expect.poll(() => countOpenSandboxes(core, secretSeed), PATIENCE).toBe(1);

      const plainThirdTask = await startAgentTask(core, workspaceId, owner.session, PI_AGENT);
      const plainThirdTurn = await workerTurn(host, plainThirdTask);
      expect(plainThirdTurn.place.spec.sandboxId).not.toBe(secretSecondTurn.place.spec.sandboxId);

      // Finish plainThird cleanly, then stop Core while secretSecond's Sandbox is still open and
      // verify that persisted max_active_turns = 1 survives Core restart before cleanup completes.
      ctrl.finish(plainThirdTask.turnId);
      expect((await endOfTask(core, host, plainThirdTask, owner)).status).toBe('completed');
      await expect.poll(() => countOpenSandboxes(core, secretSeed), PATIENCE).toBe(1);

      const secretSbxId = String(secretSecondTurn.place.spec.sandboxId);
      await host.disconnect();
      await core.stop();

      // Restart Core: the persisted secret Sandbox retains maxActiveTurns = 1 and is stopped cleanly,
      // and a newly launched secret Worker after restart still gets maxActiveTurns = 1 in both directions.
      const restarted = await startCore({
        dataRoot: core.dataRoot,
        mode: 'server',
        identified: true,
      });
      const openBeforeReconnect = await listOpenExecutionSandboxesOffMain(restarted.dataRoot);
      const persistedSecret = openBeforeReconnect.find((s) => s.sandboxRuntimeId === secretSbxId);
      if (persistedSecret) {
        expect(persistedSecret.maxActiveTurns).toBe(1);
      }
      const ctrlAfter = makeControlledWorker(host);
      await host.connect();
      await expect.poll(() => countOpenSandboxes(restarted, secretSeed), PATIENCE).toBe(0);

      const postRestartSecretTask = await startAgentTask(
        restarted,
        workspaceId,
        owner.session,
        WORKER_AGENT
      );
      const postRestartSecretTurn = await workerTurn(host, postRestartSecretTask);
      const postRestartPlainTask = await startAgentTask(
        restarted,
        workspaceId,
        owner.session,
        PI_AGENT
      );
      const postRestartPlainTurn = await workerTurn(host, postRestartPlainTask);
      expect(postRestartPlainTurn.place.spec.sandboxId).not.toBe(
        postRestartSecretTurn.place.spec.sandboxId
      );
      expect(
        readSandboxMaxActiveTurns(
          restarted.dataRoot,
          String(postRestartSecretTurn.place.spec.sandboxId)
        )
      ).toBe(1);

      ctrlAfter.finish(postRestartSecretTask.turnId);
      ctrlAfter.finish(postRestartPlainTask.turnId);
      expect((await endOfTask(restarted, host, postRestartSecretTask, owner)).status).toBe(
        'completed'
      );
      expect((await endOfTask(restarted, host, postRestartPlainTask, owner)).status).toBe(
        'completed'
      );
      await expect.poll(() => countOpenSandboxes(restarted, secretSeed), PATIENCE).toBe(0);
      await host.disconnect();
      await restarted.stop();
    };

    // (a) runtime-file: isolated in both directions + restart + live vault.binding-replace works!
    await verifyValueSecretIsolation({
      kind: 'runtime-file',
      requirementId: 'github-token',
      declaration: {
        id: 'github-environment',
        requirementId: 'github-token',
        required: true,
        visibility: 'runtime-file',
        targetPath: SECRET_FILE,
        purpose: 'Isolated runtime-file secret.',
      },
      seedGrant: async (secretSeed) => {
        const stored: StoredSecret = await storeSecret(
          secretSeed,
          'runtime-file-secret-v1-s8-1225',
          'runtime-file'
        );
        return { referenceId: stored.referenceId, grantId: stored.grantId };
      },
      afterBothStarted: async ({ core, secretTurn, secretTask, plainTask, referenceId }) => {
        ok(
          await core.call(
            'vault.secret-rotate',
            {
              workspaceId,
              referenceId,
              material: 'runtime-file-secret-v2-s8-1225',
            },
            administrator.session,
            randomUUID()
          )
        );
        const uses = ok(await core.call('vault.use-list', { workspaceId }, administrator.session))
          .vaultUseRecords as readonly {
          useId: string;
          launchId: string | null;
          vaultReferenceId: string;
          outcome: string;
        }[];
        const use = uses.find(
          (row) =>
            row.launchId === secretTurn.lineage.launchId &&
            row.vaultReferenceId === referenceId &&
            row.outcome === 'succeeded'
        );
        expect(use).toBeDefined();
        const replaceRequestId = randomUUID();
        ok(
          await core.call(
            'vault.binding-replace',
            {
              workspaceId,
              bindingThreadId: secretTask.threadId,
              useId: use!.useId,
              materialVersion: 2,
              requestId: replaceRequestId,
            },
            administrator.session,
            replaceRequestId
          )
        );
        expect(secretTurn.place.secretFiles.get(SECRET_FILE)).toBe(
          'runtime-file-secret-v2-s8-1225'
        );
        expect((await readTask(core, secretTask, owner)).status).toBe('running');
        expect((await readTask(core, plainTask, owner)).status).toBe('running');
      },
    });

    // (b) runtime-env: isolated in both directions + across Core restart!
    await verifyValueSecretIsolation({
      kind: 'runtime-env',
      requirementId: 'github-token',
      declaration: {
        id: 'github-environment',
        requirementId: 'github-token',
        required: true,
        visibility: 'runtime-env',
        targetEnvVarName: 'GH_TOKEN',
        purpose: 'Isolated runtime-env secret.',
      },
      seedGrant: async (secretSeed) => {
        const stored: StoredSecret = await storeSecret(
          secretSeed,
          'runtime-env-secret-s8-1225',
          'runtime-env'
        );
        return { referenceId: stored.referenceId, grantId: stored.grantId };
      },
    });

    // (c) runtime-token (Git credential program — isolated in both directions WITHOUT any request!):
    await verifyValueSecretIsolation({
      kind: 'runtime-token',
      requirementId: 'git-cred',
      declaration: {
        id: 'git',
        requirementId: 'git-cred',
        required: true,
        visibility: 'runtime-token',
        consumer: 'credential-helper',
        helper: { protocol: 'git', scheme: 'https', host: 'git.example.test' },
        purpose: 'Isolated credential-program secret.',
      },
      seedGrant: (secretSeed) =>
        storeApprovedSecretGrant(
          secretSeed,
          JSON.stringify({ username: 'builder', password: 'cred-helper-value-s8-1225' }),
          'runtime-token'
        ),
    });

    // (d) SSH agent (`external-handle`): two Workers declaring the same SSH agent grant SHARE ONE
    //     Sandbox, both can sign challenges, and after Worker A finishes nobody can sign through A's
    //     SSH agent / token while Worker B continues signing undisturbed!
    {
      const sshRoot = await copyRoot(seed.team.dataRoot);
      const sshSeed: WorkerSeed = {
        ...seed,
        team: { ...seed.team, dataRoot: sshRoot },
      };
      const sshKey = generateKeyPairSync('ed25519');
      const privatePem = sshKey.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
      const { grantId } = await storeApprovedSecretGrant(sshSeed, privatePem, 'external-handle');
      const sshDecl = {
        id: 'ssh',
        requirementId: 'ssh-key',
        required: true,
        visibility: 'external-handle',
        consumer: 'ssh-agent',
        purpose: 'Shared mediated SSH agent key.',
      };
      const { core, host } = await openMultiHarnessWorkers(sshSeed, undefined, 1);
      await publishSandboxAgentSecrets(
        core,
        workspaceId,
        administrator,
        [WORKER_AGENT, PI_AGENT],
        [sshDecl],
        [{ requirementId: 'ssh-key', vaultGrantId: grantId }]
      );
      const ctrl = makeControlledWorker(host);

      const taskA = await startAgentTask(core, workspaceId, owner.session, WORKER_AGENT);
      const turnA = await workerTurn(host, taskA);
      const taskB = await startAgentTask(core, workspaceId, owner.session, PI_AGENT);
      const turnB = await workerTurn(host, taskB);
      expect(turnA.place.spec.sandboxId).toBe(turnB.place.spec.sandboxId);

      // Both Workers sign with the mediated SSH key while running.
      const challenge = Buffer.from('shared-sandbox-ssh-challenge-1225');
      const listA = await askCredentialHelper(turnA, 'ssh', {
        protocol: 'ssh-agent',
        operation: 'identities',
      });
      expect(listA.status).toBe(200);
      const keyBlobA = (listA.body.identities as readonly { readonly keyBlob: string }[])[0]!
        .keyBlob;
      const signA = await askCredentialHelper(turnA, 'ssh', {
        protocol: 'ssh-agent',
        operation: 'sign',
        flags: 0,
        keyBlob: keyBlobA,
        data: challenge.toString('base64'),
      });
      expect(signA.status).toBe(200);
      expect(
        verify(
          null,
          challenge,
          createPublicKey(sshKey.privateKey),
          Buffer.from(String(signA.body.signature), 'base64').subarray(-64)
        )
      ).toBe(true);

      // Finish Worker A while Worker B keeps running in the shared Sandbox.
      ctrl.finish(taskA.turnId);
      expect((await endOfTask(core, host, taskA, owner)).status).toBe('completed');
      await expect
        .poll(async () => {
          const open = await listOpenExecutionSandboxesOffMain(core.dataRoot);
          return open[0]?.participants.filter((p) => p.state === 'disposed').length ?? 0;
        }, PATIENCE)
        .toBe(1);

      // After Worker A ended, nobody in the Sandbox can list or sign through Worker A's token!
      const refusedListA = await askCredentialHelper(turnA, 'ssh', {
        protocol: 'ssh-agent',
        operation: 'identities',
      });
      expect(refusedListA).toEqual({
        status: 403,
        body: { code: 'credential_helper_unavailable', message: 'Credential unavailable.' },
      });
      const refusedSignA = await askCredentialHelper(turnA, 'ssh', {
        protocol: 'ssh-agent',
        operation: 'sign',
        flags: 0,
        keyBlob: keyBlobA,
        data: challenge.toString('base64'),
      });
      expect(refusedSignA).toEqual({
        status: 403,
        body: { code: 'credential_helper_unavailable', message: 'Credential unavailable.' },
      });

      // Sibling Worker B continues signing and running undisturbed!
      const signB = await askCredentialHelper(turnB, 'ssh', {
        protocol: 'ssh-agent',
        operation: 'sign',
        flags: 0,
        keyBlob: keyBlobA,
        data: challenge.toString('base64'),
      });
      expect(signB.status).toBe(200);
      expect(
        verify(
          null,
          challenge,
          createPublicKey(sshKey.privateKey),
          Buffer.from(String(signB.body.signature), 'base64').subarray(-64)
        )
      ).toBe(true);
      expect((await turnB.infer('Sibling B still works with SSH agent.')).status).toBe(200);

      ctrl.finish(taskB.turnId);
      expect((await endOfTask(core, host, taskB, owner)).status).toBe('completed');
      await expect.poll(() => countOpenSandboxes(core, sshSeed), PATIENCE).toBe(0);
      await host.disconnect();
      await core.stop();
    }
  }, 420_000);

  it('keeps healthy siblings passing while one of three Workers ends normally or unproved and compares the lone survivor against an unproved closing neighbour', async () => {
    // A-SBX-21, A-SBX-29, A-SBX-34..36
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openMultiHarnessWorkers(seed, undefined, 1);
    const ctrl = makeControlledWorker(host);

    const taskA = await startAgentTask(core, workspaceId, owner.session, WORKER_AGENT);
    const turnA = await workerTurn(host, taskA);
    const taskB = await startAgentTask(core, workspaceId, owner.session, PI_AGENT);
    const turnB = await workerTurn(host, taskB);
    const taskC = await startAgentTask(core, workspaceId, owner.session, WORKER_AGENT);
    const turnC = await workerTurn(host, taskC);
    expect(turnA.place.spec.sandboxId).toBe(turnB.place.spec.sandboxId);
    expect(turnA.place.spec.sandboxId).toBe(turnC.place.spec.sandboxId);

    // 1. Gate Worker A's normal `session.close` so A's stored row remains open while A is closing:
    //    healthy siblings B and C MUST continue getting 200 (zero 503 stored-participants-mismatch)!
    let closeASeen!: () => void;
    const closeASeenPromise = new Promise<void>((resolve) => {
      closeASeen = resolve;
    });
    let releaseCloseA!: () => void;
    const closeAGate = new Promise<void>((resolve) => {
      releaseCloseA = resolve;
    });
    let unprovedCloseB = false;
    const prevAnswer = host.answer;
    host.answer = async (command, ordinary) => {
      if (
        command.operation === 'session.close' &&
        String(command.body.launchId) === turnA.lineage.launchId
      ) {
        closeASeen();
        await closeAGate;
        return ordinary();
      }
      if (
        unprovedCloseB &&
        command.operation === 'session.close' &&
        String(command.body.launchId) === turnB.lineage.launchId
      ) {
        return {
          disposition: 'succeeded',
          body: { state: 'closed', childState: 'unknown', privateState: 'absent' },
        };
      }
      return prevAnswer(command, ordinary);
    };

    ctrl.finish(taskA.turnId);
    await closeASeenPromise;

    const inferBWhileAClosing = await turnB.infer('B calls while A session.close is in flight.');
    expect(inferBWhileAClosing.status, inferBWhileAClosing.text).toBe(200);
    const inferCWhileAClosing = await turnC.infer('C calls while A session.close is in flight.');
    expect(inferCWhileAClosing.status, inferCWhileAClosing.text).toBe(200);

    releaseCloseA();
    expect((await endOfTask(core, host, taskA, owner)).status).toBe('completed');
    await expect
      .poll(async () => {
        const open = await listOpenExecutionSandboxesOffMain(core.dataRoot);
        return open[0]?.participants.filter((p) => p.state === 'disposed').length ?? 0;
      }, PATIENCE)
      .toBe(1);

    expect((await turnB.infer('B calls after A disposed.')).status).toBe(200);
    expect((await turnC.infer('C calls after A disposed.')).status).toBe(200);

    // 2. Make Worker B's `session.close` return unproved -> Sandbox enters Draining, B's row stays
    //    `closing`, C is now the SOLE active Worker in the Sandbox.
    unprovedCloseB = true;
    ok(await core.call('turn.interrupt', { ...taskB }, owner.session));
    expect((await endOfTask(core, host, taskB, owner)).status).toBe('interrupted');
    await expect
      .poll(
        () => readSandboxDrainState(core.dataRoot, String(turnA.place.spec.sandboxId)),
        PATIENCE
      )
      .toBe('draining');

    // Lone surviving active Worker C STILL succeeds (200) while unproved B stays `closing`!
    const inferCWhileBClosing = await turnC.infer('C calls while unproved B stays closing.');
    expect(inferCWhileBClosing.status, inferCWhileBClosing.text).toBe(200);

    // 3. Narrow Thread B's Policy so B (agent_pi) can read Thread B while C (agent_codex_host)
    //    cannot: lone surviving C MUST NOT take a 1-Worker fast path while unproved B may still
    //    run — C's call MUST be refused 403 and stop the whole Sandbox!
    await restrictThread(core, workspaceId, owner, {
      target: taskB.threadId,
      readers: [owner],
      actions: ['thread.read', 'workspace.write'],
      agent: { agentId: PI_AGENT, actions: ['thread.read', 'workspace.write'] },
    });

    const refusedC = await turnC.infer('C must be compared against unproved closing B.');
    expect(refusedC.status, refusedC.text).toBe(403);
    expect(refusedC.text).not.toContain(SHARED_SANDBOX_PARITY_UNAVAILABLE_MESSAGE);
    {
      const nh = new Database(serverStoragePath(core.dataRoot, 'nanohost'), { readonly: true });
      try {
        const fenceRow = nh
          .prepare(
            `SELECT intent_json AS intentJson
             FROM lifecycle_original_commits
             WHERE original_key = ? OR original_key = ?`
          )
          .all(
            `sbx-fence:${String(turnA.place.spec.sandboxId)}`,
            `sbx-drain:${String(turnA.place.spec.sandboxId)}`
          ) as readonly { readonly intentJson: string }[];
        const reasons = fenceRow.map(
          (row) => (JSON.parse(row.intentJson) as { readonly reason?: string }).reason
        );
        expect(reasons).toContain('sharing-parity-broken');
      } finally {
        nh.close();
      }
    }

    const endedC = await endOfTask(core, host, taskC, owner);
    expect(endedC.status).toBe('interrupted');
    expect(endedC.error?.message).toBe(SHARED_SANDBOX_ACCESS_CHANGED_MESSAGE);
    await expect.poll(() => countOpenSandboxes(core, seed), PATIENCE).toBe(0);
    expect(host.failure).toBeUndefined();
  }, 240_000);

  it('keeps in-memory fence 403 even if the durable fence write fails and one Worker leaves first', async () => {
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openMultiHarnessWorkers(seed, undefined, 2);
    const ctrl = makeControlledWorker(host);

    const taskA = await startAgentTask(core, workspaceId, owner.session, WORKER_AGENT);
    const turnA = await workerTurn(host, taskA);
    const taskB = await startAgentTask(core, workspaceId, owner.session, PI_AGENT);
    const turnB = await workerTurn(host, taskB);
    expect(turnA.place.spec.sandboxId).toBe(turnB.place.spec.sandboxId);
    const sbxId = String(turnA.place.spec.sandboxId);

    // Block durable `sbx-drain:` / `sbx-fence:` commits to prove the in-memory `live.fenced` latch
    // still refuses every subsequent Worker-token call even when durable fence persistence fails
    // and only one Worker remains open.
    {
      const nh = new Database(serverStoragePath(core.dataRoot, 'nanohost'));
      try {
        nh.exec(`
          CREATE TRIGGER test_block_durable_fence_write
          BEFORE INSERT ON lifecycle_original_commits
          WHEN NEW.original_key = 'sbx-drain:${sbxId}' OR NEW.original_key = 'sbx-fence:${sbxId}'
          BEGIN
            SELECT RAISE(ABORT, 'simulated_durable_fence_write_failure');
          END;
        `);
      } finally {
        nh.close();
      }
    }

    // Hold B's interrupt/close until we verify B's second call AFTER A has already closed!
    let releaseInterruptB!: () => void;
    const interruptBGate = new Promise<void>((resolve) => {
      releaseInterruptB = resolve;
    });
    const prevAnswer = host.answer;
    host.answer = async (command, ordinary) => {
      if (
        command.operation === 'turn.interrupt' &&
        String(command.body.launchId) === turnB.lineage.launchId
      ) {
        await interruptBGate;
        return ordinary();
      }
      return prevAnswer(command, ordinary);
    };

    // Restrict Thread A so parity breaks; B's call MUST return 403 and latch `live.fenced = true`
    // even though the durable fence write failed.
    await restrictThread(core, workspaceId, owner, {
      target: taskA.threadId,
      readers: [owner],
      actions: ['thread.read', 'workspace.write'],
      agent: { agentId: WORKER_AGENT, actions: ['thread.read', 'workspace.write'] },
    });
    const firstRefused = await turnB.infer(
      'First call after parity break with fence write failing.'
    );
    expect(firstRefused.status, firstRefused.text).toBe(403);
    {
      const nh = new Database(serverStoragePath(core.dataRoot, 'nanohost'), { readonly: true });
      try {
        const durableFenceRows = nh
          .prepare(
            `SELECT original_key FROM lifecycle_original_commits
             WHERE original_key = ? OR original_key = ?`
          )
          .all(`sbx-fence:${sbxId}`, `sbx-drain:${sbxId}`);
        expect(durableFenceRows).toHaveLength(0);
      } finally {
        nh.close();
      }
    }

    // Worker A closes FIRST while B remains open -> even with only 1 active Worker and no durable
    // fence row, B's next call MUST still return 403 (never reverting to a 1-Worker fast path!).
    ctrl.finish(taskA.turnId);
    expect(['completed', 'interrupted']).toContain(
      (await endOfTask(core, host, taskA, owner)).status
    );

    const secondRefused = await turnB.infer('B alone after A exited MUST remain 403.');
    expect(secondRefused.status, secondRefused.text).toBe(403);

    // Clean up trigger and release B so the Sandbox stops cleanly.
    {
      const nh = new Database(serverStoragePath(core.dataRoot, 'nanohost'));
      try {
        nh.exec(`DROP TRIGGER IF EXISTS test_block_durable_fence_write;`);
      } finally {
        nh.close();
      }
    }
    releaseInterruptB();
    ctrl.finish(taskB.turnId);
    expect(['completed', 'interrupted']).toContain(
      (await endOfTask(core, host, taskB, owner)).status
    );
    await expect.poll(() => countOpenSandboxes(core, seed), PATIENCE).toBe(0);
    expect(host.failure).toBeUndefined();
  }, 180_000);

  it('completes a Turn in its own Sandbox after a store-refused join, a post-join pre-T1 parity refusal, or a last-Worker exit during join', async () => {
    // A-SBX-18, A-SBX-27: refused join falls back cleanly to its own Sandbox
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openMultiHarnessWorkers(seed, undefined, 2);
    const ctrl = makeControlledWorker(host);

    const taskA = await startAgentTask(core, workspaceId, owner.session, WORKER_AGENT);
    const turnA = await workerTurn(host, taskA);
    const sandbox1Id = String(turnA.place.spec.sandboxId);

    // (a) Store-refused join: BEFORE INSERT trigger rejects `join-participant` on Sandbox 1 ONLY
    //     for Thread B after admission passed -> Worker B falls back cleanly to Sandbox 2 and completes!
    const threadB = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Store Refused Join Thread', visibility: 'workspace' },
        owner.session
      )
    ).id as string;
    {
      const nh = new Database(serverStoragePath(core.dataRoot, 'nanohost'));
      try {
        nh.exec(`
          CREATE TRIGGER test_refuse_store_join_sbx1
          BEFORE INSERT ON sandbox_participants
          WHEN NEW.sandbox_incarnation = '${sandbox1Id}' AND NEW.thread_id = '${threadB}'
          BEGIN
            SELECT RAISE(ABORT, 'simulated_store_join_refusal');
          END;
        `);
      } finally {
        nh.close();
      }
    }
    const taskB = await startAgentTask(
      core,
      workspaceId,
      owner.session,
      PI_AGENT,
      'Store-refused join fallback',
      threadB
    );
    const turnB = await workerTurn(host, taskB);
    expect(turnB.place.spec.sandboxId).not.toBe(sandbox1Id);
    ctrl.finish(taskB.turnId);
    expect((await endOfTask(core, host, taskB, owner)).status).toBe('completed');
    await expect.poll(() => countOpenSandboxes(core, seed), PATIENCE).toBe(1);

    // (b) Post-join pre-T1 parity refusal: AFTER INSERT trigger records a durable token fence on
    //     Sandbox 1 immediately when Thread C's join commits -> pre-T1 refuses C after stored join
    //     -> C disposes `never-sent-pre-t1` on Sandbox 1 and completes cleanly in Sandbox 2!
    const threadC = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'PreT1 Refused Join Thread', visibility: 'workspace' },
        owner.session
      )
    ).id as string;
    {
      const nh = new Database(serverStoragePath(core.dataRoot, 'nanohost'));
      try {
        const fenceIntent = JSON.stringify({
          schemaVersion: 1,
          workspaceId,
          dbGeneration: 1,
          sandboxIncarnation: sandbox1Id,
          reason: 'sharing-parity-broken',
          fencedAt: '2026-12-25T23:00:00.000Z',
        });
        const fenceDigest = sha256Hex(fenceIntent);
        nh.exec(`
          DROP TRIGGER IF EXISTS test_refuse_store_join_sbx1;
          CREATE TRIGGER test_fence_after_join_sbx1
          AFTER INSERT ON lifecycle_original_commits
          WHEN NEW.original_key LIKE 'sp-join:${sandbox1Id}:%'
          BEGIN
            INSERT OR IGNORE INTO lifecycle_original_commits (
              original_key, owner_module, object_name, edge_id, committed_state,
              intent_json, receipt_digest, committed_at
            ) VALUES (
              'sbx-fence:${sandbox1Id}', 'Execution', 'Sandbox', 'FACT', 'InUse',
              '${fenceIntent}', '${fenceDigest}', '2026-12-25T23:00:00.000Z'
            );
          END;
        `);
      } finally {
        nh.close();
      }
    }
    const taskC = await startAgentTask(
      core,
      workspaceId,
      owner.session,
      PI_AGENT,
      'Pre-T1 refused join fallback',
      threadC
    );
    const turnC = await workerTurn(host, taskC);
    expect(turnC.place.spec.sandboxId).not.toBe(sandbox1Id);
    // Verify `join-participant` truly committed on Sandbox 1, was disposed `never-sent-pre-t1`,
    // and `taskC` completed in Sandbox 2 under a fresh launch identity.
    {
      const nh = new Database(serverStoragePath(core.dataRoot, 'nanohost'), { readonly: true });
      try {
        const disposedOnSbx1 = nh
          .prepare(
            `SELECT state, original_launch_ref AS launchId
             FROM sandbox_participants
             WHERE sandbox_incarnation = ? AND thread_id = ?`
          )
          .get(sandbox1Id, threadC) as
          | { readonly state: string; readonly launchId: string }
          | undefined;
        expect(disposedOnSbx1?.state).toBe('disposed');
        expect(disposedOnSbx1?.launchId).not.toBe(turnC.lineage.launchId);
      } finally {
        nh.close();
      }
    }
    ctrl.finish(taskC.turnId);
    expect((await endOfTask(core, host, taskC, owner)).status).toBe('completed');

    // Clean up trigger & Sandbox 1 before testing (c) and (d).
    {
      const nh = new Database(serverStoragePath(core.dataRoot, 'nanohost'));
      try {
        nh.exec(`DROP TRIGGER IF EXISTS test_fence_after_join_sbx1;`);
      } finally {
        nh.close();
      }
    }
    ctrl.finish(taskA.turnId);
    expect((await endOfTask(core, host, taskA, owner)).status).toBe('completed');
    await expect.poll(() => countOpenSandboxes(core, seed), PATIENCE).toBe(0);

    // (c) Last Worker ending during a join:
    //     D0 and D1 share Sandbox D. Interrupt D0 during `session.open` so D0 runs `session.close`
    //     inside `closingPromises` (gated!). Then finish D1 so D1 becomes the last active Worker,
    //     sets `wholeStopping = true; ready = false;` in memory, and waits on D0's `closingPromises`
    //     BEFORE `begin-stop` (while SQLite still says Sandbox D is `lifecycle_state = 'open'`).
    //     Worker E starts during that exact window -> MUST NOT join Sandbox D and completes cleanly
    //     in its own Sandbox!
    const taskD1 = await startAgentTask(core, workspaceId, owner.session, WORKER_AGENT);
    const turnD1 = await workerTurn(host, taskD1);
    const sandboxDId = String(turnD1.place.spec.sandboxId);

    let launchD0: string | null = null;
    let closeD0Seen!: () => void;
    const closeD0SeenPromise = new Promise<void>((resolve) => {
      closeD0Seen = resolve;
    });
    let closeD1Seen!: () => void;
    const closeD1SeenPromise = new Promise<void>((resolve) => {
      closeD1Seen = resolve;
    });
    let releaseCloseD0!: () => void;
    const closeD0Gate = new Promise<void>((resolve) => {
      releaseCloseD0 = resolve;
    });
    const prevAnswer = host.answer;
    host.answer = async (command, ordinary) => {
      if (
        command.operation === 'session.open' &&
        String(command.body.adapterId) === 'pi' &&
        launchD0 === null
      ) {
        launchD0 = String(command.body.launchId);
        await core.call('turn.interrupt', { ...taskD0 }, owner.session);
        return ordinary();
      }
      if (
        command.operation === 'session.close' &&
        launchD0 !== null &&
        String(command.body.launchId) === launchD0
      ) {
        closeD0Seen();
        await closeD0Gate;
        return ordinary();
      }
      if (
        command.operation === 'session.close' &&
        String(command.body.launchId) === turnD1.lineage.launchId
      ) {
        const res = ordinary();
        closeD1Seen();
        return res;
      }
      return prevAnswer(command, ordinary);
    };

    const taskD0 = await startAgentTask(core, workspaceId, owner.session, PI_AGENT);
    await closeD0SeenPromise;

    // Now finish D1 -> D1 completes its own `session.close`, sets `wholeStopping = true; ready =
    // false;`, and blocks on D0's `closingPromises` BEFORE `begin-stop` (DB still says `open`!).
    ctrl.finish(taskD1.turnId);
    await closeD1SeenPromise;
    {
      const nh = new Database(serverStoragePath(core.dataRoot, 'nanohost'), { readonly: true });
      try {
        const row = nh
          .prepare(
            'SELECT lifecycle_state AS state FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?'
          )
          .get(sandboxDId) as { readonly state: string } | undefined;
        expect(row?.state).toBe('open');
      } finally {
        nh.close();
      }
    }

    const taskE = await startAgentTask(core, workspaceId, owner.session, PI_AGENT);
    const turnE = await workerTurn(host, taskE);
    expect(turnE.place.spec.sandboxId).not.toBe(sandboxDId);

    releaseCloseD0();
    expect((await endOfTask(core, host, taskD0, owner)).status).toBe('cancelled');
    expect((await endOfTask(core, host, taskD1, owner)).status).toBe('completed');
    ctrl.finish(taskE.turnId);
    expect((await endOfTask(core, host, taskE, owner)).status).toBe('completed');
    await expect.poll(() => countOpenSandboxes(core, seed), PATIENCE).toBe(0);

    // (d) Refused joiner is the last active member:
    //     Worker F runs in Sandbox F; F is interrupted with its `session.close` gated (still in
    //     `activeTurnIds`, Sandbox still `ready` and not `wholeStopping`). Worker G commits
    //     `join-participant` on Sandbox F, a post-insert trigger fences Sandbox F so G fails
    //     pre-T1, and F is released as soon as G appears in `sandbox_participants` -> F closes
    //     individually while G is refused as the last member -> G stops Sandbox F cleanly (0 open
    //     Sandboxes, no lingering empty Sandbox, no self-deadlock) and completes in Sandbox G!
    const taskF = await startAgentTask(core, workspaceId, owner.session, WORKER_AGENT);
    const turnF = await workerTurn(host, taskF);
    const sandboxFId = String(turnF.place.spec.sandboxId);

    let closeFSeen!: () => void;
    const closeFSeenPromise = new Promise<void>((resolve) => {
      closeFSeen = resolve;
    });
    let releaseCloseF!: () => void;
    const closeFGate = new Promise<void>((resolve) => {
      releaseCloseF = resolve;
    });
    host.answer = async (command, ordinary) => {
      if (
        command.operation === 'session.close' &&
        String(command.body.launchId) === turnF.lineage.launchId
      ) {
        closeFSeen();
        await closeFGate;
        return ordinary();
      }
      return prevAnswer(command, ordinary);
    };

    const threadG = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Last Refused Joiner Thread', visibility: 'workspace' },
        owner.session
      )
    ).id as string;
    {
      const nh = new Database(serverStoragePath(core.dataRoot, 'nanohost'));
      try {
        const fenceIntentF = JSON.stringify({
          schemaVersion: 1,
          workspaceId,
          dbGeneration: 1,
          sandboxIncarnation: sandboxFId,
          reason: 'sharing-parity-broken',
          fencedAt: '2026-12-25T23:05:00.000Z',
        });
        const fenceDigestF = sha256Hex(fenceIntentF);
        nh.exec(`
          CREATE TRIGGER test_fence_after_join_sbx_last
          AFTER INSERT ON lifecycle_original_commits
          WHEN NEW.original_key LIKE 'sp-join:${sandboxFId}:%'
          BEGIN
            INSERT OR IGNORE INTO lifecycle_original_commits (
              original_key, owner_module, object_name, edge_id, committed_state,
              intent_json, receipt_digest, committed_at
            ) VALUES (
              'sbx-fence:${sandboxFId}', 'Execution', 'Sandbox', 'FACT', 'InUse',
              '${fenceIntentF}', '${fenceDigestF}', '2026-12-25T23:05:00.000Z'
            );
          END;
        `);
      } finally {
        nh.close();
      }
    }

    // Interrupt F without finishing its worker so F pauses at `session.close` BEFORE removing
    // itself from `activeTurnIds`.
    ok(await core.call('turn.interrupt', { ...taskF }, owner.session));
    await closeFSeenPromise;

    const taskG = await startAgentTask(
      core,
      workspaceId,
      owner.session,
      PI_AGENT,
      'Last refused joiner stops empty Sandbox',
      threadG
    );
    // As soon as G commits `join-participant` on Sandbox F, release F so F exits while G is
    // refused at pre-T1.
    await expect
      .poll(() => {
        const nh = new Database(serverStoragePath(core.dataRoot, 'nanohost'), { readonly: true });
        try {
          const row = nh
            .prepare(
              `SELECT 1 AS ok FROM sandbox_participants
               WHERE sandbox_incarnation = ? AND thread_id = ? LIMIT 1`
            )
            .get(sandboxFId, threadG) as { readonly ok: number } | undefined;
          return row?.ok ?? 0;
        } finally {
          nh.close();
        }
      }, PATIENCE)
      .toBe(1);
    releaseCloseF();

    const turnG = await workerTurn(host, taskG);
    expect(turnG.place.spec.sandboxId).not.toBe(sandboxFId);
    expect((await endOfTask(core, host, taskF, owner)).status).toBe('interrupted');
    // Sandbox F MUST already be stopped (only Sandbox G remains open!).
    await expect
      .poll(() => {
        const nh = new Database(serverStoragePath(core.dataRoot, 'nanohost'), { readonly: true });
        try {
          const row = nh
            .prepare(
              `SELECT lifecycle_state AS state FROM sandbox_runtime_records
               WHERE sandbox_runtime_id = ?`
            )
            .get(sandboxFId) as { readonly state: string } | undefined;
          return row?.state ?? 'missing';
        } finally {
          nh.close();
        }
      }, PATIENCE)
      .toBe('stopped');

    {
      const nh = new Database(serverStoragePath(core.dataRoot, 'nanohost'));
      try {
        nh.exec(`DROP TRIGGER IF EXISTS test_fence_after_join_sbx_last;`);
      } finally {
        nh.close();
      }
    }
    ctrl.finish(taskG.turnId);
    expect((await endOfTask(core, host, taskG, owner)).status).toBe('completed');
    await expect.poll(() => countOpenSandboxes(core, seed), PATIENCE).toBe(0);
    expect(host.failure).toBeUndefined();
  }, 240_000);

  it('keeps the Thread of a refused joiner from new work until its participant is gone', async () => {
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openMultiHarnessWorkers(seed, undefined, 2);
    const ctrl = makeControlledWorker(host);
    const sibling = await startAgentTask(core, workspaceId, owner.session, WORKER_AGENT);
    const sandboxId = String((await workerTurn(host, sibling)).place.spec.sandboxId);
    const { id: threadId } = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Refused joiner', visibility: 'workspace' },
        owner.session
      )
    ) as { readonly id: string };

    // The join is stored, then refused by a fence, and its participant cannot be disposed.
    const fence = JSON.stringify({
      schemaVersion: 1,
      workspaceId,
      dbGeneration: 1,
      sandboxIncarnation: sandboxId,
      reason: 'sharing-parity-broken',
      fencedAt: '2026-12-26T22:00:00.000Z',
    });
    const execIn = (path: string, sql: string) => {
      const db = new Database(path);
      try {
        db.exec(sql);
      } finally {
        db.close();
      }
    };
    const nanoHostPath = serverStoragePath(core.dataRoot, 'nanohost');
    execIn(
      nanoHostPath,
      `
      CREATE TRIGGER test_fence_after_join AFTER INSERT ON lifecycle_original_commits
      WHEN NEW.original_key LIKE 'sp-join:${sandboxId}:%'
      BEGIN
        INSERT OR IGNORE INTO lifecycle_original_commits (
          original_key, owner_module, object_name, edge_id, committed_state,
          intent_json, receipt_digest, committed_at
        ) VALUES (
          'sbx-fence:${sandboxId}', 'Execution', 'Sandbox', 'FACT', 'InUse',
          '${fence}', '${sha256Hex(fence)}', '2026-12-26T22:00:00.000Z'
        );
      END;
      CREATE TRIGGER test_keep_participant BEFORE UPDATE OF state ON sandbox_participants
      WHEN OLD.thread_id = '${threadId}'
      BEGIN SELECT RAISE(ABORT, 'simulated_dispose_failure'); END;
    `
    );

    const refused = await startAgentTask(
      core,
      workspaceId,
      owner.session,
      PI_AGENT,
      'Refused after its join',
      threadId
    );
    await expect
      .poll(async () => (await readTask(core, refused, owner)).status, PATIENCE)
      .toBe('failed');

    const early = await core.call(
      'task.start',
      { workspaceId, threadId, input: 'Too early', agentId: PI_AGENT },
      owner.session
    );
    expect(early).toMatchObject({ status: 409, body: { code: 'recovery_required' } });
    expect(await countOpenSandboxes(core, seed)).toBe(1);

    // The Sandbox goes with its last Worker, but the attempt cannot be closed at that moment.
    execIn(
      coreDbPath(core.dataRoot),
      `CREATE TRIGGER test_keep_attempt BEFORE UPDATE OF phase ON scheduler_execution_attempts
       WHEN OLD.turn_id = '${refused.turnId}'
       BEGIN SELECT RAISE(ABORT, 'simulated_close_failure'); END;`
    );
    execIn(nanoHostPath, 'DROP TRIGGER test_fence_after_join; DROP TRIGGER test_keep_participant;');
    ctrl.finish(sibling.turnId);
    expect((await endOfTask(core, host, sibling, owner)).status).toBe('completed');
    await expect.poll(() => countOpenSandboxes(core, seed), PATIENCE).toBe(0);
    execIn(coreDbPath(core.dataRoot), 'DROP TRIGGER test_keep_attempt;');
    const next = await startAgentTask(
      core,
      workspaceId,
      owner.session,
      PI_AGENT,
      'Try again',
      threadId
    );
    const nextTurn = await workerTurn(host, next);
    expect(nextTurn.place.spec.sandboxId).not.toBe(sandboxId);
    ctrl.finish(next.turnId);
    expect((await endOfTask(core, host, next, owner)).status).toBe('completed');
    await expect.poll(() => countOpenSandboxes(core, seed), PATIENCE).toBe(0);
    expect(host.failure).toBeUndefined();
  }, 120_000);

  it('ends a Turn after a restart when the Sandbox that refused it has already stopped', async () => {
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openMultiHarnessWorkers(seed, undefined, 2);
    host.worker = completeTurn;
    const earlier = await startAgentTask(core, workspaceId, owner.session, WORKER_AGENT);
    expect((await endOfTask(core, host, earlier, owner)).status).toBe('completed');
    await expect.poll(() => countOpenSandboxes(core, seed), PATIENCE).toBe(0);
    await host.disconnect();
    const refused = await startAgentTask(core, workspaceId, owner.session, WORKER_AGENT);
    await core.stop();

    // Core went away between the refusal and the new attempt: the stopped Sandbox had this attempt too.
    const attempt = new Database(coreDbPath(core.dataRoot), { readonly: true });
    const launch = attempt
      .prepare(
        `SELECT attempt_id AS attemptId, launch_id AS launchId
         FROM scheduler_execution_attempts WHERE turn_id = ?`
      )
      .get(refused.turnId) as { readonly attemptId: string; readonly launchId: string };
    attempt.close();
    const nh = new Database(serverStoragePath(core.dataRoot, 'nanohost'));
    try {
      nh.exec(`CREATE TEMP TABLE joiner AS
        SELECT * FROM sandbox_participants WHERE turn_id = '${earlier.turnId}'`);
      nh.prepare(
        `UPDATE joiner SET participant_id = ?, run_occurrence_id = ?, thread_id = ?, turn_id = ?,
           attempt_id = ?, original_launch_ref = ?, state = 'disposed', turn_occupied = 0`
      ).run(
        `sp_${randomUUID()}`,
        randomUUID(),
        refused.threadId,
        refused.turnId,
        launch.attemptId,
        launch.launchId
      );
      expect(
        nh.prepare('INSERT INTO sandbox_participants SELECT * FROM joiner').run().changes
      ).toBe(1);
    } finally {
      nh.close();
    }

    const next = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
    await expect
      .poll(async () => (await readTask(next, refused, owner)).error?.code, PATIENCE)
      .toBe('core_restarted_before_launch');
    await host.connect();
    const again = await startAgentTask(
      next,
      workspaceId,
      owner.session,
      WORKER_AGENT,
      'Try again',
      refused.threadId
    );
    expect((await endOfTask(next, host, again, owner)).status).toBe('completed');
    expect(host.failure).toBeUndefined();
  }, 120_000);

  it('drains a shared Sandbox when an opened session before turn.start cannot prove close, and stops a post-restart Sandbox immediately when one sibling is still running', async () => {
    // A-SBX-32, A-SBX-34: opened session requires proved close; post-restart stops immediately when any member still ran
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openMultiHarnessWorkers(seed, undefined, 2);
    const ctrl = makeControlledWorker(host);

    // (a) #4: `session.open` sent and succeeded for Worker B, then B is interrupted BEFORE
    //     `turn.start` AND B's `session.close` returns unproved (`childState: 'unknown'`):
    //     B MUST NOT be disposed with `never-sent-pre-t1`; Sandbox MUST enter Draining while A continues!
    const taskA = await startAgentTask(core, workspaceId, owner.session, WORKER_AGENT);
    const turnA = await workerTurn(host, taskA);
    const sbxId4 = String(turnA.place.spec.sandboxId);

    let launchB: string | null = null;
    const prevAnswer = host.answer;
    host.answer = async (command, ordinary) => {
      if (
        command.operation === 'session.open' &&
        String(command.body.adapterId) === 'pi' &&
        launchB === null
      ) {
        launchB = String(command.body.launchId);
        // Interrupt Task B before `turn.start` is dispatched while `session.open` has already run!
        await core.call('turn.interrupt', { ...taskB }, owner.session);
        return ordinary();
      }
      if (
        command.operation === 'session.close' &&
        launchB !== null &&
        String(command.body.launchId) === launchB
      ) {
        return {
          disposition: 'succeeded',
          body: { state: 'closed', childState: 'unknown', privateState: 'absent' },
        };
      }
      return prevAnswer(command, ordinary);
    };

    const taskB = await startAgentTask(core, workspaceId, owner.session, PI_AGENT);
    const endedB = await endOfTask(core, host, taskB, owner);
    expect(endedB.status).toBe('cancelled');

    // Sandbox entered durable Draining (B stayed `closing`, NOT disposed as `never-sent-pre-t1`!)
    await expect
      .poll(() => readSandboxDrainState(core.dataRoot, sbxId4), PATIENCE)
      .toBe('draining');
    const openAfterB = await listOpenExecutionSandboxesOffMain(core.dataRoot);
    const sbx4 = openAfterB.find((s) => s.sandboxRuntimeId === sbxId4)!;
    const participantB = sbx4.participants.find((p) => p.turnId === taskB.turnId);
    expect(participantB?.state).toBe('closing');
    expect(
      (await turnA.infer('Healthy sibling A continues after B unproved pre-T1 close.')).status
    ).toBe(200);

    ctrl.finish(taskA.turnId);
    expect((await endOfTask(core, host, taskA, owner)).status).toBe('completed');
    await expect.poll(() => countOpenSandboxes(core, seed), PATIENCE).toBe(0);

    // (b) #5: 2 Workers share a Sandbox; joiner (latestBackend) reports `final_status` while
    //     creator is STILL RUNNING; Core is killed -> restarted Core MUST see `workerDoneAt === null`,
    //     immediately lock Sandbox with `begin-stop` (`closing`), and drive whole-Sandbox stop!
    host.answer = prevAnswer;
    const taskCreator = await startAgentTask(core, workspaceId, owner.session, WORKER_AGENT);
    const turnCreator = await workerTurn(host, taskCreator);
    const taskJoiner = await startAgentTask(core, workspaceId, owner.session, PI_AGENT);
    const turnJoiner = await workerTurn(host, taskJoiner);
    expect(turnCreator.place.spec.sandboxId).toBe(turnJoiner.place.spec.sandboxId);
    const sbxId5 = String(turnCreator.place.spec.sandboxId);

    // Hold joiner's `session.close` so joiner's `final_status` is stored in Core while creator stays running.
    let joinerCloseSeen!: () => void;
    const joinerCloseSeenPromise = new Promise<void>((resolve) => {
      joinerCloseSeen = resolve;
    });
    host.answer = async (command, ordinary) => {
      if (
        command.operation === 'session.close' &&
        String(command.body.launchId) === turnJoiner.lineage.launchId
      ) {
        joinerCloseSeen();
        await new Promise<void>(() => {});
      }
      return prevAnswer(command, ordinary);
    };

    ctrl.finish(taskJoiner.turnId);
    await joinerCloseSeenPromise;

    // Kill Core abruptly while joiner is done (final_status recorded) and creator is STILL running!
    await core.kill();
    await host.disconnect();

    // Restart Core (Host still disconnected): restarted Core MUST NOT hold the Sandbox for files;
    // `workerDoneAt` must be null and `begin-stop` (`closing`) must already be committed at startup!
    const restarted = await startCore({
      dataRoot: core.dataRoot,
      mode: 'server',
      identified: true,
    });
    const openOnRestart = await listOpenExecutionSandboxesOffMain(restarted.dataRoot);
    const sbx5 = openOnRestart.find((s) => s.sandboxRuntimeId === sbxId5);
    expect(sbx5).toBeDefined();
    expect(sbx5!.workerDoneAt).toBeNull();
    expect(sbx5!.lifecycleState).toBe('closing');

    host.answer = prevAnswer;
    host.worker = completeTurn;
    await host.connect();
    await expect.poll(() => countOpenSandboxes(restarted, seed), PATIENCE).toBe(0);
    expect(host.failure).toBeUndefined();
    await host.disconnect();
    await restarted.stop();
  }, 240_000);

  it.each([
    ['on its own Epoch', 'own'],
    ['on a successor Epoch', 'successor'],
  ] as const)(
    'keeps the approved browser origin after a Core restart with a Ready Sandbox, holds its stop until the Host returns, and settles the original stop once when the Host returns %s',
    async (_, returns) => {
      const { workspaceId, owner, administrator } = seed.team;
      const { core, host } = await openMultiHarnessWorkers(seed);
      const approved = 'https://approved.example.test';
      const unrelated = 'https://unrelated.example.test';
      const runtimeKey = {
        scopeKind: 'server' as const,
        ownerId: 'server',
        kind: 'server.runtime',
        instanceId: 'default',
      };
      const runtime = await readStandingConfig(core, administrator.session, runtimeKey);
      const runtimeDocument = runtime.document ?? {};
      await applyStandingConfig(
        core,
        administrator.session,
        runtimeKey,
        {
          ...runtimeDocument,
          server: { ...(runtimeDocument.server ?? {}), cors: { origins: [approved] } },
        },
        runtime,
        'Approve one browser origin for the restart-recovery case'
      );

      // Hold the Host right after the Sandbox opened and before the Turn joins it.
      const held = Promise.withResolvers<void>();
      const opened = Promise.withResolvers<{
        readonly id: string;
        readonly incarnationId: string;
        readonly deleteRequestId: string;
        readonly epoch: string;
      }>();
      host.beforeReport = async (status) => {
        if (status.kind !== 'sandbox' || status.phase !== 'running') return;
        const wish = host.desiredObjects.find((object) => object.id === status.id);
        if (wish?.kind !== 'sandbox') throw new Error('Core named no Sandbox for the opened one.');
        opened.resolve({
          id: status.id,
          incarnationId: wish.spec.incarnationId,
          deleteRequestId: wish.spec.deleteRequestId,
          epoch: wish.spec.originPhysicalEpoch,
        });
        await held.promise;
      };
      host.worker = completeTurn;
      const task = await startAgentTask(core, workspaceId, owner.session, WORKER_AGENT);
      const original = await opened.promise;
      await expect
        .poll(async () => {
          const open = await listOpenExecutionSandboxesOffMain(core.dataRoot);
          const sandbox = open.find((entry) => entry.sandboxRuntimeId === original.id);
          return sandbox && [sandbox.lifecycleState, sandbox.participants.length];
        }, PATIENCE)
        .toEqual(['open', 0]);

      // What Core asks of the Host about Sandboxes from here on, and the stop proofs that the Host sends.
      const wishes: {
        readonly id: string;
        readonly want: string;
        readonly identity: readonly unknown[];
      }[] = [];
      const proofs: { readonly epoch: string; readonly id: string; readonly proof: unknown }[] = [];
      const forward = host.forward.bind(host);
      host.forward = async (path, body, headers) => {
        const reply = await forward(path, body, headers);
        if (path !== '/api/nanohost/transport/objects/exchange' || reply.status !== 200)
          return reply;
        const sent = JSON.parse(body) as {
          readonly session: { readonly physicalEpoch: string };
          readonly objects: readonly { readonly id: string; readonly proof?: { kind: string } }[];
        };
        for (const { id, proof } of sent.objects) {
          if (proof?.kind === 'exact_stop')
            proofs.push({ epoch: sent.session.physicalEpoch, id, proof });
        }
        const wanted = JSON.parse(reply.text) as {
          readonly objects: readonly {
            readonly id: string;
            readonly kind: string;
            readonly want: string;
            readonly spec?: Readonly<Record<string, unknown>>;
          }[];
        };
        for (const { id, kind, want, spec } of wanted.objects) {
          if (kind !== 'sandbox' || want === 'forget') continue;
          const identity = [
            id,
            spec?.incarnationId,
            spec?.deleteRequestId,
            spec?.originPhysicalEpoch,
          ];
          wishes.push({ id, want, identity });
        }
        return reply;
      };

      await core.stop();
      host.beforeReport = async () => {};
      const away = host.disconnect();
      held.resolve();
      await away;
      const restarted = await startCore({
        dataRoot: core.dataRoot,
        mode: 'server',
        identified: true,
      });

      const preflight = (origin: string) =>
        restarted.send('/api/app/operations/attention.list', {
          method: 'OPTIONS',
          headers: {
            origin,
            'access-control-request-method': 'POST',
            'access-control-request-headers': 'content-type',
          },
        });
      const meta = (origin: string) =>
        restarted.send('/api/meta', { method: 'GET', headers: { origin } });
      const allowedPreflight = await preflight(approved);
      await allowedPreflight.arrayBuffer();
      expect(allowedPreflight.status).toBe(204);
      expect(allowedPreflight.headers.get('access-control-allow-origin')).toBe(approved);
      const allowedMeta = await meta(approved);
      await allowedMeta.arrayBuffer();
      expect(allowedMeta.status).toBe(200);
      expect(allowedMeta.headers.get('access-control-allow-origin')).toBe(approved);
      for (const refused of [await preflight(unrelated), await meta(unrelated)]) {
        await refused.arrayBuffer();
        expect(refused.status).toBe(403);
        expect(refused.headers.get('access-control-allow-origin')).toBeNull();
      }

      // The stop intent is recorded with the original delete request; the Turn gets no new start and
      // nothing is cleaned up while the Host is away.
      await expect
        .poll(() => readSandboxStop(restarted.dataRoot, original.id), PATIENCE)
        .toEqual({ lifecycleState: 'closing', stopRequestId: original.deleteRequestId });
      await expect
        .poll(async () => (await readTask(restarted, task, owner)).error?.code, PATIENCE)
        .toBe('core_restarted_before_launch');

      if (returns === 'own') await host.connect();
      else await host.restart();
      await expect
        .poll(() => readSandboxStop(restarted.dataRoot, original.id), PATIENCE)
        .toEqual({ lifecycleState: 'stopped', stopRequestId: original.deleteRequestId });
      await expect.poll(() => countOpenSandboxes(restarted, seed), PATIENCE).toBe(0);

      // Only its own Epoch is asked to end the Sandbox: the original incarnation with its original
      // delete request. A successor Epoch gets no order for this or any other Sandbox.
      const originalIdentity = [
        original.id,
        original.incarnationId,
        original.deleteRequestId,
        original.epoch,
      ];
      if (returns === 'own') expect(wishes.length).toBeGreaterThan(0);
      else expect(wishes).toEqual([]);
      for (const wish of wishes)
        expect(wish).toEqual({ id: original.id, want: 'absent', identity: originalIdentity });
      // On its own Epoch the Host proves that exact stop; a successor Epoch has no proof for it, and
      // Core settles the Sandbox from the Epoch replacement without a stop on the successor.
      if (returns === 'own') {
        expect(proofs.length).toBeGreaterThan(0);
        for (const { epoch, id } of proofs)
          expect([epoch, id]).toEqual([original.epoch, original.id]);
      } else {
        expect(proofs).toEqual([]);
      }
      expect(host.failure).toBeUndefined();
      await host.disconnect();
      await restarted.stop();
    },
    240_000
  );

  it('bounds the wait for an allocating Sandbox with truthful startWait and falls back on fresh Host facts', async () => {
    // A-SBX-18: bounded wait for an allocating Sandbox with truthful startWait and fresh Host facts
    const { workspaceId, owner } = seed.team;

    // (a) 1-slot Host: while Turn A is still allocating (`sandbox.create` held), Turn B MUST report
    //     `host_places_in_use`, then wake immediately when Sandbox 1 becomes ready and join it!
    {
      const { core, host } = await openMultiHarnessWorkers(seed, undefined, 1);
      const ctrl = makeControlledWorker(host);
      let holdCreate = true;
      let heldSandboxId: string | null = null;
      host.mayOpenSandbox = (sandboxId) => {
        if (holdCreate) {
          heldSandboxId = sandboxId;
          return false;
        }
        return true;
      };

      const taskA = await startAgentTask(core, workspaceId, owner.session, WORKER_AGENT);
      await expect.poll(() => heldSandboxId !== null, PATIENCE).toBe(true);

      const taskB = await startAgentTask(core, workspaceId, owner.session, PI_AGENT);
      await expect
        .poll(async () => {
          const read = await readTask(core, taskB, owner);
          return (read as { readonly startWait?: { readonly reason?: string } }).startWait?.reason;
        }, PATIENCE)
        .toBe('host_places_in_use');

      holdCreate = false;
      const [turnA, turnB] = await Promise.all([workerTurn(host, taskA), workerTurn(host, taskB)]);
      expect(turnB.place.spec.sandboxId).toBe(turnA.place.spec.sandboxId);

      ctrl.finish(taskA.turnId);
      ctrl.finish(taskB.turnId);
      expect((await endOfTask(core, host, taskA, owner)).status).toBe('completed');
      expect((await endOfTask(core, host, taskB, owner)).status).toBe('completed');
      await expect.poll(() => countOpenSandboxes(core, seed), PATIENCE).toBe(0);
      await host.disconnect();
      await core.stop();
    }

    // (b) 2-slot Host: hold ONLY Sandbox 1 in `sandbox.create`; Turn B waits at most the bounded
    //     coalescing limit (5s), falls back cleanly with fresh Host facts to Sandbox 2, and completes
    //     while Sandbox 1 is still allocating!
    {
      const { core, host } = await openMultiHarnessWorkers(seed, undefined, 2);
      const ctrl = makeControlledWorker(host);
      let heldFirstSandboxId: string | null = null;
      let holdFirst = true;
      host.mayOpenSandbox = (sandboxId) => {
        if (heldFirstSandboxId === null) heldFirstSandboxId = sandboxId;
        if (holdFirst && sandboxId === heldFirstSandboxId) return false;
        return true;
      };

      const taskA = await startAgentTask(core, workspaceId, owner.session, WORKER_AGENT);
      await expect.poll(() => heldFirstSandboxId !== null, PATIENCE).toBe(true);

      const taskB = await startAgentTask(core, workspaceId, owner.session, PI_AGENT);
      const turnB = await workerTurn(host, taskB);
      expect(turnB.place.spec.sandboxId).not.toBe(heldFirstSandboxId);

      ctrl.finish(taskB.turnId);
      expect((await endOfTask(core, host, taskB, owner)).status).toBe('completed');

      holdFirst = false;
      const turnA = await workerTurn(host, taskA);
      expect(String(turnA.place.spec.sandboxId)).toBe(heldFirstSandboxId);
      ctrl.finish(taskA.turnId);
      expect((await endOfTask(core, host, taskA, owner)).status).toBe('completed');
      await expect.poll(() => countOpenSandboxes(core, seed), PATIENCE).toBe(0);
      await host.disconnect();
      await core.stop();
    }
  }, 240_000);

  it('enters durable Draining on unproved member stop without killing healthy sibling, rejects new joiners into a separate Sandbox, and stops cleanly when sibling finishes', async () => {
    // A-SBX-21, A-SBX-34, A-SBX-35, A-SBX-36, A-SBX-37, A-SBX-52
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openMultiHarnessWorkers(seed, undefined, 2);
    const ctrl = makeControlledWorker(host);

    const taskA = await startAgentTask(core, workspaceId, owner.session, WORKER_AGENT);
    const turnA = await workerTurn(host, taskA);
    const taskB = await startAgentTask(core, workspaceId, owner.session, PI_AGENT);
    const turnB = await workerTurn(host, taskB);
    expect(turnA.place.spec.sandboxId).toBe(turnB.place.spec.sandboxId);

    // Make Worker A's `session.close` return unproved (`childState: 'unknown'`).
    const prevAnswer = host.answer;
    host.answer = async (command, ordinary) => {
      if (
        command.operation === 'session.close' &&
        String(command.body.launchId) === turnA.lineage.launchId
      ) {
        return {
          disposition: 'succeeded',
          body: { state: 'closed', childState: 'unknown', privateState: 'absent' },
        };
      }
      return prevAnswer(command, ordinary);
    };

    ok(await core.call('turn.interrupt', { ...taskA }, owner.session));
    expect((await endOfTask(core, host, taskA, owner)).status).toBe('interrupted');

    // Sandbox 1 enters durable Draining while healthy sibling B keeps working undisturbed!
    await expect
      .poll(async () => {
        const open = await listOpenExecutionSandboxesOffMain(core.dataRoot);
        return open.find((s) => s.sandboxRuntimeId === turnA.place.spec.sandboxId)?.drainState;
      }, PATIENCE)
      .toBe('draining');
    expect((await readTask(core, taskB, owner)).status).toBe('running');
    expect((await turnB.infer('Healthy sibling continues during Draining.')).status).toBe(200);

    // A 3rd Turn of the same person in the same Workspace is NOT admitted to Draining Sandbox 1;
    // it gets a fresh Sandbox 2 instead!
    const taskC = await startAgentTask(core, workspaceId, owner.session, WORKER_AGENT);
    const turnC = await workerTurn(host, taskC);
    expect(turnC.place.spec.sandboxId).not.toBe(turnA.place.spec.sandboxId);

    // When sibling B finishes, Draining Sandbox 1 recycles via whole sandbox.delete!
    ctrl.finish(taskB.turnId);
    expect((await endOfTask(core, host, taskB, owner)).status).toBe('completed');
    await expect
      .poll(async () => {
        const open = await listOpenExecutionSandboxesOffMain(core.dataRoot);
        return open.some((s) => s.sandboxRuntimeId === turnA.place.spec.sandboxId);
      }, PATIENCE)
      .toBe(false);

    ctrl.finish(taskC.turnId);
    expect((await endOfTask(core, host, taskC, owner)).status).toBe('completed');
    await expect.poll(() => countOpenSandboxes(core, seed), PATIENCE).toBe(0);
    expect(host.failure).toBeUndefined();
  }, 180_000);

  it('automatically ends a Draining Sandbox past cutoff on Core restart without any manual begin-stop', async () => {
    // A-SBX-34, A-SBX-37, A-SBX-52
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openMultiHarnessWorkers(seed, undefined, 2);
    makeControlledWorker(host);

    const taskA = await startAgentTask(core, workspaceId, owner.session, WORKER_AGENT);
    const turnA = await workerTurn(host, taskA);
    const taskB = await startAgentTask(core, workspaceId, owner.session, PI_AGENT);
    const turnB = await workerTurn(host, taskB);
    expect(turnA.place.spec.sandboxId).toBe(turnB.place.spec.sandboxId);
    const sharedSandboxId = String(turnA.place.spec.sandboxId);

    const prevAnswer = host.answer;
    host.answer = async (command, ordinary) => {
      if (
        command.operation === 'session.close' &&
        String(command.body.launchId) === turnA.lineage.launchId
      ) {
        return {
          disposition: 'succeeded',
          body: { state: 'closed', childState: 'unknown', privateState: 'absent' },
        };
      }
      return prevAnswer(command, ordinary);
    };

    ok(await core.call('turn.interrupt', { ...taskA }, owner.session));
    expect((await endOfTask(core, host, taskA, owner)).status).toBe('interrupted');
    await expect
      .poll(() => readSandboxDrainState(core.dataRoot, sharedSandboxId), PATIENCE)
      .toBe('draining');

    // Stop Core while Sandbox is Draining (and disconnect Host preserving its live Sandbox state).
    await host.disconnect();
    await core.stop();

    // Advance clock past drain cutoff by backdating the durable sbx-drain intent while Core is down.
    backdateDrainCutoff(core.dataRoot, sharedSandboxId);

    // Restart Core and reconnect the SAME Host — NO manual begin-stop call!
    const restarted = await startCore({
      dataRoot: core.dataRoot,
      mode: 'server',
      identified: true,
    });
    host.worker = completeTurn;
    await host.connect();

    // Restarted Core automatically drives begin-stop -> sandbox.delete -> complete-stop -> 0 open Sandboxes!
    await expect.poll(() => countOpenSandboxes(restarted, seed), PATIENCE).toBe(0);

    // Fresh work runs cleanly afterwards.
    const fresh = await startTask(restarted, workspaceId, owner);
    expect((await endOfTask(restarted, host, fresh, owner)).status).toBe('completed');
    await expect.poll(() => countOpenSandboxes(restarted, seed), PATIENCE).toBe(0);
    expect(host.failure).toBeUndefined();
  }, 180_000);

  it('automatically settles a Draining Sandbox restored from a real deployment backup past cutoff without any manual begin-stop', async () => {
    // A-SBX-34, A-SBX-37, A-SBX-52, A-VLT-10
    const { workspaceId, administrator, owner } = seed.team;
    const { core, host } = await openMultiHarnessWorkers(seed, undefined, 2);
    makeControlledWorker(host);

    const taskA = await startAgentTask(core, workspaceId, owner.session, WORKER_AGENT);
    const turnA = await workerTurn(host, taskA);
    const taskB = await startAgentTask(core, workspaceId, owner.session, PI_AGENT);
    const turnB = await workerTurn(host, taskB);
    expect(turnA.place.spec.sandboxId).toBe(turnB.place.spec.sandboxId);
    const sharedSandboxId = String(turnA.place.spec.sandboxId);

    const prevAnswer = host.answer;
    host.answer = async (command, ordinary) => {
      if (
        command.operation === 'session.close' &&
        String(command.body.launchId) === turnA.lineage.launchId
      ) {
        return {
          disposition: 'succeeded',
          body: { state: 'closed', childState: 'unknown', privateState: 'absent' },
        };
      }
      return prevAnswer(command, ordinary);
    };

    ok(await core.call('turn.interrupt', { ...taskA }, owner.session));
    expect((await endOfTask(core, host, taskA, owner)).status).toBe('interrupted');
    await expect
      .poll(() => readSandboxDrainState(core.dataRoot, sharedSandboxId), PATIENCE)
      .toBe('draining');

    // Create and verify a REAL deployment backup while Sandbox 1 is actively Draining!
    const { backupId } = ok(await core.call('backup.create', {}, administrator.session)) as {
      readonly backupId: string;
    };
    ok(await core.call('backup.verify', { backupId }, administrator.session));

    await host.disconnect();
    await core.stop();

    const backupCopy = await copyRoot(join(`${core.dataRoot}.backups`, backupId));
    const restoredRoot = join(dirname(backupCopy), 'restored-draining-s8');
    try {
      const restoreRes = await runRestoreCommand(
        '--backup-root',
        backupCopy,
        '--data-root',
        restoredRoot,
        '--replaces',
        core.dataRoot
      );
      expect(restoreRes.code, restoreRes.output).toBe(0);

      // Backdate the durable sbx-drain intent in restored nanohost.sqlite before booting restored Core.
      backdateDrainCutoff(restoredRoot, sharedSandboxId);

      // The restored deployment excludes the previous Epoch, even on the same receipt store.
      const restoredPlace = await configureHost(restoredRoot, seed.place.slots);
      const restoredHost = new OutsideHost(restoredPlace, host);
      restoredHost.capacity = 2;
      restoredHost.report = MULTI_HARNESS_REPORT;
      restoredHost.worker = completeTurn;

      const restoredCore = await startCore({
        dataRoot: restoredRoot,
        mode: 'server',
        identified: true,
      });
      await expect(restoredHost.connect()).rejects.toThrow(
        /Core did not accept the Host: 409 .*nanohost_readiness_rejected.*RuntimeTarget readiness was refused/
      );
      // A process restart clears live inventory and changes the Epoch but retains the store.
      await restoredHost.restart();
      const restoredOwner = await openSession(restoredCore, 'owner');
      const restoredAdministrator = await openSession(restoredCore, 'administrator');
      const restoredSeed = {
        ...seed,
        team: { ...seed.team, owner: restoredOwner, administrator: restoredAdministrator },
      };

      // ZERO manual begin-stop calls — restored Core settles the Draining Sandbox automatically!
      await expect.poll(() => countOpenSandboxes(restoredCore, restoredSeed), PATIENCE).toBe(0);

      // Fresh work completes cleanly on the restored deployment!
      const fresh = await startTask(restoredCore, workspaceId, restoredOwner);
      expect((await endOfTask(restoredCore, restoredHost, fresh, restoredOwner)).status).toBe(
        'completed'
      );
      await expect.poll(() => countOpenSandboxes(restoredCore, restoredSeed), PATIENCE).toBe(0);
      expect(restoredHost.failure).toBeUndefined();

      await restoredHost.disconnect();
      await restoredCore.stop();
    } finally {
      await shutdownAllCoreStorageClients();
      await rm(dirname(backupCopy), { recursive: true, force: true });
    }
  }, 240_000);

  it('keeps startWait truthful when a Turn can join an open shared Sandbox on a 1-slot Host', async () => {
    // A-SBX-50, startWait truthfulness for joinable Turns
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openMultiHarnessWorkers(seed, undefined, 1);
    const ctrl = makeControlledWorker(host);

    const taskA = await startAgentTask(core, workspaceId, owner.session, WORKER_AGENT);
    const turnA = await workerTurn(host, taskA);

    // 1/1 Host Sandbox place is now occupied by Sandbox 1, yet compatible Worker B may join it.
    // Worker B must NOT wait for a Host place and must NEVER report `host_places_in_use`.
    const taskB = await startAgentTask(core, workspaceId, owner.session, PI_AGENT);
    const seenReasons = new Set<string>();
    let joinFinished = false;
    const observeWait = (async () => {
      while (!joinFinished) {
        const read = await readTask(core, taskB, owner);
        const reason = (read as { readonly startWait?: { readonly reason?: string } }).startWait
          ?.reason;
        if (reason) seenReasons.add(reason);
        if (read.status === 'running' || read.completedAt) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    })();

    const turnB = await workerTurn(host, taskB);
    joinFinished = true;
    await observeWait;

    expect(seenReasons.has('host_places_in_use')).toBe(false);
    expect(turnB.place.spec.sandboxId).toBe(turnA.place.spec.sandboxId);
    expect((await readTask(core, taskA, owner)).status).toBe('running');
    expect((await readTask(core, taskB, owner)).status).toBe('running');

    ctrl.finish(taskA.turnId);
    ctrl.finish(taskB.turnId);
    expect((await endOfTask(core, host, taskA, owner)).status).toBe('completed');
    expect((await endOfTask(core, host, taskB, owner)).status).toBe('completed');
    await expect.poll(() => countOpenSandboxes(core, seed), PATIENCE).toBe(0);
    expect(host.failure).toBeUndefined();
  }, 180_000);

  it.each([true, false])(
    'lets a younger Turn pass a storage check only to join an open Sandbox (matching image: %s)',
    async (matchingImage) => {
      const { workspaceId, owner, member, administrator } = seed.team;
      const { core, host } = await openMultiHarnessWorkers(seed, undefined, 2);
      const previous = await startAgentTask(core, workspaceId, member.session, WORKER_AGENT);
      expect((await endOfTask(core, host, previous, member)).status).toBe('completed');
      await expect.poll(() => countOpenSandboxes(core, seed), PATIENCE).toBe(0);

      const ctrl = makeControlledWorker(host);
      const resident = await startAgentTask(core, workspaceId, owner.session, WORKER_AGENT);
      const open = await workerTurn(host, resident);
      const originalDigest = String(open.place.spec.imageDigest);
      const digest = matchingImage ? originalDigest : `sha256:${'9'.repeat(64)}`;
      if (!matchingImage) {
        expect(digest).not.toBe(originalDigest);
        host.images.set(originalDigest, { ...host.image, digest: originalDigest });
        host.images.set(digest, { ...host.image, digest });
        host.acquireDigest = digest;
        const prepared = await prepareImage(core, host, administrator, PI_AGENT, {
          kind: 'reference',
          ref: 'ghcr.io/openkit/worker-runtimes:s8-updated-v2',
          pullPolicy: 'if-not-present',
        });
        expect(prepared.state).toBe('resolved');
        ok(await activateImage(core, administrator, prepared.result));
      }

      // The member reuses a Thread's storage and cannot join the owner's Sandbox.
      host.answersStorage = false;
      const older = await startAgentTask(
        core,
        workspaceId,
        member.session,
        WORKER_AGENT,
        'Reuse storage.',
        previous.threadId
      );
      await expect.poll(() => host.openStorage, PATIENCE).toBeGreaterThan(0);
      const inspections = () => host.reported.filter((event) => event === 'image succeeded').length;
      const before = inspections();
      const younger = await startAgentTask(core, workspaceId, owner.session, PI_AGENT);
      await expect.poll(inspections, PATIENCE).toBeGreaterThan(before);
      // Keep storage blocked through a real join. The image reply alone precedes the join decision.
      const joining = matchingImage
        ? younger
        : await startAgentTask(core, workspaceId, owner.session, WORKER_AGENT);
      const joined = await workerTurn(host, joining);
      expect(joined.place.spec.sandboxId).toBe(open.place.spec.sandboxId);
      expect(host.turns.slice(2).map(({ lineage }) => lineage.turnId)).toEqual([joining.turnId]);
      const starts = () => host.turns.slice(3).map(({ lineage }) => lineage.turnId);
      host.answersStorage = true;
      await expect.poll(starts, PATIENCE).toEqual([older.turnId]);
      const creator = await workerTurn(host, older);
      expect(creator.place.spec.sandboxId).not.toBe(open.place.spec.sandboxId);
      if (!matchingImage) {
        await expect
          .poll(async () => (await readTask(core, younger, owner)).startWait?.reason, PATIENCE)
          .toBe('host_places_in_use');
        expect(starts()).toEqual([older.turnId]);
      }
      ctrl.finish(older.turnId);
      expect((await endOfTask(core, host, older, member)).status).toBe('completed');
      const placed = await workerTurn(host, younger);
      expect(placed.place.spec.imageDigest).toBe(digest);
      if (!matchingImage) expect(starts()).toEqual([older.turnId, younger.turnId]);
      if (!matchingImage) {
        ctrl.finish(joining.turnId);
        expect((await endOfTask(core, host, joining, owner)).status).toBe('completed');
      }
      ctrl.finish(younger.turnId);
      ctrl.finish(resident.turnId);
      for (const task of [younger, resident]) {
        expect((await endOfTask(core, host, task, owner)).status).toBe('completed');
      }
      await expect.poll(() => countOpenSandboxes(core, seed), PATIENCE).toBe(0);
    },
    180_000
  );

  it('places an Agent whose Worker image digest changed into a new Sandbox while the old Sandbox finishes', async () => {
    // A-SBX-18, same imageDigest required for joining
    const { workspaceId, administrator, owner } = seed.team;
    const { core, host } = await openMultiHarnessWorkers(seed, undefined, 2);
    const ctrl = makeControlledWorker(host);

    // Start Worker A on the original image digest D1 in Sandbox 1.
    const taskA = await startAgentTask(core, workspaceId, owner.session, WORKER_AGENT);
    const turnA = await workerTurn(host, taskA);
    const originalDigest = String(turnA.place.spec.imageDigest);
    const updatedDigest = `sha256:${'9'.repeat(64)}`;
    expect(updatedDigest).not.toBe(originalDigest);

    // Prepare and activate a newer image digest D2 for `agent_pi` while Sandbox 1 (D1) is active.
    host.images.set(originalDigest, { ...host.image, digest: originalDigest });
    host.images.set(updatedDigest, { ...host.image, digest: updatedDigest });
    host.acquireDigest = updatedDigest;
    const updatedPrep = await prepareImage(core, host, administrator, PI_AGENT, {
      kind: 'reference',
      ref: 'ghcr.io/openkit/worker-runtimes:s8-updated-v2',
      pullPolicy: 'if-not-present',
    });
    expect(updatedPrep.state).toBe('resolved');
    if (updatedPrep.state !== 'resolved') {
      throw new Error(`Expected resolved updated image, got ${JSON.stringify(updatedPrep)}`);
    }
    ok(await activateImage(core, administrator, updatedPrep.result));

    // On a 2-slot Host, Worker B (updated digest D2) must NOT join Sandbox 1 (D1): it gets a
    // brand-new Sandbox 2 on D2 while Worker A (D1) finishes undisturbed.
    const taskB = await startAgentTask(core, workspaceId, owner.session, PI_AGENT);
    const turnB = await workerTurn(host, taskB);
    expect(turnB.place.spec.sandboxId).not.toBe(turnA.place.spec.sandboxId);
    expect(String(turnB.place.spec.imageDigest)).toBe(updatedDigest);
    expect((await readTask(core, taskA, owner)).status).toBe('running');

    ctrl.finish(taskA.turnId);
    ctrl.finish(taskB.turnId);
    expect((await endOfTask(core, host, taskA, owner)).status).toBe('completed');
    expect((await endOfTask(core, host, taskB, owner)).status).toBe('completed');
    await expect.poll(() => countOpenSandboxes(core, seed), PATIENCE).toBe(0);

    // On a 1-slot Host, a Turn on updated digest D2 cannot join an active Sandbox on D1 and must
    // truthfully report `startWait.reason = host_places_in_use` until Sandbox 1 finishes.
    await host.disconnect();
    host.capacity = 1;
    await host.connect();

    const taskA2 = await startAgentTask(core, workspaceId, owner.session, WORKER_AGENT);
    const turnA2 = await workerTurn(host, taskA2);
    expect(String(turnA2.place.spec.imageDigest)).toBe(originalDigest);

    const taskB2 = await startAgentTask(core, workspaceId, owner.session, PI_AGENT);
    await expect
      .poll(async () => {
        const read = await readTask(core, taskB2, owner);
        return (read as { readonly startWait?: { readonly reason?: string } }).startWait?.reason;
      }, PATIENCE)
      .toBe('host_places_in_use');

    ctrl.finish(taskA2.turnId);
    expect((await endOfTask(core, host, taskA2, owner)).status).toBe('completed');

    const turnB2 = await workerTurn(host, taskB2);
    expect(turnB2.place.spec.sandboxId).not.toBe(turnA2.place.spec.sandboxId);
    expect(String(turnB2.place.spec.imageDigest)).toBe(updatedDigest);
    ctrl.finish(taskB2.turnId);
    expect((await endOfTask(core, host, taskB2, owner)).status).toBe('completed');
    await expect.poll(() => countOpenSandboxes(core, seed), PATIENCE).toBe(0);
    expect(host.failure).toBeUndefined();
  }, 240_000);

  it('reports earlier_worker_ending during storageRelease and never host_places_in_use for a queued sibling', async () => {
    // storageRelease waitsForCapacity split: Turn waiting for Thread storage release must report
    // `earlier_worker_ending`, and a queued Turn behind it on a 2-slot Host must NEVER say
    // `host_places_in_use`.
    const { workspaceId, administrator, owner } = seed.team;
    const { core: lost, host } = await openMultiHarnessWorkers(seed, undefined, 2);
    host.worker = (turn) => turn.start();
    host.stops = false;

    const first = await startAgentTask(lost, workspaceId, owner.session, WORKER_AGENT);
    await workerTurn(host, first);
    await lost.kill();
    await host.disconnect();

    const core = await startCore({ dataRoot: lost.dataRoot, mode: 'server', identified: true });
    await expect
      .poll(async () => (await readTask(core, first, owner)).status, PATIENCE)
      .toBe('interrupted');
    await host.connect();

    const cleanup = ok(await core.call('administration.cleanup-read', {}, administrator.session));
    const attempt = cleanup.items.find(
      (item: { readonly source: string; readonly target?: { readonly turnId?: string } }) =>
        item.source === 'execution-attempt' && item.target?.turnId === first.turnId
    );
    expect(attempt?.abandonment).toBeDefined();
    ok(
      await core.call(
        'administration.attempt-abandon',
        {
          attemptId: attempt.target.attemptId,
          expectedRevision: attempt.abandonment.expectedRevision,
          scopes: attempt.abandonment.scopes,
        },
        administrator.session,
        randomUUID()
      )
    );

    host.worker = completeTurn;
    // Start Turn 2 on the SAME Thread A -> enters storageRelease waiting for Thread A's storage
    // while Host slot 2 is free.
    const task2 = await startAgentTask(
      core,
      workspaceId,
      owner.session,
      WORKER_AGENT,
      'Continue Thread A.',
      first.threadId
    );
    await expect
      .poll(async () => {
        const read = await readTask(core, task2, owner);
        return (read as { readonly startWait?: { readonly reason?: string } }).startWait?.reason;
      }, PATIENCE)
      .toBe('earlier_worker_ending');

    // While Turn 2 is waiting in storageRelease with Host slot 2 free, enqueue Turn 3 on Thread B:
    // Turn 2 must stay `earlier_worker_ending`, and queued Turn 3 must NOT say `host_places_in_use`!
    const task3 = await startAgentTask(
      core,
      workspaceId,
      owner.session,
      PI_AGENT,
      'Fresh Thread B.'
    );
    await new Promise((resolve) => setTimeout(resolve, 400));
    const read2 = (await readTask(core, task2, owner)) as {
      readonly startWait?: { readonly reason?: string };
    };
    const read3 = (await readTask(core, task3, owner)) as {
      readonly startWait?: { readonly reason?: string };
    };
    expect(read2.startWait?.reason).toBe('earlier_worker_ending');
    expect(read3.startWait?.reason).not.toBe('host_places_in_use');

    // Release Sandbox 1 stop -> both Turn 2 and Turn 3 run and finish cleanly.
    host.stops = true;
    expect((await endOfTask(core, host, task2, owner)).status).toBe('completed');
    expect((await endOfTask(core, host, task3, owner)).status).toBe('completed');
    await expect.poll(() => countOpenSandboxes(core, seed), PATIENCE).toBe(0);
    expect(host.failure).toBeUndefined();
  }, 240_000);

  it('persists durable Draining with the first sibling cutoff after a transient write failure and preserves it across restart', async () => {
    // A-SBX-34: a transient drain write failure must keep admission closed in memory, retry
    // against current membership while the sibling remains at work, store the durable Draining
    // intent with the first deadline before the sibling finishes, and survive Core restart.
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openMultiHarnessWorkers(seed, undefined, 2);
    const ctrl = makeControlledWorker(host);

    const taskA = await startAgentTask(core, workspaceId, owner.session, WORKER_AGENT);
    const turnA = await workerTurn(host, taskA);
    const taskB = await startAgentTask(core, workspaceId, owner.session, PI_AGENT);
    const turnB = await workerTurn(host, taskB);
    expect(turnB.place.spec.sandboxId).toBe(turnA.place.spec.sandboxId);
    const sbxId = String(turnA.place.spec.sandboxId);

    // Block durable `sbx-drain:` insert initially to simulate a transient storage write failure.
    {
      const nh = new Database(serverStoragePath(core.dataRoot, 'nanohost'));
      try {
        nh.exec(`
          CREATE TRIGGER test_block_drain_once
          BEFORE INSERT ON lifecycle_original_commits
          WHEN NEW.original_key = 'sbx-drain:${sbxId}'
          BEGIN
            SELECT RAISE(ABORT, 'simulated_transient_drain_write_failure');
          END;
        `);
      } finally {
        nh.close();
      }
    }

    // Make A's individual close fail (unproved member stop) so Core enters Draining while B works.
    const prevAnswer = host.answer;
    let aCloseAttempted!: () => void;
    const aCloseAttemptedPromise = new Promise<void>((resolve) => {
      aCloseAttempted = resolve;
    });
    host.answer = (command, ordinary) => {
      if (
        command.operation === 'session.close' &&
        String(command.body.launchId) === turnA.lineage.launchId
      ) {
        aCloseAttempted();
        return { disposition: 'refused', body: { reasonCode: 'cleanup_required' } };
      }
      return prevAnswer(command, ordinary);
    };

    ctrl.finish(taskA.turnId);
    await aCloseAttemptedPromise;
    expect((await endOfTask(core, host, taskA, owner)).status).toBe('completed');
    await new Promise((resolve) => setTimeout(resolve, 400));

    // Admission MUST stay closed in memory even while the durable drain write is blocked: a new
    // Worker C must land in Sandbox 2, NEVER in the draining Sandbox 1!
    const taskC = await startAgentTask(core, workspaceId, owner.session, WORKER_AGENT);
    const turnC = await workerTurn(host, taskC);
    expect(turnC.place.spec.sandboxId).not.toBe(sbxId);
    ctrl.finish(taskC.turnId);
    expect((await endOfTask(core, host, taskC, owner)).status).toBe('completed');

    // Clear the transient failure while B is STILL running -> Core's reconcile pass MUST retry and
    // durably commit `sbx-drain:${sbxId}` with B's first cutoff BEFORE B finishes!
    {
      const nh = new Database(serverStoragePath(core.dataRoot, 'nanohost'));
      try {
        nh.exec(`DROP TRIGGER IF EXISTS test_block_drain_once;`);
      } finally {
        nh.close();
      }
    }
    await expect
      .poll(
        async () => {
          const open = await listOpenExecutionSandboxesOffMain(core.dataRoot);
          const sbx = open.find((s) => s.sandboxRuntimeId === sbxId);
          return sbx?.drainState === 'draining' && sbx.drainCutoffAt !== null
            ? sbx.drainCutoffAt
            : null;
        },
        { timeout: 15_000, interval: 100 }
      )
      .not.toBeNull();

    const storedBeforeRestart = (await listOpenExecutionSandboxesOffMain(core.dataRoot)).find(
      (s) => s.sandboxRuntimeId === sbxId
    )!;
    expect(storedBeforeRestart.drainState).toBe('draining');
    expect(storedBeforeRestart.wholeRetirementPinned).toBe(true);
    const originalCutoff = storedBeforeRestart.drainCutoffAt!;
    expect(originalCutoff).toBeTruthy();

    // Kill Core abruptly while B is still running and restart Core: durable Draining and the exact
    // original cutoff MUST survive restart without admitting any new Worker or extending cutoff!
    await core.kill();
    await host.disconnect();

    const restarted = await startCore({
      dataRoot: core.dataRoot,
      mode: 'server',
      identified: true,
    });
    const storedAfterRestart = (await listOpenExecutionSandboxesOffMain(restarted.dataRoot)).find(
      (s) => s.sandboxRuntimeId === sbxId
    )!;
    expect(storedAfterRestart.drainState).toBe('draining');
    expect(storedAfterRestart.wholeRetirementPinned).toBe(true);
    expect(storedAfterRestart.drainCutoffAt).toBe(originalCutoff);

    host.answer = prevAnswer;
    host.worker = completeTurn;
    await host.connect();
    await expect.poll(() => countOpenSandboxes(restarted, seed), PATIENCE).toBe(0);
    expect(host.failure).toBeUndefined();
    await host.disconnect();
    await restarted.stop();
  }, 240_000);

  it('preserves explicit selected storage revision and fresh storage choice on shared placement without stale claims', async () => {
    // A-STO-74 / T2: after another Thread advances Volume V to revision R+1, explicit V/R leaves
    // zero claims, exact V/(R+1) joins with a distinct slot, explicit fresh never attaches to V
    // (waits on a 1-slot Host and gets new storage), and implicit compatible sharing still joins.
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openMultiHarnessWorkers(seed, undefined, 1);

    // 1. Complete an initial Turn to create Volume V and capture its idle revision R.
    host.worker = completeTurn;
    const seedTask = await startAgentTask(
      core,
      workspaceId,
      owner.session,
      WORKER_AGENT,
      'Initialize Volume V.'
    );
    const seedTurn = await workerTurn(host, seedTask);
    expect((await endOfTask(core, host, seedTask, owner)).status).toBe('completed');
    await expect.poll(() => countOpenSandboxes(core, seed), PATIENCE).toBe(0);

    const volumeRef = String(
      (seedTurn.place.spec.storage as { readonly storageRef: string }).storageRef
    );
    const [idleBinding] = await readWorkerStorageBindingsByRefsOffMain(core.dataRoot, [volumeRef]);
    expect(idleBinding).toBeDefined();
    const staleRevision = idleBinding!.revision;

    // 2. Start Thread A on Volume V using its own distinct slot, advancing V's revision to R+1
    //    and holding V attached in an open accepting shared Sandbox S (1-slot Host, 4 places).
    const ctrl = makeControlledWorker(host);
    const taskA = await startAgentTask(
      core,
      workspaceId,
      owner.session,
      WORKER_AGENT,
      'Hold Volume V at next revision.',
      undefined,
      {
        workerStorageChoice: {
          kind: 'selected',
          storageRef: volumeRef,
          expectedRevision: staleRevision,
          purpose: 'work',
        },
      }
    );
    const turnA = await workerTurn(host, taskA);
    const sbxId = String(turnA.place.spec.sandboxId);
    const [attachedBinding] = await readWorkerStorageBindingsByRefsOffMain(core.dataRoot, [
      volumeRef,
    ]);
    expect(attachedBinding).toBeDefined();
    const currentRevision = attachedBinding!.revision;
    expect(currentRevision).toBeGreaterThan(staleRevision);

    // 3. Stale explicit selection V/staleRevision MUST fail cleanly and leave ZERO participant
    //    claim on Sandbox S! If an unpatched runner erroneously launches it on the Host, finish it
    //    immediately so the assertion fails fast instead of waiting on the manual turn gate.
    const controlledWorker = host.worker;
    let staleTaskTurnId: string | null = null;
    host.worker = async (turn) => {
      if (staleTaskTurnId !== null && turn.lineage.turnId === staleTaskTurnId) {
        return completeTurn(turn);
      }
      return controlledWorker(turn);
    };
    const staleTask = await startAgentTask(
      core,
      workspaceId,
      owner.session,
      PI_AGENT,
      'Attempt stale V revision.',
      undefined,
      {
        workerStorageChoice: {
          kind: 'selected',
          storageRef: volumeRef,
          expectedRevision: staleRevision,
          purpose: 'work',
        },
      }
    );
    staleTaskTurnId = staleTask.turnId;
    const staleEnd = await endOfTask(core, host, staleTask, owner);
    expect(staleEnd.status).toBe('failed');
    const openAfterStale = (await listOpenExecutionSandboxesOffMain(core.dataRoot)).find(
      (s) => s.sandboxRuntimeId === sbxId
    )!;
    expect(openAfterStale.participants.map((p) => p.threadId)).toEqual([taskA.threadId]);

    // 4. Exact explicit selection V/currentRevision MUST join S with a distinct work slot.
    const exactTask = await startAgentTask(
      core,
      workspaceId,
      owner.session,
      PI_AGENT,
      'Join V at current revision.',
      undefined,
      {
        workerStorageChoice: {
          kind: 'selected',
          storageRef: volumeRef,
          expectedRevision: currentRevision,
          purpose: 'work',
        },
      }
    );
    const turnExact = await workerTurn(host, exactTask);
    expect(turnExact.place.spec.sandboxId).toBe(sbxId);
    expect(worktreePathOf(turnExact)).not.toBe(worktreePathOf(turnA));
    ctrl.finish(exactTask.turnId);
    expect((await endOfTask(core, host, exactTask, owner)).status).toBe('completed');

    // 5. Implicit compatible Turn (no storageChoice) STILL joins S immediately on the 1-slot Host,
    //    whereas explicit `{ kind: 'fresh' }` MUST NOT join S / attach to V: it waits with
    //    `host_places_in_use` while S holds the only slot, and once S stops it starts on a NEW
    //    Volume (`storageRef !== volumeRef`) and NEW Sandbox!
    const implicitTask = await startAgentTask(
      core,
      workspaceId,
      owner.session,
      PI_AGENT,
      'Implicit compatible sharing.'
    );
    const turnImplicit = await workerTurn(host, implicitTask);
    expect(turnImplicit.place.spec.sandboxId).toBe(sbxId);
    ctrl.finish(implicitTask.turnId);
    expect((await endOfTask(core, host, implicitTask, owner)).status).toBe('completed');

    const freshTask = await startAgentTask(
      core,
      workspaceId,
      owner.session,
      PI_AGENT,
      'Explicit fresh environment.',
      undefined,
      { workerStorageChoice: { kind: 'fresh' } }
    );
    await expect
      .poll(async () => {
        const read = await readTask(core, freshTask, owner);
        return (read as { readonly startWait?: { readonly reason?: string } }).startWait?.reason;
      }, PATIENCE)
      .toBe('host_places_in_use');

    // Once Thread A finishes and Sandbox S stops, explicit fresh MUST start on a NEW Volume
    // (storageRef !== volumeRef) and NEW Sandbox!
    ctrl.finish(taskA.turnId);
    expect((await endOfTask(core, host, taskA, owner)).status).toBe('completed');
    const turnFresh = await workerTurn(host, freshTask);
    expect(turnFresh.place.spec.sandboxId).not.toBe(sbxId);
    expect(
      String((turnFresh.place.spec.storage as { readonly storageRef: string }).storageRef)
    ).not.toBe(volumeRef);
    ctrl.finish(freshTask.turnId);
    expect((await endOfTask(core, host, freshTask, owner)).status).toBe('completed');

    await expect.poll(() => countOpenSandboxes(core, seed), PATIENCE).toBe(0);
    expect(host.failure).toBeUndefined();
  }, 240_000);

  it('dispatches compatible shared-Sandbox joins past V1-parked Turns while keeping all unplaced Turns inside the server wait limit', async () => {
    const { workspaceId, owner, administrator, member } = seed.team;
    const { core, host } = await openMultiHarnessWorkers(seed, undefined, 2);
    const ctrl = makeControlledWorker(host);

    // 1. Occupy both Host slots with two distinct shareable Sandboxes: A0 (owner session) and
    //    B0 (owner access token — incompatible credential with A0 and member).
    const issued = ok(
      await core.call(
        'token.create',
        {
          scope: 'workspace',
          workspaceIds: [workspaceId],
          ownerUserId: owner.userId,
          expiresAt: '2999-01-01T00:00:00.000Z',
        },
        administrator.session
      )
    ) as { readonly token: string };
    const ownerTokenCaller = { authorization: `Bearer ${issued.token}` };

    const taskA0 = await startAgentTask(core, workspaceId, owner.session, WORKER_AGENT, 'Hold A0.');
    const turnA0 = await workerTurn(host, taskA0);
    const sbxA0 = String(turnA0.place.spec.sandboxId);

    const taskB0 = await startAgentTask(
      core,
      workspaceId,
      ownerTokenCaller,
      WORKER_AGENT,
      'Hold B0.'
    );
    const turnB0 = await workerTurn(host, taskB0);
    expect(String(turnB0.place.spec.sandboxId)).not.toBe(sbxA0);

    // 2. Park 4 incompatible Turns (member, different person from both A0 and B0) at V1 capacity
    //    wait. Because they are parked at V1, activePrepCount drops back below maxConcurrentPreps
    //    while all 4 stay counted in waitingTurns.
    const parkedTasks: WorkerTask[] = [];
    for (let i = 0; i < 4; i += 1) {
      const parked = await startAgentTask(
        core,
        workspaceId,
        member.session,
        WORKER_AGENT,
        `Parked member Turn ${i + 1}.`
      );
      parkedTasks.push(parked);
    }
    for (const parked of parkedTasks) {
      await expect
        .poll(async () => {
          const read = await readTask(core, parked, member);
          return (read as { readonly startWait?: { readonly reason?: string } }).startWait?.reason;
        }, PATIENCE)
        .toBe('host_places_in_use');
    }

    // 3. Enqueue compatible Turn A1 (same owner as A0): MUST join A0 and complete BEFORE A0, B0,
    //    or any of the 4 V1-parked Turns end!
    const taskA1 = await startAgentTask(
      core,
      workspaceId,
      owner.session,
      PI_AGENT,
      'Join A0 past four V1-parked Turns.'
    );
    const turnA1 = await workerTurn(host, taskA1);
    expect(String(turnA1.place.spec.sandboxId)).toBe(sbxA0);
    ctrl.finish(taskA1.turnId);
    expect((await endOfTask(core, host, taskA1, owner)).status).toBe('completed');

    // 4. Fill remaining server-wide wait slots up to 20 total waiting Turns (4 parked at V1 + 16
    //    more incompatible member Turns = 20), then assert the 21st Turn is refused 409
    //    `scheduler_queue_full` (proving V1-parked Turns never escape the server wait cap).
    for (let i = 4; i < 20; i += 1) {
      const parked = await startAgentTask(
        core,
        workspaceId,
        member.session,
        WORKER_AGENT,
        `Parked member Turn ${i + 1}.`
      );
      parkedTasks.push(parked);
    }
    const thread21Id = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Work 21', visibility: 'workspace' },
        member.session
      )
    ).id as string;
    const refused21st = await core.call(
      'task.start',
      {
        workspaceId,
        threadId: thread21Id,
        agentId: WORKER_AGENT,
        input: '21st Turn must be refused scheduler_queue_full.',
      },
      member.session,
      randomUUID()
    );
    expect(refused21st.status).toBe(409);
    expect((refused21st.body as { readonly code?: string }).code).toBe('scheduler_queue_full');

    // 5. Interrupt all 20 waiting Turns and finish A0 + B0 -> 0 open Sandboxes.
    for (const parked of parkedTasks) {
      await core.call(
        'turn.interrupt',
        { workspaceId, threadId: parked.threadId, turnId: parked.turnId },
        member.session,
        randomUUID()
      );
    }
    ctrl.finish(taskA0.turnId);
    ctrl.finish(taskB0.turnId);
    expect((await endOfTask(core, host, taskA0, owner)).status).toBe('completed');
    expect((await endOfTask(core, host, taskB0, owner)).status).toBe('completed');
    await expect.poll(() => countOpenSandboxes(core, seed), PATIENCE).toBe(0);
    expect(host.failure).toBeUndefined();
    await host.disconnect();
    await core.stop();
  }, 240_000);

  it('exposes sandboxDrain on public turn.read and thread.dashboard for affected and neighbour Turns while draining, omits it for waiting and ended Turns, and keeps access refusals unchanged', async () => {
    // A-SBX-34: public turn.read and thread.dashboard draining projection
    const { workspaceId, owner, outsider } = seed.team;
    const { core, host } = await openMultiHarnessWorkers(seed, undefined, 1);
    const ctrl = makeControlledWorker(host);

    const readTurnView = async (task: WorkerTask) =>
      (await readTask(core, task, owner)) as {
        readonly status: string;
        readonly completedAt: string | null;
        readonly startWait?: { readonly reason: string; readonly since: string };
        readonly sandboxDrain?: { readonly state: string; readonly cutoffAt: string | null };
      };
    const readDashboardNow = async (task: WorkerTask) =>
      ok(
        await core.call(
          'thread.dashboard',
          { workspaceId: task.workspaceId, threadId: task.threadId },
          owner.session
        )
      ).now as {
        readonly turnId: string | null;
        readonly status: string;
        readonly startWait?: { readonly reason: string; readonly since: string };
        readonly sandboxDrain?: { readonly state: string; readonly cutoffAt: string | null };
      };

    const taskA = await startAgentTask(core, workspaceId, owner.session, WORKER_AGENT);
    const turnA = await workerTurn(host, taskA);
    const taskB = await startAgentTask(core, workspaceId, owner.session, PI_AGENT);
    const turnB = await workerTurn(host, taskB);
    expect(turnA.place.spec.sandboxId).toBe(turnB.place.spec.sandboxId);
    const sharedSandboxId = String(turnA.place.spec.sandboxId);

    // Accepting Sandbox exposes no sandboxDrain on either surface.
    expect((await readTurnView(taskA)).sandboxDrain).toBeUndefined();
    expect((await readDashboardNow(taskA)).sandboxDrain).toBeUndefined();
    expect((await readTurnView(taskB)).sandboxDrain).toBeUndefined();
    expect((await readDashboardNow(taskB)).sandboxDrain).toBeUndefined();

    // Hold turn.interrupt briefly so both affected Turn B and neighbour Turn A remain live while
    // durable Draining is recorded.
    let releaseInterrupts!: () => void;
    const interruptsHeld = new Promise<void>((resolve) => {
      releaseInterrupts = resolve;
    });
    const prevAnswer = host.answer;
    host.answer = async (command, ordinary) => {
      if (command.operation === 'turn.interrupt') {
        await interruptsHeld;
      }
      return prevAnswer(command, ordinary);
    };

    try {
      await restrictThread(core, workspaceId, owner, {
        target: taskA.threadId,
        readers: [owner],
        actions: ['thread.read', 'workspace.write'],
        agent: { agentId: WORKER_AGENT, actions: ['thread.read', 'workspace.write'] },
      });

      const refused = await turnB.tool('openkit-work', 'work_peer_list', {});
      expect(refused.status, refused.text).toBe(403);

      let expectedCutoff: string | null = null;
      await expect
        .poll(async () => {
          const sbx = (await listOpenExecutionSandboxesOffMain(core.dataRoot)).find(
            (s) => s.sandboxRuntimeId === sharedSandboxId
          );
          if (sbx?.drainState === 'draining' && sbx.drainCutoffAt) {
            expectedCutoff = sbx.drainCutoffAt;
            return true;
          }
          return false;
        }, PATIENCE)
        .toBe(true);
      expect(typeof expectedCutoff).toBe('string');

      // A Turn waiting for a Host place must expose startWait and never sandboxDrain.
      const taskC = await startAgentTask(core, workspaceId, owner.session, WORKER_AGENT);
      await expect
        .poll(async () => (await readTurnView(taskC)).startWait?.reason, PATIENCE)
        .toBe('host_places_in_use');

      const [turnViewA, dashNowA, turnViewB, dashNowB, turnViewC, dashNowC] = await Promise.all([
        readTurnView(taskA),
        readDashboardNow(taskA),
        readTurnView(taskB),
        readDashboardNow(taskB),
        readTurnView(taskC),
        readDashboardNow(taskC),
      ]);

      // Both affected Turn B and neighbour Turn A see the exact derived cutoff and no extra keys.
      expect(turnViewA.completedAt).toBeNull();
      expect(turnViewB.completedAt).toBeNull();
      expect(turnViewA.sandboxDrain).toEqual({ state: 'draining', cutoffAt: expectedCutoff });
      expect(Object.keys(turnViewA.sandboxDrain!).sort()).toEqual(['cutoffAt', 'state']);
      expect(dashNowA.sandboxDrain).toEqual({ state: 'draining', cutoffAt: expectedCutoff });
      expect(turnViewB.sandboxDrain).toEqual({ state: 'draining', cutoffAt: expectedCutoff });
      expect(dashNowB.sandboxDrain).toEqual({ state: 'draining', cutoffAt: expectedCutoff });

      // Waiting Turn C has no Sandbox, so sandboxDrain is absent on both turn.read and dashboard.
      expect(turnViewC.sandboxDrain).toBeUndefined();
      expect(dashNowC.startWait?.reason).toBe('host_places_in_use');
      expect(dashNowC.sandboxDrain).toBeUndefined();

      // Unauthorized user receives the same refusal as before on both public reads.
      const deniedTurn = await core.call('turn.read', { ...taskA }, outsider.session);
      const deniedDash = await core.call(
        'thread.dashboard',
        { workspaceId, threadId: taskA.threadId },
        outsider.session
      );
      expect([403, 404]).toContain(deniedTurn.status);
      expect([403, 404]).toContain(deniedDash.status);

      releaseInterrupts();
      expect((await endOfTask(core, host, taskA, owner)).status).toBe('interrupted');
      expect((await endOfTask(core, host, taskB, owner)).status).toBe('interrupted');

      // Gone on both public reads once the Turns end.
      expect((await readTurnView(taskA)).sandboxDrain).toBeUndefined();
      expect((await readDashboardNow(taskA)).sandboxDrain).toBeUndefined();
      expect((await readTurnView(taskB)).sandboxDrain).toBeUndefined();
      expect((await readDashboardNow(taskB)).sandboxDrain).toBeUndefined();

      // Waiting Turn C now starts in its own fresh Sandbox without sandboxDrain and completes.
      const turnC = await workerTurn(host, taskC);
      expect(turnC.place.spec.sandboxId).not.toBe(sharedSandboxId);
      expect((await readTurnView(taskC)).sandboxDrain).toBeUndefined();
      expect((await readDashboardNow(taskC)).sandboxDrain).toBeUndefined();
      ctrl.finish(taskC.turnId);
      expect((await endOfTask(core, host, taskC, owner)).status).toBe('completed');
    } finally {
      releaseInterrupts();
    }

    await expect.poll(() => countOpenSandboxes(core, seed), PATIENCE).toBe(0);
    expect(host.failure).toBeUndefined();
  }, 180_000);

  it('preserves sandboxDrain cutoff across Core restart, returns cutoffAt null on a damaged drain record without hiding Turn or dashboard, and skips Host reads when a Turn has no Sandbox', async () => {
    // A-SBX-34: restart durability, damaged drain fallback, and zero extra Host reads
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openMultiHarnessWorkers(seed, undefined, 2);
    const ctrl = makeControlledWorker(host);

    const readTurnView = async (activeCore: Core, task: WorkerTask) =>
      (await readTask(activeCore, task, owner)) as {
        readonly status: string;
        readonly completedAt: string | null;
        readonly sandboxDrain?: { readonly state: string; readonly cutoffAt: string | null };
      };
    const readDashboardNow = async (activeCore: Core, task: WorkerTask) =>
      ok(
        await activeCore.call(
          'thread.dashboard',
          { workspaceId: task.workspaceId, threadId: task.threadId },
          owner.session
        )
      ).now as {
        readonly turnId: string | null;
        readonly status: string;
        readonly sandboxDrain?: { readonly state: string; readonly cutoffAt: string | null };
      };

    const taskA = await startAgentTask(core, workspaceId, owner.session, WORKER_AGENT);
    const turnA = await workerTurn(host, taskA);
    const taskB = await startAgentTask(core, workspaceId, owner.session, PI_AGENT);
    const turnB = await workerTurn(host, taskB);
    expect(turnA.place.spec.sandboxId).toBe(turnB.place.spec.sandboxId);
    const sharedSandboxId = String(turnA.place.spec.sandboxId);

    // Put the Sandbox into durable Draining via unproved close of A while B stays live.
    const prevAnswer = host.answer;
    host.answer = async (command, ordinary) => {
      if (
        command.operation === 'session.close' &&
        String(command.body.launchId) === turnA.lineage.launchId
      ) {
        return {
          disposition: 'succeeded',
          body: { state: 'closed', childState: 'unknown', privateState: 'absent' },
        };
      }
      return prevAnswer(command, ordinary);
    };

    ok(await core.call('turn.interrupt', { ...taskA }, owner.session));
    expect((await endOfTask(core, host, taskA, owner)).status).toBe('interrupted');
    await expect
      .poll(() => readSandboxDrainState(core.dataRoot, sharedSandboxId), PATIENCE)
      .toBe('draining');

    const beforeTurnB = await readTurnView(core, taskB);
    const beforeDashB = await readDashboardNow(core, taskB);
    expect(beforeTurnB.sandboxDrain?.state).toBe('draining');
    const cutoffBeforeRestart = beforeTurnB.sandboxDrain?.cutoffAt ?? null;
    expect(typeof cutoffBeforeRestart).toBe('string');
    expect(beforeDashB.sandboxDrain).toEqual({
      state: 'draining',
      cutoffAt: cutoffBeforeRestart,
    });
    // Ended Turn A no longer shows sandboxDrain.
    expect((await readTurnView(core, taskA)).sandboxDrain).toBeUndefined();
    expect((await readDashboardNow(core, taskA)).sandboxDrain).toBeUndefined();

    // Keep B running during both reads. After a final report, recovery can end the Turn when
    // the damaged intent prevents Core from holding the Sandbox for its files.
    const drainKey = `sbx-drain:${sharedSandboxId}`;
    const nh = new Database(serverStoragePath(core.dataRoot, 'nanohost'));
    nh.pragma('busy_timeout = 5000');
    try {
      const row = nh
        .prepare(
          `SELECT intent_json AS intentJson FROM lifecycle_original_commits WHERE original_key = ?`
        )
        .get(drainKey) as { readonly intentJson: string } | undefined;
      const originalDrainJson = row?.intentJson;
      expect(typeof originalDrainJson).toBe('string');
      const updateDrain = nh.prepare(
        `UPDATE lifecycle_original_commits SET intent_json = ? WHERE original_key = ?`
      );
      updateDrain.run('{damaged-drain', drainKey);
      try {
        const damagedTurnB = await readTurnView(core, taskB);
        const damagedDashB = await readDashboardNow(core, taskB);
        expect(damagedTurnB.status).toBe('running');
        expect(damagedTurnB.sandboxDrain).toEqual({ state: 'draining', cutoffAt: null });
        expect(damagedDashB.turnId).toBe(taskB.turnId);
        expect(damagedDashB.status).toBe('running');
        expect(damagedDashB.sandboxDrain).toEqual({ state: 'draining', cutoffAt: null });
      } finally {
        updateDrain.run(originalDrainJson!, drainKey);
      }
    } finally {
      nh.close();
    }

    // Hold export of B's transcript so Core accepts B's final report and keeps Turn B live across
    // a real Core stop and restart while the Sandbox remains open and draining.
    const originalExported = host.exported;
    let exportRequested!: () => void;
    const isExportRequested = new Promise<void>((resolve) => {
      exportRequested = resolve;
    });
    let releaseExport!: () => void;
    const exportHeld = new Promise<null>((resolve) => {
      releaseExport = () => resolve(null);
    });
    host.exported = async () => {
      exportRequested();
      return exportHeld;
    };

    try {
      ctrl.finish(taskB.turnId);
      await isExportRequested;
      await core.stop();
    } finally {
      releaseExport();
    }
    await host.disconnect();

    const restarted = await startCore({
      dataRoot: core.dataRoot,
      mode: 'server',
      identified: true,
    });

    // Across Core restart, both turn.read and thread.dashboard report the exact same cutoffAt.
    const afterRestartTurnB = await readTurnView(restarted, taskB);
    const afterRestartDashB = await readDashboardNow(restarted, taskB);
    expect(afterRestartTurnB.completedAt).toBeNull();
    expect(afterRestartTurnB.sandboxDrain).toEqual({
      state: 'draining',
      cutoffAt: cutoffBeforeRestart,
    });
    expect(afterRestartDashB.sandboxDrain).toEqual({
      state: 'draining',
      cutoffAt: cutoffBeforeRestart,
    });

    // Reconnect with normal export and verify that sandboxDrain disappears when B ends.
    host.exported = originalExported;
    host.answer = prevAnswer;
    await host.connect();
    expect((await endOfTask(restarted, host, taskB, owner)).status).toBe('completed');
    expect((await readTurnView(restarted, taskB)).sandboxDrain).toBeUndefined();
    expect((await readDashboardNow(restarted, taskB)).sandboxDrain).toBeUndefined();
    await expect.poll(() => countOpenSandboxes(restarted, seed), PATIENCE).toBe(0);

    // Direct proof: the shared reader issues zero Host storage reads when a Turn has no Sandbox.
    const client = getCoreStorageClient(restarted.dataRoot);
    const readSpy = vi.spyOn(client, 'read');
    try {
      expect(
        await readLiveTurnSandboxDrainOffMain(restarted.dataRoot, {
          workspaceId,
          threadId: taskB.threadId,
          turn: null,
          isWorkerTurn: false,
          startWait: null,
        })
      ).toBeNull();
      expect(
        await readLiveTurnSandboxDrainOffMain(restarted.dataRoot, {
          workspaceId,
          threadId: taskB.threadId,
          turn: { id: taskB.turnId, status: 'completed', completedAt: new Date().toISOString() },
          isWorkerTurn: true,
          startWait: null,
        })
      ).toBeNull();
      expect(
        await readLiveTurnSandboxDrainOffMain(restarted.dataRoot, {
          workspaceId,
          threadId: taskB.threadId,
          turn: { id: taskB.turnId, status: 'running', completedAt: null },
          isWorkerTurn: false,
          startWait: null,
        })
      ).toBeNull();
      expect(
        await readLiveTurnSandboxDrainOffMain(restarted.dataRoot, {
          workspaceId,
          threadId: taskB.threadId,
          turn: { id: taskB.turnId, status: 'pending', completedAt: null },
          isWorkerTurn: true,
          startWait: { reason: 'host_places_in_use', since: new Date().toISOString() },
        })
      ).toBeNull();
      expect(readSpy).not.toHaveBeenCalled();
    } finally {
      readSpy.mockRestore();
    }

    expect(host.failure).toBeUndefined();
  }, 180_000);

  it('ordinary withdrawal of a shared mediated SSH grant keeps both co-resident Workers running while refusing their next uses', async () => {
    // A-VLT-21, A-VLT-22, A-SBX-46: revoking a shared external-handle grant stops neither Worker
    // because both retain equal live reach and no secret value was handed out, while both lose
    // mediated SSH access on their very next call.
    const { workspaceId, owner } = seed.team;
    const sshRoot = await copyRoot(seed.team.dataRoot);
    const sshSeed: WorkerSeed = {
      ...seed,
      team: { ...seed.team, dataRoot: sshRoot },
    };
    const sshKey = generateKeyPairSync('ed25519');
    const privatePem = sshKey.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
    const { grantId } = await storeApprovedSecretGrant(sshSeed, privatePem, 'external-handle');
    const sshDecl = {
      id: 'ssh',
      requirementId: 'ssh-key',
      required: true,
      visibility: 'external-handle',
      consumer: 'ssh-agent',
      purpose: 'Shared mediated SSH agent key for ordinary withdrawal check.',
    };
    const { core, host } = await openMultiHarnessWorkers(sshSeed, undefined, 1);
    await publishSandboxAgentSecrets(
      core,
      workspaceId,
      seed.team.administrator,
      [WORKER_AGENT, PI_AGENT],
      [sshDecl],
      [{ requirementId: 'ssh-key', vaultGrantId: grantId }]
    );
    const ctrl = makeControlledWorker(host);

    const taskA = await startAgentTask(core, workspaceId, owner.session, WORKER_AGENT);
    const turnA = await workerTurn(host, taskA);
    const taskB = await startAgentTask(core, workspaceId, owner.session, PI_AGENT);
    const turnB = await workerTurn(host, taskB);
    expect(turnA.place.spec.sandboxId).toBe(turnB.place.spec.sandboxId);

    // Both Workers sign with the shared mediated SSH key before withdrawal.
    const challenge = Buffer.from('shared-sandbox-ordinary-revoke-challenge-1226');
    const listA = await askCredentialHelper(turnA, 'ssh', {
      protocol: 'ssh-agent',
      operation: 'identities',
    });
    expect(listA.status).toBe(200);
    const keyBlob = (listA.body.identities as readonly { readonly keyBlob: string }[])[0]!.keyBlob;
    for (const turn of [turnA, turnB]) {
      const signed = await askCredentialHelper(turn, 'ssh', {
        protocol: 'ssh-agent',
        operation: 'sign',
        flags: 0,
        keyBlob,
        data: challenge.toString('base64'),
      });
      expect(signed.status).toBe(200);
      expect(
        verify(
          null,
          challenge,
          createPublicKey(sshKey.privateKey),
          Buffer.from(String(signed.body.signature), 'base64').subarray(-64)
        )
      ).toBe(true);
    }

    // Ordinary grant revocation stops neither Worker and reports no value-bearing holders.
    const revoked = ok(
      await core.call('vault.grant-revoke', { workspaceId, grantId }, owner.session)
    ) as {
      readonly keptByTurns: {
        readonly turns: readonly unknown[];
        readonly hiddenCount: number;
        readonly complete: boolean;
      };
    };
    expect(revoked.keptByTurns).toEqual({
      turns: [],
      hiddenCount: 0,
      complete: true,
    });

    // Both Workers' next SSH agent uses are refused immediately.
    for (const turn of [turnA, turnB]) {
      const refusedList = await askCredentialHelper(turn, 'ssh', {
        protocol: 'ssh-agent',
        operation: 'identities',
      });
      expect(refusedList).toEqual({
        status: 403,
        body: { code: 'credential_helper_unavailable', message: 'Credential unavailable.' },
      });
      const refusedSign = await askCredentialHelper(turn, 'ssh', {
        protocol: 'ssh-agent',
        operation: 'sign',
        flags: 0,
        keyBlob,
        data: challenge.toString('base64'),
      });
      expect(refusedSign).toEqual({
        status: 403,
        body: { code: 'credential_helper_unavailable', message: 'Credential unavailable.' },
      });
    }

    // Both co-resident Workers remain alive, unfenced, non-draining, and continue inference cleanly.
    expect((await turnA.infer('Worker A continues after ordinary SSH revocation.')).status).toBe(
      200
    );
    expect((await turnB.infer('Worker B continues after ordinary SSH revocation.')).status).toBe(
      200
    );
    const open = await listOpenExecutionSandboxesOffMain(core.dataRoot);
    expect(open).toHaveLength(1);
    expect(open[0]!.drainState).toBe('accepting');
    expect(open[0]!.tokenFenced).toBe(false);

    ctrl.finish(taskA.turnId);
    expect((await endOfTask(core, host, taskA, owner)).status).toBe('completed');
    await expect
      .poll(async () => {
        const sandboxes = await listOpenExecutionSandboxesOffMain(core.dataRoot);
        return sandboxes
          .find((s) => s.sandboxRuntimeId === open[0]!.sandboxRuntimeId)
          ?.participants.find((p) => p.turnId === taskA.turnId)?.state;
      }, PATIENCE)
      .toBe('disposed');
    expect((await turnB.infer('Continue after A leaves and the SSH grant is gone.')).status).toBe(
      200
    );
    ctrl.finish(taskB.turnId);
    expect((await endOfTask(core, host, taskB, owner)).status).toBe('completed');
    await expect.poll(() => countOpenSandboxes(core, sshSeed), PATIENCE).toBe(0);
    expect(host.failure).toBeUndefined();
    await host.disconnect();
    await core.stop();
  }, 180_000);
});
