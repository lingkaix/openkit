// openkit-test-platform: posix
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { GRANT_VALUE_HANDOUT_DISCLOSURE } from '@openkit/app-api-schemas';
import { allocateEntityId } from '@openkit/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Core,
  copyRoot,
  disposeCores,
  ok,
  type Person,
  startCore,
} from '../test-support/core-process.js';
import { restrictThread } from '../test-support/governed-change.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import { closeAgents, connectAgent, issueToken } from '../test-support/outside-agent.js';
import {
  accepted,
  completeTurn,
  endOfTask,
  seedWorkers,
  startTask,
  type WorkerSeed,
  type WorkerTurn,
  workerTurn,
} from '../test-support/outside-host.js';
import {
  countOpenSandboxes,
  type DeclaredSecret,
  openWorkersWithSecret,
  openWorkersWithSecrets,
  SECRET_FILE,
  storeSecret,
  takeSecretFromAgent,
} from '../test-support/worker-secret.js';
import { skillOperator } from '../test-support/workspace-skills.js';

/*
 * Acceptance contract tests for the two kinds of credential withdrawal (`credential-withdraw-modes-1224`):
 * ordinary vs emergency revocation, withdrawal preview with private-Thread counting, who may do the
 * emergency withdrawal, Workspace owner rights (A-IDN-21), grant hand-out disclosure,
 * running-memory redaction after ordinary withdrawal (A-VLT-30), unbound and locked-Vault erasure, and
 * uncollected file closure on grant vs secret withdrawal and short Host outages.
 */

const PATIENCE = { timeout: 45_000, interval: 150 };
const KEY = generateKeyPairSync('ed25519');
const PRIVATE_KEY = KEY.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
const CLEAN = Buffer.from('OPENKIT_ARCHIVE_V1\nfile:report.md\ncontent:clean work\n');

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

async function encryptedFiles(dataRoot: string, referenceId: string): Promise<string[]> {
  const dir = join(dataRoot, 'server', 'vault', 'entries', referenceId);
  if (!existsSync(dir)) return [];
  return (await readdir(dir)).filter((name) => name.endsWith('.enc')).sort();
}

