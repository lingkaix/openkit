// openkit-test-platform: posix
/**
 * Real-Core end-to-end contract witnesses for Sprint S8 (Node 5): multiple Workers with different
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

import { randomUUID } from 'node:crypto';
import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { sha256Hex } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Core,
  copyRoot,
  disposeCores,
  ok,
  runRestoreCommand,
  startCore,
} from '../test-support/core-process.js';
import { restrictThread } from '../test-support/governed-change.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  activateImage,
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
  withdrawSecret,
} from '../test-support/worker-secret.js';
import { useTool } from '../test-support/worker-tools.js';
import { shutdownAllCoreStorageClients } from './core-write-entry.js';
import { listOpenExecutionSandboxesOffMain } from './execution-turn-storage-ops.js';
import { serverStoragePath } from './fs-layout.js';

const PI_AGENT = 'agent_pi';
const MULTI_HARNESS_REPORT = {
  contract: 'openkit-worker-v2',
  adapters: [
    { kind: 'codex', nativeVersion: '0.169.0', features: ['turn.steer'] },
    { kind: 'pi', nativeVersion: '1.5.2', features: ['turn.steer'] },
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
  const piPrep = await prepareImage(
    prepCore,
    prepHost,
    baseSeed.team.administrator,
    'agents/pi.agent.jsonc'
  );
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
  existingThreadId?: string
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
    await core.call('task.start', { workspaceId, threadId, input: words, agentId }, caller)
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

async function isStoredUnder(dataRoot: string, bytes: Buffer): Promise<boolean> {
  const entries = await readdir(dataRoot, { recursive: true, withFileTypes: true });
  for (const entry of entries) {
    if (entry.isFile() && (await readFile(join(entry.parentPath, entry.name))).includes(bytes)) {
      return true;
    }
  }
  return false;
}

async function editJsonFile(
  path: string,
  mutate: (doc: Record<string, unknown>) => void
): Promise<void> {
  const parsed = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
  mutate(parsed);
  await writeFile(path, JSON.stringify(parsed));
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

describe('Sprint S8 shared-Sandbox runtime end-to-end contract', () => {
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
    expect(await isStoredUnder(core.dataRoot, archiveA)).toBe(true);
    expect((await readTask(core, taskB, owner)).status).toBe('running');
    expect(await countOpenSandboxes(core, seed)).toBe(1);

    // Worker B's mediated inference still succeeds after Worker A disposed!
    const inferB = await turnB.infer('Confirm sibling B is alive.');
    expect(inferB.status, inferB.text).toBe(200);

    // 4. Worker B finishes cleanly -> B's files collected, Sandbox stops cleanly (0 open Sandboxes).
    ctrl.finish(taskB.turnId);
    const endedB = await endOfTask(core, host, taskB, owner);
    expect(endedB.status).toBe('completed');
    expect(await isStoredUnder(core.dataRoot, archiveB)).toBe(true);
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
      const { core, host } = await openMultiHarnessWorkers(
        seed,
        async (dataRoot) => {
          await editJsonFile(join(dataRoot, 'config', 'server.jsonc'), (doc) => {
            const nh = (doc.nanohost as Record<string, unknown> | undefined) ?? {};
            doc.nanohost = { ...nh, maxActiveTurnsPerSandbox: 1 };
          });
        },
        2
      );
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
    // A-SBX-29, A-SBX-44, design-s8-sharing-admission-1225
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

  it('stops surviving sibling on withdrawn shared runtime-env secret even after bringer disposed, and isolates runtime-file secrets while allowing live binding-replace', async () => {
    // A-VLT-13, A-VLT-22, A-SBX-46
    const { workspaceId, administrator, owner } = seed.team;

    // (a) Shared `runtime-env` secret: A and B share ONE Sandbox; A finishes and disposes (J1 -> J2)
    //     while B keeps running; revoking the grant matches historicalLaunchIds and stops B with proof!
    {
      const secretRoot = await copyRoot(seed.team.dataRoot);
      const secretSeed: WorkerSeed = {
        ...seed,
        team: { ...seed.team, dataRoot: secretRoot },
      };
      const envSecret: StoredSecret = await storeSecret(
        secretSeed,
        'shared-runtime-env-token-s8-1225',
        'runtime-env'
      );
      const decl = {
        id: 'github-environment',
        requirementId: 'github-token',
        required: true,
        visibility: 'runtime-env',
        targetEnvVarName: 'GH_TOKEN',
        purpose: 'Shared runtime-env test secret.',
      };
      const { core, host } = await openMultiHarnessWorkers(
        secretSeed,
        async (dataRoot) => {
          for (const file of ['agents/codex.agent.jsonc', 'agents/pi.agent.jsonc']) {
            await editJsonFile(join(dataRoot, 'config', file), (agent) => {
              const sbx = (agent.sandbox as Record<string, unknown> | undefined) ?? {};
              agent.sandbox = { ...sbx, credentialDeclarations: [decl] };
            });
          }
          await editJsonFile(
            join(dataRoot, 'workspaces', workspaceId, 'config', 'workspace.jsonc'),
            (doc) => {
              const ws = doc.workspace as Record<string, unknown>;
              ws.agents = [
                {
                  agentId: WORKER_AGENT,
                  credentialBindings: [
                    { requirementId: 'github-token', vaultGrantId: envSecret.grantId },
                  ],
                },
                {
                  agentId: PI_AGENT,
                  credentialBindings: [
                    { requirementId: 'github-token', vaultGrantId: envSecret.grantId },
                  ],
                },
              ];
            }
          );
        },
        1
      );
      const ctrl = makeControlledWorker(host);

      const taskA = await startAgentTask(core, workspaceId, owner.session, WORKER_AGENT);
      const turnA = await workerTurn(host, taskA);
      const taskB = await startAgentTask(core, workspaceId, owner.session, PI_AGENT);
      const turnB = await workerTurn(host, taskB);
      expect(turnA.place.spec.sandboxId).toBe(turnB.place.spec.sandboxId);

      // Finish and dispose bringer Worker A while sibling Worker B stays running!
      ctrl.finish(taskA.turnId);
      expect((await endOfTask(core, host, taskA, owner)).status).toBe('completed');
      await expect
        .poll(async () => {
          const open = await listOpenExecutionSandboxesOffMain(core.dataRoot);
          const participants = open[0]?.participants ?? [];
          return {
            active: participants.filter((p) => p.state !== 'disposed').length,
            disposed: participants.filter((p) => p.state === 'disposed').length,
          };
        }, PATIENCE)
        .toEqual({ active: 1, disposed: 1 });

      // Now revoke the grant — must match `historicalLaunchIds` and stop sibling Worker B + Sandbox!
      ok(await withdrawSecret(core, secretSeed, envSecret, 'vault.grant-revoke'));
      expect(await countOpenSandboxes(core, secretSeed)).toBe(0);
      expect((await endOfTask(core, host, taskB, owner)).status).toBe('interrupted');
      await host.disconnect();
      await core.stop();
    }

    // (b) `runtime-file` secret: two Workers get SEPARATE Sandboxes, and live `vault.binding-replace`
    //     rotates Worker A's secret file without stopping Worker A or disturbing Worker B!
    {
      const fileRoot = await copyRoot(seed.team.dataRoot);
      const fileSeed: WorkerSeed = {
        ...seed,
        team: { ...seed.team, dataRoot: fileRoot },
      };
      const fileSecret: StoredSecret = await storeSecret(
        fileSeed,
        'runtime-file-secret-v1-s8-1225',
        'runtime-file'
      );
      const decl = {
        id: 'github-environment',
        requirementId: 'github-token',
        required: true,
        visibility: 'runtime-file',
        targetPath: SECRET_FILE,
        purpose: 'Isolated runtime-file secret.',
      };
      const { core, host } = await openMultiHarnessWorkers(
        fileSeed,
        async (dataRoot) => {
          await editJsonFile(join(dataRoot, 'config', 'agents/codex.agent.jsonc'), (agent) => {
            const sbx = (agent.sandbox as Record<string, unknown> | undefined) ?? {};
            agent.sandbox = { ...sbx, credentialDeclarations: [decl] };
          });
          await editJsonFile(
            join(dataRoot, 'workspaces', workspaceId, 'config', 'workspace.jsonc'),
            (doc) => {
              const ws = doc.workspace as Record<string, unknown>;
              ws.agents = [
                {
                  agentId: WORKER_AGENT,
                  credentialBindings: [
                    { requirementId: 'github-token', vaultGrantId: fileSecret.grantId },
                  ],
                },
              ];
            }
          );
        },
        2
      );
      const ctrl = makeControlledWorker(host);
      const task1 = await startAgentTask(core, workspaceId, owner.session, WORKER_AGENT);
      const turn1 = await workerTurn(host, task1);
      const task2 = await startAgentTask(core, workspaceId, owner.session, WORKER_AGENT);
      const turn2 = await workerTurn(host, task2);
      expect(turn1.place.spec.sandboxId).not.toBe(turn2.place.spec.sandboxId);

      // Rotate and live-replace secret file on Worker 1!
      ok(
        await core.call(
          'vault.secret-rotate',
          {
            workspaceId,
            referenceId: fileSecret.referenceId,
            material: 'runtime-file-secret-v2-s8-1225',
          },
          administrator.session,
          randomUUID()
        )
      );
      const plans = ok(
        await core.call('vault.injection-plan-list', { workspaceId }, administrator.session)
      ).items as readonly { readonly planId: string }[];
      const plan1 = plans.find((p) => p.planId.startsWith(`plan_${turn1.package.snapshotId}_`));
      expect(plan1).toBeDefined();
      const receipts = ok(
        await core.call('vault.injection-receipt-list', { workspaceId }, administrator.session)
      ).items as readonly { readonly planId: string; readonly receiptId: string }[];
      const receipt1 = receipts.find((r) => r.planId === plan1!.planId);
      expect(receipt1).toBeDefined();
      const replaceRequestId = randomUUID();
      ok(
        await core.call(
          'vault.binding-replace',
          {
            workspaceId,
            bindingThreadId: task1.threadId,
            planId: plan1!.planId,
            expectedReceiptId: receipt1!.receiptId,
            materialVersion: 2,
            requestId: replaceRequestId,
          },
          administrator.session,
          replaceRequestId
        )
      );
      expect(turn1.place.secretFiles.get(SECRET_FILE)).toBe('runtime-file-secret-v2-s8-1225');
      expect((await readTask(core, task1, owner)).status).toBe('running');
      expect((await readTask(core, task2, owner)).status).toBe('running');

      ctrl.finish(task1.turnId);
      ctrl.finish(task2.turnId);
      expect((await endOfTask(core, host, task1, owner)).status).toBe('completed');
      expect((await endOfTask(core, host, task2, owner)).status).toBe('completed');
      await expect.poll(() => countOpenSandboxes(core, fileSeed), PATIENCE).toBe(0);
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

  it('automatically ends a Draining Sandbox past cutoff on Core restart without any manual begin-stop (6fea68ab #10)', async () => {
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

  it('automatically settles a Draining Sandbox restored from a real deployment backup past cutoff without any manual begin-stop (9967722a #8)', async () => {
    // A-SBX-34, A-SBX-37, A-SBX-52, 9967722a #8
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
        restoredRoot
      );
      expect(restoreRes.code, restoreRes.output).toBe(0);

      // Backdate the durable sbx-drain intent in restored nanohost.sqlite before booting restored Core.
      backdateDrainCutoff(restoredRoot, sharedSandboxId);

      // Wire restored Core to a Host continuing the same Epoch (holding the Draining Sandbox) so
      // restored Core must drive real begin-stop -> sandbox.delete -> complete-stop automatically.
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
      await restoredHost.connect();

      // ZERO manual begin-stop calls — restored Core settles the Draining Sandbox automatically!
      await expect.poll(() => countOpenSandboxes(restoredCore, seed), PATIENCE).toBe(0);

      // Fresh work completes cleanly on the restored deployment!
      const fresh = await startTask(restoredCore, workspaceId, owner);
      expect((await endOfTask(restoredCore, restoredHost, fresh, owner)).status).toBe('completed');
      await expect.poll(() => countOpenSandboxes(restoredCore, seed), PATIENCE).toBe(0);
      expect(restoredHost.failure).toBeUndefined();

      await restoredHost.disconnect();
      await restoredCore.stop();
    } finally {
      await shutdownAllCoreStorageClients();
      await rm(dirname(backupCopy), { recursive: true, force: true });
    }
  }, 240_000);

  it('keeps startWait truthful when a Turn can join an open shared Sandbox on a 1-slot Host (6fea68ab)', async () => {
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

  it('places an Agent whose Worker image digest changed into a new Sandbox while the old Sandbox finishes (6fea68ab)', async () => {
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
    const updatedPrep = await prepareImage(core, host, administrator, 'agents/pi.agent.jsonc', {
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

  it('reports earlier_worker_ending during storageRelease and never host_places_in_use for a queued sibling (6fea68ab)', async () => {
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
});
