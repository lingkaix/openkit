// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import type {
  GeneralConnectorConnection,
  GeneralConnectorDeclaration,
} from '@openkit/config-schema/action-declaration';
import { afterAll, beforeAll, expect, it, onTestFinished } from 'vitest';
import { compileGeneralConnector } from '../catalog/connector-compiler.js';
import { readSupplyPolicy } from '../catalog/connector-review.js';
import { selectConnectorOffMain, stageConnectorOffMain } from '../catalog/supply-storage.js';
import { createRuntimeConfigManager, loadRuntimeConfig } from '../config/runtime-config.js';
import { createActionCalls } from '../generative-kernel/action-calls.js';
import { createActionOperations } from '../generative-kernel/action-operations.js';
import { getGate } from '../history/gate.js';
import {
  createCommandIntentCheck,
  createPendingRequestOperationImplementations,
} from '../history/pending-request-operations.js';
import { OperationError } from '../operation-error.js';
import { createOperationEngine } from '../operation-invocation.js';
import { registerLoadedServerPolicy } from '../policy/admitted-document.js';
import { shutdownCoreStorageClient } from '../storage/core-write-entry.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { seedActionRequesters } from '../test-support/action-requester.js';
import { arrangePolicy } from '../test-support/conversation-policy.js';
import {
  copyRoot,
  disposeCores,
  openSession,
  startCore,
  WEB_ORIGIN,
} from '../test-support/core-process.js';

let team: Awaited<ReturnType<typeof seedActionRequesters>>;
beforeAll(async () => {
  team = await seedActionRequesters();
}, 120_000);
afterAll(disposeCores);
const person = (userId: string) => team.requester(userId);
const declaration: GeneralConnectorDeclaration = {
  kind: 'http-openapi',
  authentication: { kind: 'none' },
  connectionFields: [],
  actions: (['read', 'write'] as const).map((effect) => ({
    id: effect === 'write' ? 'submit' : 'lookup',
    effect,
    purpose: 'Check one order.',
    objectType: 'order',
    targets: ['orderId'],
    dataClass: 'workspace',
    openapi: {
      method: effect === 'write' ? 'POST' : 'GET',
      path: '/orders/{orderId}',
      parameters: [
        { name: 'orderId', in: 'path', required: true, schema: { type: 'string', maxLength: 20 } },
      ],
      response: {
        successStatus: [200],
        schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
      },
    },
  })),
};

