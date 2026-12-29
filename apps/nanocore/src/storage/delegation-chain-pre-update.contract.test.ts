// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Core,
  copyRoot,
  disposeCores,
  ok,
  type Person,
  startCore,
  unknownErrorOf,
} from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import { closeAgents, connectAgent, issueToken } from '../test-support/outside-agent.js';
import {
  accepted,
  endOfTask,
  openBeforeTheHost,
  seedWorkers,
  WORKER_AGENT,
  type WorkerSeed,
  type WorkerTurn,
} from '../test-support/outside-host.js';
import {
  corruptAuditDelegatedBy,
  insertLegacyAuditEventWithoutDelegatedBy,
  stripTurnDelegatedByForPreUpdateFixture,
} from './test-support/delegation-chain-fixtures.js';

/*
 * Storage-owned contract tests for `dg02-audit-chain` states that no current public operation can
 * create:
 * - Pre-update `audit_events` rows with `delegated_by_json = NULL` for a non-User actor
 * - Damaged `delegated_by_json` values on disk (must fail closed on read)
 * - Pre-update queued Turns whose non-User `triggerActor` has no `Turn.delegatedBy`
 */

const LIGHT_APP_NOTES = {
  format: 'openkit.light-app',
  schemaVersion: 1,
  title: 'Pre-Update Notes',
  purpose: 'Verify pre-update Turn execution leaves delegatedBy absent.',
  references: [],
  collections: [
    {
      name: 'entries',
      type: 'base',
      description: 'Entries.',
      fields: [{ name: 'note', type: 'text', required: true, description: 'Note.' }],
      indexes: [],
    },
  ],
};

interface WireAuditEvent {
  readonly id: string;
  readonly action: string;
  readonly turnId?: string | null;
  readonly actor: {
    readonly kind: string;
    readonly id: string;
    readonly responsibleUserId?: string | null;
  } | null;
  readonly delegatedBy?: readonly {
    readonly kind: string;
    readonly id: string;
    readonly responsibleUserId?: string | null;
  }[];
}

let provider: ModelProvider;
let seed: WorkerSeed;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
}, 300_000);

afterAll(async () => {
  await closeAgents();
  await disposeCores();
  await provider?.close();
});

async function createAppAsWorker(worker: WorkerTurn): Promise<string> {
  const reply = await worker.tool('openkit-generative', 'kernel_apps_create', LIGHT_APP_NOTES, 1);
  accepted(reply);
  const { structuredContent, isError } = JSON.parse(reply.text).result;
  expect(isError).not.toBe(true);
  return structuredContent.appId as string;
}

async function listWorkspaceAudit(
  core: Core,
  workspaceId: string,
  caller: Person
): Promise<WireAuditEvent[]> {
  const { auditEvents } = ok(
    await core.call('audit.workspace-list', { workspaceId, limit: 200 }, caller.session)
  );
  return auditEvents as WireAuditEvent[];
}

describe('audit delegation chain pre-update and damaged storage fixtures (dg02-audit-chain)', () => {
  it('4. reads a pre-update Audit event without backfilling delegatedBy, and fails closed on damaged delegated_by_json', async () => {
    const dataRoot = await copyRoot(seed.team.dataRoot);
    const { workspaceId, owner } = seed.team;
    const legacyAuditId = allocateEntityId('aud');

    insertLegacyAuditEventWithoutDelegatedBy(dataRoot, workspaceId, {
      auditEventId: legacyAuditId,
      action: 'legacy.worker.event',
      actor: { kind: 'agent', id: WORKER_AGENT, responsibleUserId: owner.userId },
      summary: 'Pre-update worker event.',
    });

    const core = await startCore({ dataRoot, mode: 'server', identified: true });
    const events = await listWorkspaceAudit(core, workspaceId, owner);
    const legacy = events.find((event) => event.id === legacyAuditId);
    expect(legacy).toBeDefined();
    expect(legacy?.actor).toEqual({
      kind: 'agent',
      id: WORKER_AGENT,
      responsibleUserId: owner.userId,
    });
    expect(legacy?.delegatedBy).toBeUndefined();
    await core.stop();

    // write-time-exception: corrupt delegated_by_json with a non-empty JSON array holding an invalid ActorRef so SQLite CHECK admits the Workspace and audit.workspace-list exercises its read-time fail-closed parser
    corruptAuditDelegatedBy(dataRoot, workspaceId, legacyAuditId, '[{"kind":"damaged"}]');

    const restarted = await startCore({ dataRoot, mode: 'server', identified: true });
    const refused = await unknownErrorOf(restarted, () =>
      restarted.call('audit.workspace-list', { workspaceId, limit: 200 }, owner.session)
    );
    expect(refused.status).toBe(500);
  }, 120_000);

  it('8. finishes a Turn admitted before the update (without Turn.delegatedBy) with no delegatedBy on its Worker events', async () => {
    seed.needHost();
    const { core: initialCore, host } = await openBeforeTheHost(seed);
    const { administrator, owner, workspaceId } = seed.team;
    const { token } = await issueToken(initialCore, administrator, owner, {
      scope: 'workspace',
      workspaceIds: [workspaceId],
      forMcpClient: true,
    });
    const agent = await connectAgent(initialCore, token);
    const { id: threadId } = ok(
      await initialCore.call(
        'thread.create',
        { workspaceId, name: 'Pre-update Turn', visibility: 'workspace' },
        owner.session
      )
    );
    const started = await agent.use('task_start', {
      workspaceId,
      threadId,
      input: 'Finish pre-update work.',
      requestId: randomUUID(),
    });
    expect(started.refused, started.texts[0]).toBe(false);
    const turnId = started.answer.turn.id as string;
    const task = { workspaceId, threadId, turnId };

    // Remove delegatedBy from the queued Turn record to match a Turn admitted before the update.
    const { dataRoot } = initialCore;
    await initialCore.stop();
    stripTurnDelegatedByForPreUpdateFixture(dataRoot, workspaceId, turnId);

    const core = await startCore({ dataRoot, mode: 'server', identified: true });
    await host.connect();
    let seenPackageDelegatedBy: unknown = 'unset';
    host.worker = async (turn) => {
      seenPackageDelegatedBy = turn.package.scope.delegatedBy;
      await turn.start();
      await createAppAsWorker(turn);
      turn.say('Finished after update.');
      accepted(await turn.finish());
    };
    const completed = await endOfTask(core, host, task, owner);
    expect(completed.status).toBe('completed');
    expect(seenPackageDelegatedBy).toBeUndefined();

    const events = await listWorkspaceAudit(core, workspaceId, owner);
    const workerEvents = events.filter(
      (event) =>
        event.turnId === turnId && ['capability.admit', 'capability.finish'].includes(event.action)
    );
    expect(workerEvents.length).toBeGreaterThanOrEqual(2);
    for (const event of workerEvents) {
      expect(event.actor).toEqual({
        kind: 'agent',
        id: WORKER_AGENT,
        responsibleUserId: owner.userId,
      });
      expect(event.delegatedBy).toBeUndefined();
    }
  }, 150_000);
});
