// openkit-test-platform: posix

import { randomUUID } from 'node:crypto';
import type {
  ConnectorConnection,
  ConnectorDeclaration,
} from '@openkit/config-schema/action-declaration';
import { afterAll, beforeAll, expect, it, onTestFinished } from 'vitest';
import { compileConnectorDeclaration } from '../catalog/connector-compiler.js';
import { readSupplyPolicy } from '../catalog/connector-review.js';
import {
  readServerCatalogOffMain,
  selectConnectorOffMain,
  stageConnectorOffMain,
} from '../catalog/supply-storage.js';
import { loadStartupBootAndConfig } from '../config/runtime-config.js';
import { createAuditOperations } from '../entry/audit-operations.js';
import { createActionCalls } from '../generative-kernel/action-calls.js';
import { createActionOperations } from '../generative-kernel/action-operations.js';
import { getGate } from '../history/gate.js';
import {
  createCommandIntentCheck,
  createPendingRequestOperationImplementations,
} from '../history/pending-request-operations.js';
import { OperationError } from '../operation-error.js';
import { createOperationEngine } from '../operation-invocation.js';
import {
  compileServerPolicy,
  readAdmittedPolicyDocumentOffMain,
  registerLoadedServerPolicy,
} from '../policy/admitted-document.js';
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
import { supplyAdministrator } from '../test-support/supply-administrator.js';