async function setup() {
  const { workspaceId, member, administrator } = team;
  const dataRoot = await copyRoot(team.dataRoot);
  const { compiledServerPolicy } = loadRuntimeConfig(dataRoot);
  onTestFinished(registerLoadedServerPolicy(dataRoot, () => compiledServerPolicy));
  const sender = { actor: { kind: 'user' as const, id: administrator.userId } };
  const entryId = 'orders';
  const scope = { kind: 'server' as const };
  const version = compileGeneralConnector(declaration).digest;
  const connection: GeneralConnectorConnection = {
    kind: 'http-openapi',
    connectionId: 'orders-east',
    endpoint: 'https://orders.example.test',
    accountId: 'east',
    connectionValues: {},
    workspaceIds: [workspaceId],
    audiences: { people: true, workers: true },
    grants: {},
  };
  const stage = await stageConnectorOffMain(dataRoot, {
    caller: CORE_CALLER,
    sender,
    command: {
      catalogScope: scope,
      entryId,
      expectedRevision: 0,
      requestId: randomUUID(),
      declaration,
    },
  });
  const selected = await selectConnectorOffMain(dataRoot, {
    reviewPolicy: readSupplyPolicy,
    caller: CORE_CALLER,
    sender,
    authorized: true,
    command: {
      catalogScope: scope,
      entryId,
      expectedRevision: stage.value.revision,
      requestId: randomUUID(),
      versionDigest: version,
      connection,
    },
  });
  const calls: string[] = [];
  let loseReply = false;
  const connect = () => {
    const owner = {
      dataRoot,
      runtimeConfig: createRuntimeConfigManager({ dataRoot }),
      readers: {},
    };
    const actions = createActionCalls(owner, {
      connectorExchange: async (request) => {
        calls.push(request.method);
        if (loseReply) throw new Error('Reply lost after contact.');
        return Response.json({ ok: true });
      },
    });
    return createOperationEngine(
      {
        ...createActionOperations(dataRoot, actions),
        ...createPendingRequestOperationImplementations({
          dataRoot,
          resolveWorkspaceTarget: async (id) => workspaceTarget(dataRoot, id, { access: 'write' }),
          evaluateActorAuthority: () => ({
            isDeploymentAdministrator: false,
            policyPermits: true,
            policyVersionId: 'current',
          }),
          checkCommandIntent: createCommandIntentCheck({}),
          capturedCall: actions.runApproved,
        }),
      },
      owner
    );
  };
  let invoke = connect();
  const restart = async () => {
    await shutdownCoreStorageClient(dataRoot);
    invoke = connect();
  };
  const policy = async (
    effect: 'allow' | 'prohibit' | 'require_approval',
    actionId: string,
    connectionId: string
  ) => {
    const anchor = {
      kind: 'workspace' as const,
      owner: { kind: 'workspace' as const, workspaceId },
      id: workspaceId,
    };
    await shutdownCoreStorageClient(dataRoot);
    await arrangePolicy(dataRoot, administrator.userId, [
      {
        id: 'orders-rule',
        effect,
        lifetime: { anchor },
        scope: {
          subjects: [{ kind: 'human', id: member.userId }],
          actions: effect === 'allow' ? ['action.execute'] : ['action.read', 'action.execute'],
          resources:
            effect === 'allow'
              ? [
                  {
                    kind: 'external-action',
                    workspaceId,
                    actionOrigin: 'connector',
                    connectionId,
                    actionId,
                    actionVersion: version,
                  },
                ]
              : [
                  {
                    kind: 'action',
                    workspaceId,
                    sourceKind: 'connector',
                    sourceScope: 'server',
                    sourceId: entryId,
                    memberName: actionId,
                  },
                ],
        },
      },
    ]);
    invoke = connect();
  };
  let bindingRevision = 1;
  let catalogRevision = selected.value.revision;
  const reselect = async (value: GeneralConnectorConnection) => {
    const result = await selectConnectorOffMain(dataRoot, {
      reviewPolicy: readSupplyPolicy,
      caller: CORE_CALLER,
      sender,
      authorized: true,
      command: {
        catalogScope: scope,
        entryId,
        versionDigest: version,
        connection: value,
        expectedRevision: catalogRevision,
        requestId: randomUUID(),
      },
    });
    catalogRevision = result.value.revision;
    bindingRevision++;
  };
  const target = (actionId: string) => ({
    workspaceId,
    key: { origin: 'connector' as const, scope, entryId, actionId },
    version,
    bindingRevision,
  });
  const requester = person(member.userId);
  return {
    calls,
    dataRoot,
    reselect,
    connection,
    policy,
    restart,
    drop: () => {
      loseReply = true;
    },
    describe: (id: string) => invoke('action.describe', target(id), requester),
    search: () => invoke('action.search', { workspaceId, query: '' }, requester),
    read: (requestId: string) =>
      invoke(
        'action.read',
        { ...target('lookup'), arguments: { orderId: '42' }, requestId },
        requester
      ),
    write: (requestId: string, orderId = '42', actor = requester) =>
      invoke('action.call', { ...target('submit'), arguments: { orderId }, requestId }, actor),
    answer: (asked: unknown, decider = requester) =>
      invoke(
        'approval.respond',
        { ...(asked as object), workspaceId, decision: 'granted', requestId: randomUUID() },
        decider
      ),
  };
}

async function pending(result: Promise<unknown>) {
  try {
    await result;
  } catch (error) {
    if (error instanceof OperationError && error.code === 'approval_required') return error.details;
    throw error;
  }
  throw new Error('Expected a pending Action, not an external dispatch.');
}

it('A-PRT-58/60: racing answers claim one connector write and never resend after uncertainty', async () => {
  const f = await setup();
  try {
    const id = randomUUID();
    const asked = await pending(f.write(id));
    expect(f.calls).toEqual([]);
    f.drop();
    const answers = await Promise.allSettled([f.answer(asked), f.answer(asked)]);
    const winners = answers.filter((answer) => answer.status === 'fulfilled');
    expect(winners).toHaveLength(1);
    expect(f.calls).toEqual(['POST']);
    await f.restart();

    // A-PRT-106: uncertainty blocks both repeats, even when the caller changes the input.
    const repeatCode = async (orderId: string) => {
      try {
        await f.write(id, orderId);
        return null;
      } catch (error) {
        if (!(error instanceof OperationError)) throw error;
        return error.code;
      }
    };
    const same = await repeatCode('42');
    const changed = await repeatCode('43');
    expect(f.calls).toEqual(['POST']);
    const target = await workspaceTarget(f.dataRoot, team.workspaceId, { access: 'read' });
    const gate = await getGate(f.dataRoot, target, winners[0]!.value.id, {
      actorId: team.member.userId,
      actorAuthority: {
        isDeploymentAdministrator: false,
        policyPermits: true,
        policyVersionId: 'current',
      },
    });
    expect(gate?.disposition).toBe('outcome-unknown');
    expect({ same, changed }).toEqual({ same: 'recovery_required', changed: 'recovery_required' });
  } finally {
    await shutdownCoreStorageClient(f.dataRoot);
  }
});