async function storedBytes(core: Core): Promise<Buffer> {
  const entries = await readdir(core.dataRoot, { recursive: true, withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile());
  return Buffer.concat(
    await Promise.all(files.map(({ parentPath, name }) => readFile(join(parentPath, name))))
  );
}

async function issueWorkspaceToken(
  core: Core,
  administrator: Person,
  workspaceId: string,
  ownerUserId: string
): Promise<Readonly<Record<string, string>>> {
  const { token } = ok(
    await core.call(
      'token.create',
      {
        scope: 'workspace',
        workspaceIds: [workspaceId],
        ownerUserId,
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      },
      administrator.session
    )
  );
  return { authorization: `Bearer ${token}` };
}

describe('two kinds of credential withdrawal', () => {
  // Acceptance #10, #13, #14 (A-IDN-21, A-VLT-13)
  it('enforces Workspace owner rights, who may withdraw in an emergency, and grant hand-out disclosure', async () => {
    const dataRoot = await copyRoot(seed.team.dataRoot);
    const core = await startCore({ dataRoot, mode: 'server', identified: true });
    const { workspaceId, administrator, owner, member, outsider } = seed.team;

    const createSecret = async (secretKind = 'github-token') =>
      ok(
        await core.call(
          'vault.secret-create',
          { workspaceId, secretKind, material: `secret-${randomUUID()}` },
          administrator.session
        )
      ) as { referenceId: string };

    // Case 13: grant list and grant requests disclose value hand-out on hand-out paths only.
    const disclosureSecret = await createSecret('github-token');
    const gatewayGrant = ok(
      await core.call(
        'vault.grant-create',
        { workspaceId, referenceId: disclosureSecret.referenceId, injectionPath: 'gateway-only' },
        administrator.session
      )
    ) as { grantId: string };
    const envGrant = ok(
      await core.call(
        'vault.grant-create',
        { workspaceId, referenceId: disclosureSecret.referenceId, injectionPath: 'runtime-env' },
        administrator.session
      )
    ) as { grantId: string };
    const fileGrant = ok(
      await core.call(
        'vault.grant-create',
        { workspaceId, referenceId: disclosureSecret.referenceId, injectionPath: 'runtime-file' },
        administrator.session
      )
    ) as { grantId: string };

    const listedGrants = ok(await core.call('vault.grant-list', { workspaceId }, owner.session))
      .items as {
      grantId: string;
      handsOutSecretValue: boolean;
      valueDisclosure: string | null;
    }[];
    const byGrantId = new Map(listedGrants.map((item) => [item.grantId, item]));
    expect(byGrantId.get(gatewayGrant.grantId)).toMatchObject({
      handsOutSecretValue: false,
      valueDisclosure: null,
    });
    for (const id of [envGrant.grantId, fileGrant.grantId]) {
      expect(byGrantId.get(id)).toMatchObject({
        handsOutSecretValue: true,
        valueDisclosure: GRANT_VALUE_HANDOUT_DISCLOSURE,
      });
    }

    const threadId = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Disclosure requests', visibility: 'workspace' },
        owner.session
      )
    ).id as string;
    const tokenReqId = randomUUID();
    const tokenRequest = ok(
      await core.call(
        'vault.grant-request',
        {
          workspaceId,
          threadId,
          requestId: tokenReqId,
          terms: {
            referenceId: disclosureSecret.referenceId,
            ownerScope: 'workspace',
            lifetime: 'workspace',
            injectionPath: 'runtime-token',
          },
        },
        owner.session,
        tokenReqId
      )
    );
    expect(tokenRequest).toMatchObject({
      handsOutSecretValue: true,
      valueDisclosure: GRANT_VALUE_HANDOUT_DISCLOSURE,
    });
    const sshReqId = randomUUID();
    const sshRequest = ok(
      await core.call(
        'vault.grant-request',
        {
          workspaceId,
          threadId,
          requestId: sshReqId,
          terms: {
            referenceId: disclosureSecret.referenceId,
            ownerScope: 'workspace',
            lifetime: 'workspace',
            injectionPath: 'external-handle',
          },
        },
        owner.session,
        sshReqId
      )
    );
    expect(sshRequest).toMatchObject({
      handsOutSecretValue: false,
      valueDisclosure: null,
    });

    // Case 14: plain member and owner of another Workspace are refused for preview and both kinds.
    ok(await core.call('workspace.create', { name: 'Outsider own workspace' }, outsider.session));
    const ownerSecretOrdinary = await createSecret();
    const ownerGrantOrdinary = ok(
      await core.call(
        'vault.grant-create',
        {
          workspaceId,
          referenceId: ownerSecretOrdinary.referenceId,
          injectionPath: 'gateway-only',
        },
        administrator.session
      )
    ) as { grantId: string };
    const ownerSecretEmergency = await createSecret();

    const missingReferenceId = allocateEntityId('vault');
    const missingGrantId = allocateEntityId('grant');
    const missingWorkspaceId = allocateEntityId('ws');
    for (const caller of [member.session, outsider.session]) {
      for (const [operation, existingInput, missingInput] of [
        [
          'vault.withdrawal-preview',
          { workspaceId, referenceId: ownerSecretOrdinary.referenceId },
          { workspaceId, referenceId: missingReferenceId },
        ],
        [
          'vault.grant-revoke',
          { workspaceId, grantId: ownerGrantOrdinary.grantId },
          { workspaceId, grantId: missingGrantId },
        ],
        [
          'vault.secret-revoke',
          { workspaceId, referenceId: ownerSecretOrdinary.referenceId },
          { workspaceId, referenceId: missingReferenceId },
        ],
        [
          'vault.secret-emergency-revoke',
          { workspaceId, referenceId: ownerSecretEmergency.referenceId },
          { workspaceId, referenceId: missingReferenceId },
        ],
      ] as const) {
        const reply = await core.call(operation, existingInput, caller);
        const missingReply = await core.call(operation, missingInput, caller);
        expect(reply.status, `${operation} for unauthorized user`).toBe(403);
        expect(reply.body.code).not.toBe('human_session_required');
        // No right and does not exist produce the exact same refusal (no existence leak).
        expect(missingReply.status).toBe(reply.status);
        expect(missingReply.body).toEqual(reply.body);
      }
      const missingWorkspaceReply = await core.call(
        'vault.withdrawal-preview',
        { workspaceId: missingWorkspaceId, referenceId: missingReferenceId },
        caller
      );
      expect(missingWorkspaceReply.status).toBe(403);
      expect(missingWorkspaceReply.body.code).not.toBe('human_session_required');
    }

    // Case 10: an administrator Token with the operations delegation works for the preview and both
    // kinds. A Token whose person has the right learns the way out of the emergency withdrawal. Every
    // other Token gets the ordinary refusal.
    const ownerToken = await issueWorkspaceToken(core, administrator, workspaceId, owner.userId);
    const plainAdminToken = { authorization: `Bearer ${seed.team.setup.token}` };
    const memberToken = await issueWorkspaceToken(core, administrator, workspaceId, member.userId);
    const emergency = { workspaceId, referenceId: ownerSecretEmergency.referenceId };
    const ordinaryRefusal = (
      await core.call('vault.secret-emergency-revoke', emergency, member.session)
    ).body;
    const wayOut = {
      code: 'human_session_required',
      message:
        'This Token cannot do an emergency withdrawal. Sign in to OpenKit in the Web and choose the emergency withdrawal there, or use an administrator Token with the operations delegation.',
    };

    for (const tokenCaller of [memberToken, plainAdminToken]) {
      const refused = await core.call('vault.secret-emergency-revoke', emergency, tokenCaller);
      expect(refused.status).toBe(403);
      expect(refused.body).toEqual(ordinaryRefusal);
    }
    const ownerRefused = await core.call('vault.secret-emergency-revoke', emergency, ownerToken);
    expect(ownerRefused.status).toBe(403);
    expect(ownerRefused.body).toMatchObject(wayOut);

    // Ordinary Workspace token and non-delegated admin token are refused for preview and ordinary withdrawal.
    for (const tokenCaller of [ownerToken, plainAdminToken]) {
      for (const [operation, input] of [
        ['vault.withdrawal-preview', emergency],
        ['vault.grant-revoke', { workspaceId, grantId: ownerGrantOrdinary.grantId }],
        ['vault.secret-revoke', { workspaceId, referenceId: ownerSecretOrdinary.referenceId }],
      ] as const) {
        const reply = await core.call(operation, input, tokenCaller);
        expect(reply.status, `${operation} for non-delegated token`).toBe(403);
        expect(reply.body.code).not.toBe('human_session_required');
      }
    }

    // Over /mcp a person's Token gets the same two answers, and an administrator Token has no entry.
    const adminToken = await skillOperator(core, seed.team);
    for (const [person, answer] of [
      [owner, wayOut],
      [member, { code: ordinaryRefusal.code, message: ordinaryRefusal.message }],
    ] as const) {
      const { token } = await issueToken(core, administrator, person, { scope: 'user' });
      const agent = await connectAgent(core, token);
      const refused = await agent.call('vault.secret-emergency-revoke', emergency);
      expect(refused.refused).toBe(true);
      expect(refused.answer).toMatchObject({ ...answer, status: 403 });
      const found = await agent.use('openkit_search', { query: 'vault.secret-emergency-revoke' });
      expect(found.texts[0]).not.toContain('"id":"vault.secret-emergency-revoke"');
    }
    const noEntry = await core.request(
      '/mcp',
      { headers: { 'content-type': 'application/json' }, body: '{}' },
      adminToken
    );
    expect(noEntry.status).toBe(403);
    expect(noEntry.body.error.code).toBe('core.auth.scope_forbidden');

    const stillActive = ok(await core.call('vault.reference-list', { workspaceId }, owner.session))
      .items as { referenceId: string; status: string }[];
    expect(
      stillActive.find((item) => item.referenceId === ownerSecretEmergency.referenceId)?.status
    ).toBe('active');

    // The delegated administrator Token previews and withdraws in an emergency, and Audit names it.
    const tokenSecret = await createSecret();
    const byToken = { workspaceId, referenceId: tokenSecret.referenceId };
    ok(await core.call('vault.withdrawal-preview', byToken, adminToken));
    expect(ok(await core.call('vault.secret-emergency-revoke', byToken, adminToken))).toMatchObject(
      {
        status: 'revoked',
        storedValueErased: true,
        stillMayHave: { turns: [], hiddenCount: 0, complete: true },
      }
    );
    const { items: credentials } = ok(
      await core.call('credential.list', {}, administrator.session)
    );
    const { id: adminTokenId } = credentials.find(
      ({ record }: { record?: { scope: string } }) => record?.scope === 'server-admin'
    );
    const { auditEvents } = ok(
      await core.call('audit.workspace-list', { workspaceId, limit: 100 }, administrator.session)
    );
    expect(
      auditEvents.filter(
        ({ action }: { action: string }) => action === 'vault.secret-emergency-revoke'
      )
    ).toMatchObject([
      {
        outcome: 'succeeded',
        resource: `vault-reference:${tokenSecret.referenceId}`,
        actor: {
          kind: 'integration',
          id: adminTokenId,
          responsibleUserId: administrator.userId,
        },
        authentication: { credentialKind: 'token', credentialId: adminTokenId },
      },
    ]);

    // Ordinary withdrawal with the delegated admin token works.
    expect(
      ok(
        await core.call(
          'vault.grant-revoke',
          { workspaceId, grantId: ownerGrantOrdinary.grantId },
          adminToken
        )
      ).status
    ).toBe('revoked');
    expect(
      ok(
        await core.call(
          'vault.secret-revoke',
          { workspaceId, referenceId: ownerSecretOrdinary.referenceId },
          adminToken
        )
      ).status
    ).toBe('revoked');

    // Workspace owner in own session can preview and withdraw in both ordinary and emergency kinds.
    const ownerOwnSecret = await createSecret();
    const ownerOwnGrant = ok(
      await core.call(
        'vault.grant-create',
        { workspaceId, referenceId: ownerOwnSecret.referenceId, injectionPath: 'gateway-only' },
        administrator.session
      )
    ) as { grantId: string };
    expect(
      ok(
        await core.call(
          'vault.grant-revoke',
          { workspaceId, grantId: ownerOwnGrant.grantId },
          owner.session
        )
      ).status
    ).toBe('revoked');
    expect(
      ok(
        await core.call(
          'vault.secret-revoke',
          { workspaceId, referenceId: ownerOwnSecret.referenceId },
          owner.session
        )
      ).status
    ).toBe('revoked');

    // Workspace owner in own session can preview and run emergency withdrawal.
    ok(
      await core.call(
        'vault.withdrawal-preview',
        { workspaceId, referenceId: ownerSecretEmergency.referenceId },
        owner.session
      )
    );
    const ownerEmergency = ok(
      await core.call(
        'vault.secret-emergency-revoke',
        { workspaceId, referenceId: ownerSecretEmergency.referenceId },
        owner.session
      )
    );
    expect(ownerEmergency).toMatchObject({
      status: 'revoked',
      storedValueErased: true,
      stillMayHave: { turns: [], hiddenCount: 0, complete: true },
    });
  }, 120_000);

  // Acceptance #11: preview matches operations, counts unreadable Threads in hiddenCount, changes nothing, and Audit has no Thread IDs.
  it('counts Workers in unreadable private Threads in preview, ordinary, emergency, and leaves Thread IDs out of Audit', async () => {
    const secret = await storeSecret(seed, `private-secret-${randomUUID()}`, 'runtime-file');
    const { core, host } = await openWorkersWithSecret(seed, secret);
    const { workspaceId, owner, administrator } = seed.team;
    const restrictedThreadId = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Owner restricted thread', visibility: 'workspace' },
        owner.session
      )
    ).id as string;

    let started = () => {};
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    let interrupt = () => {};
    const interrupted = new Promise<void>((resolve) => {
      interrupt = resolve;
    });
    host.answer = ({ operation }) => {
      if (operation === 'turn.interrupt') interrupt();
      return undefined;
    };
    host.worker = async (turn) => {
      await turn.start();
      started();
      await interrupted;
      accepted(await turn.finish());
    };

    const task = await startTask(core, workspaceId, owner, restrictedThreadId);
    await workerTurn(host, task);
    await running;
    await restrictThread(core, workspaceId, owner, {
      target: restrictedThreadId,
      readers: [owner],
    });

    // Owner reads their restricted Thread -> sees the Turn explicitly.
    const ownerPreview = ok(
      await core.call(
        'vault.withdrawal-preview',
        { workspaceId, referenceId: secret.referenceId },
        owner.session
      )
    );
    expect(ownerPreview.workersWithValue).toEqual({
      turns: [{ threadId: task.threadId, turnId: task.turnId }],
      hiddenCount: 0,
      complete: true,
    });
    expect(ownerPreview.affectedAgentsAndTools).toEqual([
      expect.objectContaining({ kind: 'agent', id: 'agent_codex_host' }),
    ]);

    // Administrator cannot read the restricted Thread -> sees hiddenCount: 1, zero Thread IDs.
    const adminPreview = ok(
      await core.call(
        'vault.withdrawal-preview',
        { workspaceId, referenceId: secret.referenceId },
        administrator.session
      )
    );
    expect(adminPreview.workersWithValue).toEqual({
      turns: [],
      hiddenCount: 1,
      complete: true,
    });

    // Preview changed nothing: secret is still active.
    const refs = ok(await core.call('vault.reference-list', { workspaceId }, owner.session))
      .items as { referenceId: string; status: string }[];
    expect(refs.find((item) => item.referenceId === secret.referenceId)?.status).toBe('active');

    // Ordinary withdrawal by administrator reports the same hiddenCount: 1 without naming the Thread.
    const ordinary = ok(
      await core.call(
        'vault.secret-revoke',
        { workspaceId, referenceId: secret.referenceId },
        administrator.session
      )
    );
    expect(ordinary.keptByTurns).toEqual({
      turns: [],
      hiddenCount: 1,
      complete: true,
    });

    // Emergency withdrawal by administrator stops the Worker and reports stoppedTurns.hiddenCount: 1.
    const emergency = ok(
      await core.call(
        'vault.secret-emergency-revoke',
        { workspaceId, referenceId: secret.referenceId },
        administrator.session
      )
    );
    expect(emergency.stoppedTurns).toEqual({
      turns: [],
      hiddenCount: 1,
      complete: true,
    });
    expect(emergency.stillMayHave).toEqual({
      turns: [],
      hiddenCount: 0,
      complete: true,
    });
    expect(await countOpenSandboxes(core, seed)).toBe(0);

    // Audit event `vault.holders-stopped` carries counts only and zero Thread IDs or names.
    const audit = ok(
      await core.call('audit.workspace-list', { workspaceId }, administrator.session)
    ).auditEvents as { action: string; summary: string }[];
    const holdersAudit = audit.find((event) => event.action === 'vault.holders-stopped');
    expect(holdersAudit?.summary).toContain('1 stopped, 0 remaining');
    expect(holdersAudit?.summary).not.toContain(restrictedThreadId);
    expect(holdersAudit?.summary).not.toContain('Owner restricted thread');
  }, 120_000);

  // Acceptance #7: emergency withdrawal stops Workers holding the secret value across multiple grants/versions and leaves SSH-only Worker running.
  it('emergency withdrawal stops Workers holding earlier versions and credential-program values while leaving SSH-only Workers running', async () => {
    const secretValV1 = `v1-secret-${randomUUID()}`;
    const secretValV2 = `v2-secret-${randomUUID()}`;
    const gitV1 = JSON.stringify({ username: 'bot', password: secretValV1 });
    const gitV2 = JSON.stringify({ username: 'bot', password: secretValV2 });
    const sshDecl: DeclaredSecret = {
      id: 'ssh-only',
      material: PRIVATE_KEY,
      way: { visibility: 'external-handle', consumer: 'ssh-agent' },
    };
    const gitDecl: DeclaredSecret = {
      id: 'git-prog',
      material: gitV1,
      way: {
        visibility: 'runtime-token',
        consumer: 'credential-helper',
        helper: { protocol: 'git', scheme: 'https', host: 'git.example.test' },
      },
    };
    const opened = await openWorkersWithSecrets(seed, [gitDecl, sshDecl]);
    const { core, host, stored } = opened;
    await host.disconnect();
    host.capacity = 2;
    await host.connect();
    const { workspaceId, owner, administrator } = seed.team;
    const gitRefId = stored.get('git-prog')!.referenceId;

    const ask = async (turn: WorkerTurn, declarationId: string, request: object) => {
      const { status, text } = await turn.control('credential-helper', {
        lineage: turn.lineage,
        declarationId,
        request,
      });
      return { status, body: JSON.parse(text) };
    };
    const askGit = {
      protocol: 'git',
      operation: 'get',
      attributes: { protocol: 'https', host: 'git.example.test' },
    };
    const askSsh = { protocol: 'ssh-agent', operation: 'identities' };

    // Worker 1 asks for git v1 (runtime-token), then we rotate to v2 and start Worker 2 which uses ONLY SSH agent.
    let worker1Asked = () => {};
    const gotGitV1 = new Promise<void>((resolve) => {
      worker1Asked = resolve;
    });
    let worker2Asked = () => {};
    const gotSshOnly = new Promise<void>((resolve) => {
      worker2Asked = resolve;
    });
    let releaseWorker2 = () => {};
    const letWorker2End = new Promise<void>((resolve) => {
      releaseWorker2 = resolve;
    });
    const interruptedByTurn = new Map<string, () => void>();
    host.answer = ({ operation, body }) => {
      if (operation === 'turn.interrupt' && typeof body.turnId === 'string') {
        interruptedByTurn.get(body.turnId)?.();
      }
      return undefined;
    };

    let workerIndex = 0;
    host.worker = async (turn) => {
      const mine = workerIndex++;
      await turn.start();
      if (mine === 0) {
        expect((await ask(turn, 'git-prog', askGit)).status).toBe(200);
        worker1Asked();
        await new Promise<void>((resolve) => interruptedByTurn.set(turn.lineage.turnId, resolve));
        accepted(await turn.finish());
        return;
      }
      expect((await ask(turn, 'ssh-only', askSsh)).status).toBe(200);
      worker2Asked();
      await letWorker2End;
      accepted(await turn.finish());
    };

    const task1 = await startTask(core, workspaceId, owner);
    await gotGitV1;
    // Rotate git-prog to v2 so Worker 1 holds an earlier version.
    ok(
      await core.call(
        'vault.secret-rotate',
        { workspaceId, referenceId: gitRefId, material: gitV2 },
        administrator.session
      )
    );
    const task2 = await startTask(core, workspaceId, owner);
    await gotSshOnly;

    const emergency = ok(
      await core.call(
        'vault.secret-emergency-revoke',
        { workspaceId, referenceId: gitRefId },
        administrator.session
      )
    );
    expect(emergency.stoppedTurns).toEqual({
      turns: [{ threadId: task1.threadId, turnId: task1.turnId }],
      hiddenCount: 0,
      complete: true,
    });
    expect(emergency.stillMayHave).toEqual({ turns: [], hiddenCount: 0, complete: true });
    expect((await endOfTask(core, host, task1, owner)).status).toBe('interrupted');

    // Worker 2 never got the git secret (only SSH agent) and completes normally.
    expect(await countOpenSandboxes(core, seed)).toBe(1);
    releaseWorker2();
    expect((await endOfTask(core, host, task2, owner)).status).toBe('completed');
  }, 120_000);

  // Acceptance #15 (A-VLT-30): after ordinary withdrawal, running Worker repeating the secret in reply & file leaks nothing.
  it('keeps an ordinary-withdrawn secret out of Thread replies, collected files, and Workspace export for a running Worker', async () => {
    const secretVal = `running-memory-secret-${randomUUID()}`;
    const secret = await storeSecret(seed, secretVal, 'runtime-file');
    const { core, host } = await openWorkersWithSecret(seed, secret);
    const { workspaceId, owner, administrator } = seed.team;

    let started = () => {};
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    let resume = () => {};
    const proceed = new Promise<void>((resolve) => {
      resume = resolve;
    });
    host.worker = async (turn) => {
      await turn.start();
      started();
      await proceed;
      turn.say(`Done with ${secretVal}.`);
      host.leave(turn, Buffer.from(`content:leaked=${secretVal}\n`));
      accepted(await turn.finish());
    };

    const task = await startTask(core, workspaceId, owner);
    await workerTurn(host, task);
    await running;

    ok(
      await core.call(
        'vault.secret-revoke',
        { workspaceId, referenceId: secret.referenceId },
        administrator.session
      )
    );
    resume();

    const end = await endOfTask(core, host, task, owner);
    expect(end).toMatchObject({
      status: 'failed',
      error: { code: 'worker_files_contain_secret' },
    });
    const itemsReply = await core.call(
      'thread.items',
      { workspaceId, threadId: task.threadId, limit: 100 },
      owner.session
    );
    ok(itemsReply);
    expect(itemsReply.raw).not.toContain(secretVal);
    expect(JSON.stringify(end)).not.toContain(secretVal);
    const exported = ok(
      await core.call('workspace.export', { workspaceId }, administrator.session)
    );
    const archive = await core.request(
      `/api/app/operations/workspace.archive-download`,
      {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workspaceId, exportId: exported.exportId }),
      },
      administrator.session
    );
    expect(archive.raw).not.toContain(secretVal);
    expect((await storedBytes(core)).includes(secretVal)).toBe(false);
    expect(core.output()).not.toContain(secretVal);
  }, 120_000);

  // Acceptance #4 (files refused because secret stands in them, runtime-file, both grant and secret withdrawal)
  it.each(['grant', 'secret'] as const)(
    'handles uncollected credential-contaminated files after ordinary %s withdrawal and reports filesImpact in preview',
    async (kind) => {
      const secretVal = `contaminated-${kind}-${randomUUID()}`;
      const secret = await storeSecret(seed, secretVal, 'runtime-file');
      const { core, host } = await openWorkersWithSecret(seed, secret);
      const { workspaceId, owner, administrator } = seed.team;

      host.worker = async (turn) => {
        host.leave(turn, Buffer.from(`content:SECRET=${secretVal}\n`));
        await completeTurn(turn);
      };
      const first = await startTask(core, workspaceId, owner);
      expect(await endOfTask(core, host, first, owner)).toMatchObject({
        status: 'failed',
        error: { code: 'worker_files_contain_secret' },
      });
      await expect.poll(() => countOpenSandboxes(core, seed), PATIENCE).toBe(0);

      const previewInput =
        kind === 'grant'
          ? { workspaceId, grantId: secret.grantId }
          : { workspaceId, referenceId: secret.referenceId };
      const preview = ok(
        await core.call('vault.withdrawal-preview', previewInput, administrator.session)
      );
      expect(preview.filesImpact.hasUncollectedOrActiveValueHolders).toBe(true);
      expect(preview.filesImpact.summary).toContain(
        kind === 'grant' ? 'until there is a grant for this secret again' : 'make a new Task'
      );

      ok(
        await core.call(
          kind === 'grant' ? 'vault.grant-revoke' : 'vault.secret-revoke',
          previewInput,
          administrator.session
        )
      );

      // Reconfigure Agent so it no longer requires the withdrawn grant to start, then try the same Thread.
      await host.disconnect();
      await core.stop();
      await takeSecretFromAgent(core, seed);
      const restarted = await startCore({
        dataRoot: core.dataRoot,
        mode: 'server',
        identified: true,
      });
      await host.connect();
      host.worker = async (turn) => {
        host.leave(turn, CLEAN);
        await completeTurn(turn);
      };

      const blocked = await startTask(restarted, workspaceId, owner, first.threadId);
      const blockedEnd = await endOfTask(restarted, host, blocked, owner);
      expect(blockedEnd.status).toBe('failed');
      if (kind === 'grant') {
        expect(blockedEnd.error.message).toContain('Give a grant for this secret');
        // Issuing a new grant restores access to check and repair the same directory.
        ok(
          await restarted.call(
            'vault.grant-create',
            { workspaceId, referenceId: secret.referenceId, injectionPath: 'runtime-file' },
            administrator.session
          )
        );
        const repaired = await startTask(restarted, workspaceId, owner, first.threadId);
        expect(await endOfTask(restarted, host, repaired, owner)).toMatchObject({
          status: 'completed',
        });
        expect((await storedBytes(restarted)).includes(CLEAN)).toBe(true);
      } else {
        expect(blockedEnd.error.message).toContain('Make a new Task');
        expect(
          (
            await restarted.call(
              'vault.grant-create',
              { workspaceId, referenceId: secret.referenceId, injectionPath: 'runtime-file' },
              administrator.session
            )
          ).status
        ).toBe(409);
        const fresh = await startTask(restarted, workspaceId, owner);
        expect(await endOfTask(restarted, host, fresh, owner)).toMatchObject({
          status: 'completed',
        });
      }
    },
    180_000
  );

  // Acceptance #16 & #17: withdrawing an unbound secret after Workspace restore, and locked-Vault erasure.
  it('withdraws an unbound restored secret and reports storedValueErased=false while Vault is locked until unlock erases it', async () => {
    const dataRoot = await copyRoot(seed.team.dataRoot);
    const core = await startCore({ dataRoot, mode: 'server', identified: true });
    const { administrator, owner } = seed.team;
    const createdWs = ok(
      await core.call('workspace.create', { name: 'Restore + lock check' }, owner.session)
    );
    const workspaceId = (createdWs.workspaceId ?? createdWs.id) as string;

    // Case 16: secret becomes unbound after Workspace restore -> vault.secret-revoke erases its file.
    const restoreSecret = ok(
      await core.call(
        'vault.secret-create',
        { workspaceId, secretKind: 'api-key', material: `unbound-${randomUUID()}` },
        administrator.session
      )
    ) as { referenceId: string };
    expect(await encryptedFiles(dataRoot, restoreSecret.referenceId)).toEqual(['1.enc']);
    const backupId = allocateEntityId('wsbak');
    ok(
      await core.call(
        'workspace.backup-capture',
        { workspaceId, backupId, purpose: 'backup' },
        administrator.session
      )
    );
    ok(await core.call('workspace.archive', { workspaceId }, administrator.session));
    ok(
      await core.call(
        'workspace.backup-restore',
        { workspaceId, backupId, acknowledgeLostSafety: true },
        administrator.session
      )
    );
    const refsAfterRestore = ok(
      await core.call('vault.reference-list', { workspaceId }, owner.session)
    ).items as { referenceId: string; status: string }[];
    expect(
      refsAfterRestore.find((item) => item.referenceId === restoreSecret.referenceId)?.status
    ).toBe('unbound');
    const revokedUnbound = ok(
      await core.call(
        'vault.secret-revoke',
        { workspaceId, referenceId: restoreSecret.referenceId },
        owner.session
      )
    );
    expect(revokedUnbound).toMatchObject({
      status: 'revoked',
      storedValueErased: true,
    });
    expect(await encryptedFiles(dataRoot, restoreSecret.referenceId)).toEqual([]);

    // Case 17: secret withdrawn while Vault is locked reports storedValueErased: false, then unlock erases it.
    const lockedSecret = ok(
      await core.call(
        'vault.secret-create',
        { workspaceId, secretKind: 'api-key', material: `locked-${randomUUID()}` },
        administrator.session
      )
    ) as { referenceId: string };
    expect(await encryptedFiles(dataRoot, lockedSecret.referenceId)).toEqual(['1.enc']);
    ok(await core.call('vault.lock', {}, administrator.session));
    const revokedLocked = ok(
      await core.call(
        'vault.secret-revoke',
        { workspaceId, referenceId: lockedSecret.referenceId },
        administrator.session
      )
    );
    expect(revokedLocked).toMatchObject({
      status: 'revoked',
      storedValueErased: false,
    });
    expect(await encryptedFiles(dataRoot, lockedSecret.referenceId)).toEqual(['1.enc']);
    ok(await core.call('vault.unlock', {}, administrator.session));
    expect(await encryptedFiles(dataRoot, lockedSecret.referenceId)).toEqual([]);

    // Case 17 (file cannot be erased while Vault is unlocked): reports storedValueErased: false,
    // and the next unlock erases the file once writable again.
    const protectedSecret = ok(
      await core.call(
        'vault.secret-create',
        { workspaceId, secretKind: 'api-key', material: `unremovable-${randomUUID()}` },
        administrator.session
      )
    ) as { referenceId: string };
    const protectedDir = join(dataRoot, 'server', 'vault', 'entries', protectedSecret.referenceId);
    expect(await encryptedFiles(dataRoot, protectedSecret.referenceId)).toEqual(['1.enc']);
    await chmod(protectedDir, 0o500);
    try {
      const failedErase = ok(
        await core.call(
          'vault.secret-revoke',
          { workspaceId, referenceId: protectedSecret.referenceId },
          administrator.session
        )
      );
      expect(failedErase).toMatchObject({
        status: 'revoked',
        storedValueErased: false,
      });
      expect(await encryptedFiles(dataRoot, protectedSecret.referenceId)).toEqual(['1.enc']);
    } finally {
      await chmod(protectedDir, 0o700);
    }
    ok(await core.call('vault.lock', {}, administrator.session));
    ok(await core.call('vault.unlock', {}, administrator.session));
    expect(await encryptedFiles(dataRoot, protectedSecret.referenceId)).toEqual([]);
  }, 120_000);

  // Acceptance #19: short Host outage after Worker ends: active secret retries and stores files; withdrawn secret does not retry and closes directory.
  it('retries file collection after a short Host outage when active, and stops retrying once withdrawn', async () => {
    const activeSecret = await storeSecret(seed, `active-outage-${randomUUID()}`, 'runtime-file');
    {
      const { core, host } = await openWorkersWithSecret(seed, activeSecret);
      const { workspaceId, owner } = seed.team;
      let failures = 1;
      host.beforeChecks = async (mode) => {
        if (mode === 'capture' && failures-- > 0) throw new Error('Transient Host disconnect.');
      };
      host.worker = async (turn) => {
        host.leave(turn, CLEAN);
        await completeTurn(turn);
      };
      const task = await startTask(core, workspaceId, owner);
      expect(await endOfTask(core, host, task, owner)).toMatchObject({
        status: 'failed',
        error: { code: 'workspace_collection_failed' },
      });
      await expect.poll(() => countOpenSandboxes(core, seed), PATIENCE).toBe(0);
      expect(host.checks).toHaveLength(2);
      expect((await storedBytes(core)).includes(CLEAN)).toBe(true);
    }

    const withdrawnSecret = await storeSecret(seed, `short-outage-${randomUUID()}`, 'runtime-file');
    const { core, host } = await openWorkersWithSecret(seed, withdrawnSecret);
    const { workspaceId, owner, administrator } = seed.team;
    let firstCaptureFailed = false;
    let withdrew = false;
    host.beforeChecks = async (mode) => {
      if (mode !== 'capture' || firstCaptureFailed) return;
      firstCaptureFailed = true;
      // Withdraw the secret right as the first capture fails transiently.
      ok(
        await core.call(
          'vault.secret-revoke',
          { workspaceId, referenceId: withdrawnSecret.referenceId },
          administrator.session
        )
      );
      withdrew = true;
      throw new Error('Transient Host disconnect.');
    };
    host.worker = async (turn) => {
      host.leave(turn, CLEAN);
      await completeTurn(turn);
    };
    const task = await startTask(core, workspaceId, owner);
    const end = await endOfTask(core, host, task, owner);
    expect(withdrew).toBe(true);
    expect(end).toMatchObject({
      status: 'failed',
      error: { code: 'workspace_collection_failed' },
    });
    await expect.poll(() => countOpenSandboxes(core, seed), PATIENCE).toBe(0);
    // Retry saw the secret was withdrawn, did not ask the Host again, logged the reason, and left files uncollected.
    expect(core.output()).toContain('no longer has a credential');
    expect(host.checks).toHaveLength(1);
    expect((await storedBytes(core)).includes(CLEAN)).toBe(false);
    expect(SECRET_FILE).toBe('/sandbox/secrets/github-token');
  }, 180_000);

  // Acceptance #8 (with and without Core restart): offline Host returns 200 with stillMayHave,
  // persists stop_requested_at, and automatically stops the holder once the Host returns.
  it.each(['without-restart', 'with-restart'] as const)(
    'continues stopping an unproved emergency holder when the Host returns (%s) and emits follow-up Audit',
    async (mode) => {
      const secretVal = `offline-emergency-${mode}-${randomUUID()}`;
      const secret = await storeSecret(seed, secretVal, 'runtime-file');
      const { core, host } = await openWorkersWithSecret(seed, secret);
      const { workspaceId, owner, administrator } = seed.team;

      // Run one historical Turn that ends before emergency withdrawal; it must not get a stop wish
      // or inflate the delayed Audit "1 stopped, 0 remaining" count.
      host.worker = async (turn) => {
        host.leave(turn, CLEAN);
        await completeTurn(turn);
      };
      const priorTask = await startTask(core, workspaceId, owner);
      expect(await endOfTask(core, host, priorTask, owner)).toMatchObject({ status: 'completed' });
      await expect.poll(() => countOpenSandboxes(core, seed), PATIENCE).toBe(0);
      // Let the 1s concurrent-launch window elapse so the historical Turn is excluded from stop wishes.
      await new Promise((resolve) => setTimeout(resolve, 1_200));

      let running = () => {};
      const workerStarted = new Promise<void>((resolve) => {
        running = resolve;
      });
      let interrupted = () => {};
      const workerInterrupted = new Promise<void>((resolve) => {
        interrupted = resolve;
      });
      host.answer = ({ operation }) => {
        if (operation === 'turn.interrupt') interrupted();
        return undefined;
      };
      host.worker = async (turn) => {
        await turn.start();
        running();
        await workerInterrupted;
        host.leave(turn, CLEAN);
        accepted(await turn.finish());
      };

      const task = await startTask(core, workspaceId, owner);
      await workerTurn(host, task);
      await workerStarted;

      // Disconnect Host (same physicalEpoch stays live on Host) and run emergency withdrawal.
      await host.disconnect();
      const emergency = ok(
        await core.call(
          'vault.secret-emergency-revoke',
          { workspaceId, referenceId: secret.referenceId },
          administrator.session
        )
      );
      const holderTurn = { threadId: task.threadId, turnId: task.turnId };
      expect(emergency.stoppedTurns).toEqual({ turns: [], hiddenCount: 0, complete: true });
      expect(emergency.stillMayHave).toEqual({
        turns: [holderTurn],
        hiddenCount: 0,
        complete: true,
      });

      // Preview still names the unproved holder and Audit records unknown.
      expect(
        ok(
          await core.call(
            'vault.withdrawal-preview',
            { workspaceId, referenceId: secret.referenceId },
            administrator.session
          )
        ).workersWithValue
      ).toEqual({ turns: [holderTurn], hiddenCount: 0, complete: true });

      const initialAudit = ok(
        await core.call('audit.workspace-list', { workspaceId, limit: 100 }, administrator.session)
      ).auditEvents as { action: string; outcome: string }[];
      expect(initialAudit).toContainEqual(
        expect.objectContaining({ action: 'vault.holders-stopped', outcome: 'unknown' })
      );

      let activeCore = core;
      if (mode === 'with-restart') {
        await core.stop();
        activeCore = await startCore({
          dataRoot: core.dataRoot,
          mode: 'server',
          identified: true,
        });
        // Restart alone must not claim the holder is gone before stop proof.
        expect(
          ok(
            await activeCore.call(
              'vault.withdrawal-preview',
              { workspaceId, referenceId: secret.referenceId },
              administrator.session
            )
          ).workersWithValue
        ).toEqual({ turns: [holderTurn], hiddenCount: 0, complete: true });
      }

      // Host returns without any new withdrawal request -> Core stops the holder automatically.
      await host.connect();
      await expect.poll(() => countOpenSandboxes(activeCore, seed), PATIENCE).toBe(0);
      await expect
        .poll(
          async () =>
            ok(
              await activeCore.call(
                'vault.withdrawal-preview',
                { workspaceId, referenceId: secret.referenceId },
                administrator.session
              )
            ).workersWithValue,
          PATIENCE
        )
        .toEqual({ turns: [], hiddenCount: 0, complete: true });
      await expect
        .poll(async () => {
          const events = ok(
            await activeCore.call(
              'audit.workspace-list',
              { workspaceId, limit: 100 },
              administrator.session
            )
          ).auditEvents as { action: string; outcome: string; summary: string }[];
          return events.some(
            (event) =>
              event.action === 'vault.holders-stopped' &&
              event.outcome === 'succeeded' &&
              event.summary.includes('1 stopped, 0 remaining')
          );
        }, PATIENCE)
        .toBe(true);
    },
    180_000
  );
});