let team: Awaited<ReturnType<typeof seedActionRequesters>>;
beforeAll(async () => {
  team = await seedActionRequesters();
}, 120_000);
afterAll(disposeCores);
const person = (userId: string) => team.requester(userId);
const declaration: ConnectorDeclaration = {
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
  const compiledServerPolicy = compileServerPolicy(
    await readAdmittedPolicyDocumentOffMain(dataRoot)
  );
  onTestFinished(registerLoadedServerPolicy(dataRoot, () => compiledServerPolicy));
  const admin = await supplyAdministrator(dataRoot, administrator.userId);
  const entryId = 'orders';
  const scope = { kind: 'server' as const };
  const version = compileConnectorDeclaration(declaration).digest;
  const connection: ConnectorConnection = {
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
    ...admin,
    command: {
      catalogScope: scope,
      entryId,
      expectedReadSet: (await readServerCatalogOffMain(dataRoot, CORE_CALLER)).readSet,
      requestId: randomUUID(),
      declaration,
    },
  });
  await selectConnectorOffMain(dataRoot, {
    reviewPolicy: readSupplyPolicy,
    ...admin,
    authorized: true,
    command: {
      catalogScope: scope,
      entryId,
      expectedReadSet: stage.value.readSet,
      requestId: randomUUID(),
      versionDigest: version,
      connection,
    },
  });
  const calls: string[] = [];
  let loseReply = false;
  const connect = () => {
    const startup = loadStartupBootAndConfig({
      dataRoot,
      env: { BETTER_AUTH_SECRET: 'm3-joined-actions-test-secret-0123456789' },
    });
    const owner = {
      dataRoot,
      runtimeConfig: startup.runtimeConfig,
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
        ...createAuditOperations(dataRoot),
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
  const reselect = async (value: ConnectorConnection) => {
    await selectConnectorOffMain(dataRoot, {
      reviewPolicy: readSupplyPolicy,
      ...admin,
      authorized: true,
      command: {
        catalogScope: scope,
        entryId,
        versionDigest: version,
        connection: value,
        expectedReadSet: (await readServerCatalogOffMain(dataRoot, CORE_CALLER)).readSet,
        requestId: randomUUID(),
      },
    });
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
    inspect: async (requestId: string) => {
      const page = await invoke('audit.workspace-list', { workspaceId, limit: 100 }, requester);
      return page.actionLinks.filter((link) => link.requestId === requestId);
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
    expect(await f.inspect(id)).toEqual([
      expect.objectContaining({ gate: expect.objectContaining({ state: 'pending' }) }),
    ]);
    expect(f.calls).toEqual([]);
    f.drop();
    const answers = await Promise.allSettled([f.answer(asked), f.answer(asked)]);
    const winners = answers.filter((answer) => answer.status === 'fulfilled');
    expect(winners).toHaveLength(1);
    expect(f.calls).toEqual(['POST']);
    await f.restart();

    const observed = await f.inspect(id);
    expect(observed.length).toBeGreaterThan(0);
    for (const link of observed) {
      expect(link.gate?.disposition).toBe('outcome-unknown');
      expect(link.call?.status).toBe('unknown');
      expect(link.call).not.toHaveProperty('destinationObservation');
    }
    expect(f.calls).toEqual(['POST']);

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
    const direct = await f.inspect(id);
    expect(direct).toHaveLength(2);
    for (const link of direct) {
      expect(link).toMatchObject({ threadId: null, turnId: null, call: { status: 'succeeded' } });
      expect(link).not.toHaveProperty('gate');
      expect(link.call).not.toHaveProperty('destinationObservation');
    }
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
    const requestId = randomUUID();
    const asked = await pending(f.write(requestId));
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
      expect(approvalEffect.action).toMatchObject({
        requestId,
        effect: 'write',
        actor: { kind: 'user', id: team.member.userId },
        representedPerson: team.member.userId,
        requiredApprover: {
          kind: 'responsible-person-or-admin',
          responsibleUserId: team.member.userId,
        },
        targets: { orderId: '42' },
        arguments: { orderId: '42' },
        accountId: 'east',
        endpoint: f.connection.endpoint,
        conditionalWrite: null,
      });
      expect(approvalEffect.summary).not.toContain(f.connection.endpoint);
      expect(approvalEffect.summary).not.toContain(f.connection.accountId);
      expect(approvalEffect.summary).not.toContain('orderId');
      expect(approvalEffect.summary).not.toContain('42');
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
      // Another Workspace member who is not the responsible person must be refused the private approval Thread dashboard and receive none of its prepared target or account fields.
      const otherView = await core.call(
        'thread.dashboard',
        { workspaceId: team.workspaceId, threadId },
        team.owner.session
      );
      expect(otherView.status).toBe(404);
      const otherText = JSON.stringify(otherView.body);
      expect(otherText).not.toContain(f.connection.endpoint);
      expect(otherText).not.toContain(f.connection.accountId);
      expect(otherText).not.toContain('orderId');
      expect(otherText).not.toContain('42');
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

it('A-EVD-4/7: two direct reads with one command ID do not prove a unique result', async () => {
  const f = await setup();
  try {
    const requestId = randomUUID();
    await f.read(requestId);
    const first = await f.inspect(requestId);
    expect(first).toHaveLength(2);
    for (const link of first) {
      expect(link).toMatchObject({ operation: 'action.read', call: { status: 'succeeded' } });
      expect(link).not.toHaveProperty('pin');
      expect(link).not.toHaveProperty('gate');
    }
    await f.read(requestId);
    const repeated = await f.inspect(requestId);
    expect(repeated).toHaveLength(4);
    for (const link of repeated) {
      expect(link.incomplete).toBe('ambiguous');
      expect(link).not.toHaveProperty('call');
    }
    expect(f.calls).toEqual(['GET', 'GET']);
  } finally {
    await shutdownCoreStorageClient(f.dataRoot);
  }
});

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
    const held = await f.inspect(requestId);
    expect(held).toHaveLength(4);
    for (const link of held) {
      expect(link).toMatchObject({
        operation: 'action.read',
        gate: { disposition: 'approved-executed' },
        call: { status: 'succeeded' },
      });
      expect(link.call).not.toHaveProperty('destinationObservation');
    }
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
        return response.body as import('@openkit/app-api-schemas').OperationOutput<'audit.workspace-list'>;
      };
      const { auditEvents: events, actionLinks } = await audit(team.member.session);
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
      const admittedLinks = actionLinks.filter((link) => link.eventId === call.id);
      expect(admittedLinks).toHaveLength(1);
      expect(admittedLinks[0]).toMatchObject({
        ...thread,
        actor,
        requestId,
        operation: 'action.call',
        representedPerson: team.member.userId,
        gate: { approvalRequestId: asked.approvalRequestId, disposition: 'approved-executed' },
        call: {
          capabilityCallId: call.capabilityCallId,
          admitEventId: call.id,
          status: 'succeeded',
        },
        pin: {
          key: {
            origin: 'connector',
            scope: { kind: 'server' },
            entryId: 'orders',
            actionId: 'submit',
          },
          version: compileConnectorDeclaration(declaration).digest,
          bindingRevision: 1,
        },
        targetKeys: ['orderId'],
      });
      expect(admittedLinks[0]).not.toHaveProperty('incomplete');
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
      expect(admittedLinks[0]?.gate?.answer).toEqual({ actor, eventId: answer[0]!.id });
      expect(admittedLinks[0]?.call?.finishEventId).toBe(finish[0]!.id);
      const page = await core.call(
        'audit.workspace-list',
        { workspaceId, limit: 1, capabilityCallId: call.capabilityCallId },
        team.member.session
      );
      expect(page.status).toBe(200);
      expect(page.body.auditEvents).toHaveLength(1);
      expect(page.body.auditEvents[0].capabilityCallId).toBe(call.capabilityCallId);
      expect([call.id, finish[0]!.id]).toContain(page.body.auditEvents[0].id);
      expect(page.body.actionLinks).toEqual([
        { ...admittedLinks[0], eventId: page.body.auditEvents[0].id },
      ]);
      expect(page.body.nextCursor).toEqual(expect.any(String));
      const words = JSON.stringify([
        events.filter((event) => event.threadId === asked.threadId),
        actionLinks,
      ]);
      expect(words).not.toContain(orderId);
      expect(words).not.toContain(f.connection.endpoint);
      const { auditEvents: other, actionLinks: otherLinks } = await audit(team.owner.session);
      expect(other.length).toBeGreaterThan(0);
      for (const value of [
        orderId,
        f.connection.endpoint,
        requestId,
        asked.threadId,
        asked.approvalRequestId,
        call.capabilityCallId!,
        ...ids,
      ])
        expect(JSON.stringify(otherLinks)).not.toContain(value);
      expect(f.calls).toEqual(['POST']);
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
