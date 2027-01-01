// openkit-test-platform: posix
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  copyRoot,
  disposeCores,
  ok,
  openSession,
  readStandingConfig,
  runRestoreCommand,
  startCore,
} from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  endOfTask,
  eventually,
  IMAGE_ENVIRONMENT,
  openWorkers,
  readTask,
  seedWorkers,
  startTask,
  WORKER_AGENT,
  type WorkerSeed,
  workerTurn,
} from '../test-support/outside-host.js';
import { openOperator } from '../test-support/stored-credentials.js';

const AGENT_FILE = `agents/${WORKER_AGENT}.agent.jsonc`;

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

describe('the environment of an Agent', () => {
  it('is shown to an administrator, who changes it for later Turns and only from the present state', async () => {
    const { core, host } = await openWorkers(seed);
    const { workspaceId, administrator, owner } = seed.team;
    const read = (person = administrator) =>
      core.call('runtime.agent-environment-read', { agentId: WORKER_AGENT }, person.session);
    const shown = ok(await read());
    expect(shown).toMatchObject({ defaults: IMAGE_ENVIRONMENT, overrides: {} });
    expect(shown.desired.values).toEqual(IMAGE_ENVIRONMENT);
    expect((await read(owner)).status).toBe(403);

    const change = {
      agentId: WORKER_AGENT,
      expectedReadSet: shown.readSet,
      imageDigest: shown.desired.imageDigest,
      defaultsDigest: shown.desired.defaultsDigest,
      environment: { TEAM_STAGE: 'review' },
    };
    const update = (input: Record<string, unknown>) =>
      core.call('runtime.agent-environment-update', input, administrator.session);
    const retired = await update({ ...change, fileId: AGENT_FILE });
    expect(retired.status).toBe(400);
    expect(ok(await read()).persistedRevision).toBe(shown.persistedRevision);
    const changed = ok(await update(change));
    expect(changed.desired.values).toEqual({ ...IMAGE_ENVIRONMENT, TEAM_STAGE: 'review' });
    expect(changed.reload.matchesDesired).toBe(true);
    expect((await update({ ...change, environment: { TEAM_STAGE: 'other' } })).status).toBe(409);

    const turn = await workerTurn(host, await startTask(core, workspaceId, owner));
    expect(turn.place.session.nativeEnvironment).toEqual(changed.desired.values);
  });

  it('records the administrator integration that changed the Agent environment', async () => {
    const { core } = await openWorkers(seed);
    const { administrator } = seed.team;
    const operator = await openOperator(core, administrator);
    const shown = ok(
      await core.call('runtime.agent-environment-read', { agentId: WORKER_AGENT }, operator)
    );
    const changed = ok(
      await core.call(
        'runtime.agent-environment-update',
        {
          agentId: WORKER_AGENT,
          expectedReadSet: shown.readSet,
          imageDigest: shown.desired.imageDigest,
          defaultsDigest: shown.desired.defaultsDigest,
          environment: { TEAM_STAGE: 'managed' },
        },
        operator
      )
    );
    expect(changed.overrides).toEqual({ TEAM_STAGE: 'managed' });
    const key = { scopeKind: 'server', ownerId: 'server', kind: 'agent', instanceId: WORKER_AGENT };
    const { selectedRevision } = ok(await core.call('config.read', { key }, administrator.session));
    const { auditEvents } = ok(
      await core.call('audit.server-list', { limit: 100 }, administrator.session)
    );
    const event = auditEvents.find(
      ({ id }: { id: string }) => id === selectedRevision.auditEventId
    );
    expect(event).toMatchObject({
      action: 'config.apply',
      outcome: 'succeeded',
      actor: { kind: 'integration', responsibleUserId: administrator.userId },
      authentication: { credentialKind: 'token', credentialId: expect.any(String) },
    });
    expect(event.actor.id).toBe(event.authentication.credentialId);
  });

  it('shows the running Worker before and after a change, and keeps that Worker on its own values', async () => {
    const { core, host } = await openWorkers(seed);
    host.worker = (turn) => turn.start();
    const { workspaceId, administrator, owner } = seed.team;
    const read = () =>
      core.call('runtime.agent-environment-read', { agentId: WORKER_AGENT }, administrator.session);
    const shown = ok(await read());
    const task = await startTask(core, workspaceId, owner);
    const turn = await workerTurn(host, task);
    expect((await readTask(core, task, administrator)).completedAt).toBeNull();
    expect(turn.place.session.nativeEnvironment).toEqual(shown.desired.values);

    const before = ok(await read());
    expect(before.applied).toEqual([
      {
        workspaceId,
        threadId: task.threadId,
        state: 'acknowledged',
        environment: shown.desired,
        matchesDesired: true,
      },
    ]);

    const changed = ok(
      await core.call(
        'runtime.agent-environment-update',
        {
          agentId: WORKER_AGENT,
          expectedReadSet: shown.readSet,
          imageDigest: shown.desired.imageDigest,
          defaultsDigest: shown.desired.defaultsDigest,
          environment: { TEAM_STAGE: 'review' },
        },
        administrator.session
      )
    );
    expect(changed.desired.values).toEqual({ ...IMAGE_ENVIRONMENT, TEAM_STAGE: 'review' });
    expect(changed.reload.matchesDesired).toBe(true);
    expect(changed.applied).toEqual([
      {
        workspaceId,
        threadId: task.threadId,
        state: 'acknowledged',
        environment: shown.desired,
        matchesDesired: false,
      },
    ]);
    expect(turn.place.session.nativeEnvironment).toEqual(shown.desired.values);
    expect((await readTask(core, task, administrator)).completedAt).toBeNull();

    turn.say('Held the Turn.');
    await turn.finish();
    await endOfTask(core, host, task, administrator);
    await eventually(
      'the ended Worker leaves the environment list',
      async () => {
        const listed = ok(await read());
        return listed.applied.length === 0 ? listed : undefined;
      },
      host
    );
  });

  it('refuses a protected name and a credential in plain text, and names the reason', async () => {
    const { core } = await openWorkers(seed);
    const { administrator } = seed.team;
    const shown = ok(
      await core.call(
        'runtime.agent-environment-read',
        { agentId: WORKER_AGENT },
        administrator.session
      )
    );
    const update = (environment: Record<string, string>) =>
      core.call(
        'runtime.agent-environment-update',
        {
          agentId: WORKER_AGENT,
          expectedReadSet: shown.readSet,
          imageDigest: shown.desired.imageDigest,
          defaultsDigest: shown.desired.defaultsDigest,
          environment,
        },
        administrator.session
      );

    const managed = await update({ HOME: '/tmp/elsewhere' });
    expect(managed.status).toBeGreaterThanOrEqual(400);
    expect(managed.status).toBeLessThan(500);
    expect(JSON.stringify(managed.body)).toMatch(/HOME|managed|OpenKit/i);

    const held = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
    const credential = await update({ TEAM_TOKEN: held });
    expect(credential.status).toBeGreaterThanOrEqual(400);
    expect(credential.status).toBeLessThan(500);
    expect(JSON.stringify(credential.body)).not.toContain(held);
    expect(JSON.stringify(credential.body)).toMatch(/credential|plain text/i);

    const after = ok(
      await core.call(
        'runtime.agent-environment-read',
        { agentId: WORKER_AGENT },
        administrator.session
      )
    );
    expect(after.overrides).toEqual({});
    expect(existsSync(join(core.dataRoot, 'config', AGENT_FILE))).toBe(false);
    const stored = await readStandingConfig(core, administrator.session, {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'agent',
      instanceId: WORKER_AGENT,
    });
    const authored = stored.document as { runtime?: { environment?: unknown } } | null;
    expect(authored?.runtime?.environment).toBeUndefined();
  });

  it('answers that a missing Agent was not found, and refuses a person who is not a deployment administrator', async () => {
    const { core } = await openWorkers(seed);
    const { administrator, owner } = seed.team;
    const missing = await core.call(
      'runtime.agent-environment-read',
      { agentId: 'missing-agent' },
      administrator.session
    );
    expect(missing.status, missing.raw).toBe(404);
    expect(missing.body.code).toBe('agent_not_found');
    expect(
      (await core.call('runtime.agent-environment-read', { agentId: WORKER_AGENT }, owner.session))
        .status
    ).toBe(403);
  });

  it('refuses a stale-generation or revision-only Agent environment update without writing, auditing success, or deciding allow, and succeeds after a fresh read', async () => {
    const { administrator } = seed.team;
    const sourceRoot = await copyRoot(seed.team.dataRoot);
    const agentKey = {
      scopeKind: 'server' as const,
      ownerId: 'server',
      kind: 'agent' as const,
      instanceId: WORKER_AGENT,
    };

    const g1Core = await startCore({ dataRoot: sourceRoot, mode: 'server' });
    let shownG1: Record<string, unknown>;
    let backupId: string;
    try {
      shownG1 = ok(
        await g1Core.call(
          'runtime.agent-environment-read',
          { agentId: WORKER_AGENT },
          administrator.session
        )
      );
      expect(shownG1.readSet).toMatchObject({
        expectedRevision: shownG1.persistedRevision,
        targetGeneration: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
        dependencies: expect.any(Array),
      });
      backupId = ok(await g1Core.call('backup.create', {}, administrator.session)).backupId;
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

    const g2Core = await startCore({ dataRoot: restoredRoot, mode: 'server' });
    try {
      const g2Admin = (await openSession(g2Core, 'administrator')).session;
      const shownG2 = ok(
        await g2Core.call('runtime.agent-environment-read', { agentId: WORKER_AGENT }, g2Admin)
      );
      expect(shownG2.persistedRevision).toBe(shownG1.persistedRevision);
      expect(shownG2.readSet?.targetGeneration).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(shownG2.readSet?.targetGeneration).not.toBe(
        (shownG1.readSet as { targetGeneration?: string } | undefined)?.targetGeneration
      );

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
        readonly requestId?: string | null;
      };
      const isConfigApplyAllow = (decision: ServerPermissionDecision) =>
        decision.action === 'api.call' &&
        decision.enforcementPoint === 'config.apply@decide' &&
        decision.result === 'allow' &&
        decision.contextSummary?.operation === 'config.apply' &&
        typeof decision.contextSummary?.requestId === 'string' &&
        decision.contextSummary.requestId.length > 0;

      const headBefore = await readStandingConfig(g2Core, g2Admin, agentKey);
      const auditsBefore = ok(await g2Core.call('audit.server-list', { limit: 100 }, g2Admin))
        .auditEvents as ServerAuditEvent[];
      const decisionsBefore = ok(
        await g2Core.call('permission.server-list', { limit: 100 }, g2Admin)
      ).permissionDecisions as ServerPermissionDecision[];
      const seenAuditIds = new Set(auditsBefore.map((event) => event.id));
      const seenDecisionIds = new Set(decisionsBefore.map((decision) => decision.decisionId));

      // 1. Stale generation (G1 -> G2) with the exact same target revision must fail closed.
      const staleGen = await g2Core.call(
        'runtime.agent-environment-update',
        {
          agentId: WORKER_AGENT,
          expectedReadSet: shownG1.readSet,
          imageDigest: (shownG1.desired as { imageDigest: string }).imageDigest,
          defaultsDigest: (shownG1.desired as { defaultsDigest: string }).defaultsDigest,
          environment: { DRIFT_STAGE: 'stale-g1' },
        },
        g2Admin
      );
      expect(staleGen.status, staleGen.raw).toBe(409);
      expect(staleGen.body.code).toBe('revision_conflict');
      expect(String(staleGen.body.message)).toMatch(/read|approve/i);

      // 2. Legacy revision-only submission without readSet must also fail closed.
      const missingReadSet = await g2Core.call(
        'runtime.agent-environment-update',
        {
          agentId: WORKER_AGENT,
          expectedRevision: shownG2.persistedRevision,
          imageDigest: shownG2.desired.imageDigest,
          defaultsDigest: shownG2.desired.defaultsDigest,
          environment: { DRIFT_STAGE: 'revision-only' },
        },
        g2Admin
      );
      expect(missingReadSet.status, missingReadSet.raw).toBe(400);
      expect(missingReadSet.body.code).toBe('invalid_request');

      // Verify zero target write, zero Policy allow decision, and zero success Audit on both refusals.
      const headAfterRefusals = await readStandingConfig(g2Core, g2Admin, agentKey);
      expect(headAfterRefusals.currentRevisionId).toBe(headBefore.currentRevisionId);
      expect(headAfterRefusals.document).toEqual(headBefore.document);

      const auditsAfterRefusals = (
        ok(await g2Core.call('audit.server-list', { limit: 100 }, g2Admin))
          .auditEvents as ServerAuditEvent[]
      ).filter((event) => !seenAuditIds.has(event.id));
      expect(
        auditsAfterRefusals.filter(
          (event) => event.action === 'config.apply' && event.outcome === 'succeeded'
        )
      ).toEqual([]);

      const decisionsAfterRefusals = (
        ok(await g2Core.call('permission.server-list', { limit: 100 }, g2Admin))
          .permissionDecisions as ServerPermissionDecision[]
      ).filter((decision) => !seenDecisionIds.has(decision.decisionId));
      expect(decisionsAfterRefusals.filter(isConfigApplyAllow)).toEqual([]);

      // 3. Control: fresh readSet under G2 succeeds once, records exactly one allow decision and one succeeded Audit linked by requestId.
      const freshApplied = ok(
        await g2Core.call(
          'runtime.agent-environment-update',
          {
            agentId: WORKER_AGENT,
            expectedReadSet: shownG2.readSet,
            imageDigest: shownG2.desired.imageDigest,
            defaultsDigest: shownG2.desired.defaultsDigest,
            environment: { DRIFT_STAGE: 'fresh-g2' },
          },
          g2Admin
        )
      );
      expect(freshApplied.desired.values).toEqual({
        ...IMAGE_ENVIRONMENT,
        DRIFT_STAGE: 'fresh-g2',
      });
      const headAfterFresh = await readStandingConfig(g2Core, g2Admin, agentKey);
      expect(headAfterFresh.currentRevisionId).not.toBe(headBefore.currentRevisionId);

      const allowDecisionsAfterFresh = (
        ok(await g2Core.call('permission.server-list', { limit: 100 }, g2Admin))
          .permissionDecisions as ServerPermissionDecision[]
      )
        .filter((decision) => !seenDecisionIds.has(decision.decisionId))
        .filter(isConfigApplyAllow);
      expect(allowDecisionsAfterFresh).toHaveLength(1);

      const succeededAuditsAfterFresh = (
        ok(await g2Core.call('audit.server-list', { limit: 100 }, g2Admin))
          .auditEvents as ServerAuditEvent[]
      )
        .filter((event) => !seenAuditIds.has(event.id))
        .filter((event) => event.action === 'config.apply' && event.outcome === 'succeeded');
      expect(succeededAuditsAfterFresh).toHaveLength(1);
      expect(succeededAuditsAfterFresh[0]?.requestId).toBe(
        allowDecisionsAfterFresh[0]?.contextSummary?.requestId
      );
    } finally {
      await g2Core.stop();
    }
  }, 120_000);
});