it('A-POL-102: only the named person on the current Connection can write without a question', async () => {
  const f = await setup();
  try {
    const desc = await f.describe('submit');
    expect(desc).toMatchObject({ authority: { decision: 'ask' } });
    if (!('authority' in desc) || !desc.authority) throw new Error('No current Action decision.');
    await f.policy('allow', 'submit', desc.authority.invalidatingFacts.connectionId);
    await pending(f.write(randomUUID(), '42', person(team.owner.userId)));
    expect(f.calls).toEqual([]);
    const id = randomUUID();
    expect(await f.write(id)).toMatchObject({ result: { ok: true } });
    expect(await f.write(id)).toMatchObject({ result: { ok: true } });
    // A-PRT-103: this time the original write is proved complete.
    await expect(f.write(id, '43')).rejects.toMatchObject({ code: 'idempotency_key_conflict' });
    expect(f.calls).toEqual(['POST']);
  } finally {
    await shutdownCoreStorageClient(f.dataRoot);
  }
});

it('A-POL-102: a reselected Connection does not recover the old exception or consent', async () => {
  const f = await setup();
  try {
    const desc = await f.describe('submit');
    if (!('authority' in desc) || !desc.authority) throw new Error('No Action decision.');
    await f.policy('allow', 'submit', desc.authority.invalidatingFacts.connectionId);
    await f.reselect({ ...f.connection, accountId: 'other' });
    const held = await pending(f.write(randomUUID()));
    await f.reselect(f.connection);
    await expect(f.answer(held)).rejects.toMatchObject({
      status: 409,
      code: 'approval_preview_unavailable',
    });
    expect(f.calls).toEqual([]);
    await pending(f.write(randomUUID()));
    expect(f.calls).toEqual([]);
  } finally {
    await shutdownCoreStorageClient(f.dataRoot);
  }
});

it('A-POL-105: the responsible person sees the prepared target and account only in authorized detail', async () => {
  const f = await setup();
  try {
    const asked = await pending(f.write(randomUUID()));
    const { threadId } = asked as { threadId: string };
    await shutdownCoreStorageClient(f.dataRoot);
    const core = await startCore({ dataRoot: f.dataRoot, mode: 'server' });
    try {
      const view = await core.call(
        'thread.dashboard',
        { workspaceId: team.workspaceId, threadId },
        team.member.session
      );
      expect(view.status).toBe(200);
      const { approvalEffect } = view.body.pendingRequests[0];
      expect(approvalEffect.status).toBe('available');
      expect(approvalEffect.summary).not.toContain(f.connection.endpoint);
      expect(approvalEffect.summary).not.toContain(f.connection.accountId);
      expect(JSON.parse(approvalEffect.detail)).toMatchObject({
        toolName: 'action.call',
        effect: 'write',
        representedPerson: team.member.userId,
        arguments: {
          workspaceId: team.workspaceId,
          key: {
            origin: 'connector',
            scope: { kind: 'server' },
            entryId: 'orders',
            actionId: 'submit',
          },
        },
        destination: {
          endpoint: 'https://orders.example.test',
          accountId: 'east',
          method: 'POST',
          url: 'https://orders.example.test/orders/42',
          targets: { orderId: '42' },
        },
      });
      expect(f.calls).toEqual([]);
    } finally {
      await core.stop();
    }
  } finally {
    await shutdownCoreStorageClient(f.dataRoot);
  }
}, 120_000);

it('A-POL-104: a second sign-in cannot substitute for the revoked requester of a waiting write', async () => {
  const f = await setup();
  try {
    const asked = await pending(f.write(randomUUID()));
    await shutdownCoreStorageClient(f.dataRoot);
    const core = await startCore({ dataRoot: f.dataRoot, mode: 'server' });
    const { userId, session } = await openSession(core, 'member');
    const response = await core.send('/api/auth/get-session', { method: 'GET' }, session);
    const {
      session: { id: sessionId },
    } = (await response.json()) as { session: { id: string } };
    expect(sessionId !== team.requester(userId).actor.sessionId).toBe(true);
    const logout = await core.send(
      '/api/auth/sign-out',
      {
        method: 'POST',
        headers: { origin: WEB_ORIGIN, 'content-type': 'application/json' },
        body: '{}',
      },
      team.member.session
    );
    expect(logout.ok).toBe(true);
    await core.stop();
    await f.restart();
    await f.answer(asked, { kind: 'public', actor: { kind: 'session', userId, sessionId } });
    expect(f.calls).toEqual([]);
  } finally {
    await shutdownCoreStorageClient(f.dataRoot);
  }
}, 120_000);

it('A-POL-104: a read waits, then discloses its recorded result without a second external call', async () => {
  const f = await setup();
  try {
    const desc = await f.describe('lookup');
    if (!('authority' in desc) || !desc.authority) throw new Error('No current Action decision.');
    await f.policy('require_approval', 'lookup', desc.authority.invalidatingFacts.connectionId);
    const requestId = randomUUID();
    const asked = await pending(f.read(requestId));
    expect(f.calls).toEqual([]);
    await f.answer(asked);
    expect(f.calls).toEqual(['GET']);
    expect(await f.read(requestId)).toMatchObject({ result: { ok: true } });
    await f.policy('prohibit', 'lookup', desc.authority.invalidatingFacts.connectionId);
    await expect(f.read(requestId)).rejects.toMatchObject({ code: 'not_found' });
    await expect(f.describe('lookup')).rejects.toMatchObject({ code: 'not_found' });
    expect((await f.search()).items.map((item) => item.key)).toEqual([
      expect.objectContaining({ actionId: 'submit' }),
    ]);
    expect(f.calls).toEqual(['GET']);
  } finally {
    await shutdownCoreStorageClient(f.dataRoot);
  }
});

it('A-EVD-4/7/8, A-POL-111: only the private Thread reader can join consent, target and write outcome', async () => {
  const f = await setup();
  const workspaceId = team.workspaceId;
  const requestId = randomUUID();
  const orderId = 'private-order-73';
  try {
    const asked = (await pending(f.write(requestId, orderId))) as {
      threadId: string;
      turnId: string;
      approvalRequestId: string;
    };
    await f.answer(asked);
    expect(f.calls).toEqual(['POST']);
    await shutdownCoreStorageClient(f.dataRoot);
    const core = await startCore({ dataRoot: f.dataRoot, mode: 'server' });
    try {
      const audit = async (session: typeof team.member.session) => {
        const response = await core.call(
          'audit.workspace-list',
          { workspaceId, limit: 200 },
          session
        );
        expect(response.status).toBe(200);
        return response.body.auditEvents as import('@openkit/protocol').AuditEvent[];
      };
      const events = await audit(team.member.session);
      const actor = { kind: 'user', id: team.member.userId };
      const thread = { threadId: asked.threadId, turnId: asked.turnId };
      const admitted = events.filter(
        (event) =>
          event.action === 'capability.admit' &&
          event.requestId === requestId &&
          event.threadId === asked.threadId
      );
      expect(admitted).toHaveLength(1);
      const call = admitted[0]!;
      expect(call).toMatchObject({ ...thread, actor, capabilityCallId: expect.any(String) });
      expect(JSON.parse(call.summary)).toMatchObject({
        operation: 'action.call',
        effect: 'write',
        approvalId: asked.approvalRequestId,
        representedPerson: team.member.userId,
        key: {
          origin: 'connector',
          scope: { kind: 'server' },
          entryId: 'orders',
          actionId: 'submit',
        },
        targetKeys: ['orderId'],
        version: compileGeneralConnector(declaration).digest,
        bindingRevision: 1,
      });
      const gateResource = `gate:${asked.approvalRequestId}`;
      expect(events).toContainEqual(
        expect.objectContaining({
          ...thread,
          actor,
          action: 'gate.respond',
          resource: gateResource,
          requestId: null,
          outcome: 'succeeded',
        })
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          ...thread,
          actor,
          action: 'capability.finish',
          capabilityCallId: call.capabilityCallId,
          requestId,
          outcome: 'succeeded',
        })
      );
      const answer = events.filter(
        (event) => event.action === 'gate.respond' && event.resource === gateResource
      );
      const finish = events.filter(
        (event) =>
          event.action === 'capability.finish' && event.capabilityCallId === call.capabilityCallId
      );
      expect(answer).toHaveLength(1);
      expect(finish).toHaveLength(1);
      const ids = new Set([call.id, answer[0]!.id, finish[0]!.id]);
      expect(ids.size).toBe(3);
      for (const id of ids) expect(id).toMatch(/^aud_/);
      const words = JSON.stringify(events.filter((event) => event.threadId === asked.threadId));
      expect(words).not.toContain(orderId);
      expect(words).not.toContain(f.connection.endpoint);
      const other = await audit(team.owner.session);
      expect(other.length).toBeGreaterThan(0);
      expect(
        other.filter(
          (event) =>
            event.threadId === asked.threadId ||
            event.capabilityCallId === call.capabilityCallId ||
            event.resource === gateResource ||
            event.requestId === asked.approvalRequestId ||
            event.requestId === requestId ||
            ids.has(event.id)
        )
      ).toEqual([]);
    } finally {
      await core.stop();
    }
  } finally {
    await shutdownCoreStorageClient(f.dataRoot);
  }
}, 120_000);
