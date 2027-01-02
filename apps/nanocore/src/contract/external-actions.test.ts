// openkit-test-platform: posix

import { randomUUID } from 'node:crypto';
import type { AuditEvent, CapabilityCall, UsageRecord } from '@openkit/protocol';
import { allocateEntityId } from '@openkit/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findActionReceiptOffMain } from '../capability/usage-ledger.js';
import { getGate } from '../history/gate.js';
import { readAdmittedPolicyDocumentOffMain } from '../policy/admitted-document.js';
import { getCoreStorageClient, shutdownCoreStorageClient } from '../storage/core-write-entry.js';
import { fileWorkerCaptureWorkspaceBackup } from '../storage/file-worker-client.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { reviewedRestore } from '../test-support/confirmed-workspace-restore.js';
import { startConnectorService } from '../test-support/connector-http-stub.js';
import { arrangeActionRules } from '../test-support/conversation-policy.js';
import {
  type Caller,
  type Core,
  copyRoot,
  disposeCores,
  ok,
  type Person,
  type Reply,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { localMcp, mcpToolDef, workspaceMcpSetup } from '../test-support/mcp-action-fixture.js';
import { createMcpHttpStub } from '../test-support/mcp-http-stub.js';
import {
  configureModelProvider,
  type ModelProvider,
  proposePolicy,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import {
  closeAgents,
  connectAgent,
  type Issue,
  issueToken,
} from '../test-support/outside-agent.js';
import { openOperator, placeVaultKey, registerTool } from '../test-support/stored-credentials.js';
import { readExport } from '../test-support/workspace-content.js';
import { invalidateSession } from '../vault/vault-storage.js';
import { readCoreWorkspaceRegistryOffMain } from '../workspace/workspace-storage-operations.js';

/*
 * Contract tests for hub-u5-external-actions-1221 (A-MED-18, A-VLT-17, A-PRT-58, A-STO-37):
 * team-approved HTTP MCP tools and configured HTTP connector reads exposed through action.*
 * for people and their delegated agents.
 */

const BUSY = ['workspace_frozen', 'capacity-exceeded'];

let team: Awaited<ReturnType<typeof seedTeam>>;
let provider: ModelProvider;
let setupWorkspaceMcpServer: ReturnType<typeof workspaceMcpSetup>;
let sharedBindings: Core;

beforeAll(async () => {
  team = await seedTeam();
  setupWorkspaceMcpServer = workspaceMcpSetup(team);
  await placeVaultKey(team.dataRoot);
  provider = await startModelProvider();
  const setupCore = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  await configureModelProvider(setupCore, team.administrator.session, provider);
  await setupCore.stop();
  // These three cases have separate MCP servers and tool names. Other cases need a clean catalog.
  sharedBindings = await startCore({ dataRoot: await copyRoot(team.dataRoot), mode: 'server' });
});

afterAll(async () => {
  await closeAgents();
  await disposeCores();
  await provider?.close();
});

async function callRetryBusy(
  core: Core,
  operation: string,
  input: Readonly<Record<string, unknown>>,
  caller: Caller,
  requestId?: string
): Promise<Reply> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const reply = await core.call(operation, input, caller, requestId);
    if (!BUSY.includes(reply.body?.code) || Date.now() > deadline) return reply;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function agentOf(
  core: Core,
  person: Person,
  options: {
    readonly scope?: 'workspace' | 'workspace-readonly' | 'user';
    readonly forMcpClient?: boolean;
  } = {}
) {
  const scope = options.scope ?? 'workspace';
  const { token, tokenId } = await issueToken(core, team.administrator, person, {
    scope,
    ...(scope === 'user' ? {} : { workspaceIds: [team.workspaceId] }),
    ...(options.forMcpClient ? { forMcpClient: true } : {}),
  });
  return { ...(await connectAgent(core, token)), secret: token, tokenId };
}

async function findAction(
  agent: Awaited<ReturnType<typeof agentOf>>,
  workspaceId: string,
  toolName: string
) {
  const searched = await agent.read('action.search', { workspaceId, query: '', limit: 100 });
  expect(searched.refused, searched.texts[0]).toBe(false);
  return (searched.answer.items as Array<Record<string, unknown>>).find(
    (item) =>
      (item.key as Record<string, unknown>)?.origin === 'mcp' &&
      (item.key as Record<string, unknown>)?.toolName === toolName
  );
}

async function expectRefused(
  replyPromise: Promise<{ refused: boolean; texts: string[]; answer: { code?: string } }>,
  code: string
) {
  const reply = await replyPromise;
  expect(reply.refused, reply.texts[0]).toBe(true);
  expect(reply.answer.code, reply.texts[0]).toBe(code);
  return reply;
}

async function approveAndWait(
  core: Core,
  agent: Awaited<ReturnType<typeof agentOf>>,
  person: Person,
  input: Issue,
  requestId: string
) {
  const asked = await expectRefused(
    agent.call('action.call', input, requestId),
    'approval_required'
  );
  const details = (
    asked.answer as { details: { approvalRequestId: string; threadId: string; turnId: string } }
  ).details;
  ok(
    await core.call(
      'approval.respond',
      { workspaceId: team.workspaceId, ...details, decision: 'granted' },
      person.session
    )
  );
  await expect
    .poll(async () => (await agent.call('action.call', input, requestId)).refused, {
      timeout: 15_000,
    })
    .toBe(false);
  return { asked, details, result: await agent.call('action.call', input, requestId) };
}

async function readWriteOutcome(core: Core, caller: Caller, requestId: string) {
  const { workspaceId } = team;
  const usage = ok(await core.call('usage.read', { workspaceId }, caller));
  const calls: CapabilityCall[] = usage.capabilityCalls;
  const records: UsageRecord[] = usage.usageRecords;
  const matching = calls.filter((call) => call.requestId === requestId);
  expect(matching).toHaveLength(1);
  const call = matching[0]!;
  const { auditEvents }: { auditEvents: AuditEvent[] } = ok(
    await core.call('audit.workspace-list', { workspaceId, limit: 200 }, caller)
  );
  const events = auditEvents.filter((event) => event.capabilityCallId === call.id);
  return {
    call,
    records: records.filter((record) => record.capabilityCallId === call.id),
    admits: events.filter((event) => event.action === 'capability.admit'),
    finishes: events.filter((event) => event.action === 'capability.finish'),
    auditEvents,
  };
}

describe('external MCP and connector Actions (hub-u5-external-actions-1221)', () => {
  it('lets a person desktop agent discover, describe, read, and confirm approved MCP writes without Policy rules, blocks self-approval, refuses echoed secrets, and records dg02-audit-chain and null launch attribution', async () => {
    const personSecret = `fixture-person-secret-${randomUUID()}`;
    const received: string[] = [];
    const stub = await createMcpHttpStub({
      toolNames: ['read_note', 'write_note'],
      credentialEcho: personSecret,
      onCall: (message) => received.push(message),
    });
    const local = localMcp(stub);
    const core = await startCore({
      dataRoot: await copyRoot(team.dataRoot),
      mode: 'server',
      env: local.env,
    });
    const operator = await openOperator(core, team.administrator);

    await setupWorkspaceMcpServer(core, operator, {
      mcpId: 'notes',
      endpoint: local.endpoint(stub),
      personSecret,
      allowedTools: ['read_note', 'write_note'],
      personTools: [
        { name: 'read_note', effect: 'read', description: 'Read one note.' },
        { name: 'write_note', effect: 'write', description: 'Create one note.' },
      ],
    });

    // Connect a delegated desktop agent over /mcp (integration principalRef -> delegatedBy person).
    const agent = await agentOf(core, team.member, { scope: 'workspace', forMcpClient: true });
    const readSummary = await findAction(agent, team.workspaceId, 'read_note');
    const writeSummary = await findAction(agent, team.workspaceId, 'write_note');
    expect(readSummary).toMatchObject({
      effect: 'read',
      externallyInfluenced: true,
      key: { origin: 'mcp', serverId: 'notes', toolName: 'read_note' },
    });
    expect(writeSummary).toMatchObject({
      effect: 'write',
      externallyInfluenced: true,
      key: { origin: 'mcp', serverId: 'notes', toolName: 'write_note' },
    });

    // action.describe returns bounded JSON Schema input, untyped output, externallyInfluenced=true,
    // omits requiresApproval on reads, and sets requiresApproval=true on external MCP writes.
    const describedRead = await agent.read('action.describe', {
      workspaceId: team.workspaceId,
      key: readSummary!.key,
      version: readSummary!.version,
      bindingRevision: readSummary!.bindingRevision,
    });
    expect(describedRead.refused, describedRead.texts[0]).toBe(false);
    expect(describedRead.answer).toMatchObject({
      effect: 'read',
      externallyInfluenced: true,
      output: { kind: 'mcp-content' },
      input: { type: 'object', required: ['message'] },
    });
    expect(describedRead.answer).not.toHaveProperty('requiresApproval');

    const describedWrite = await agent.read('action.describe', {
      workspaceId: team.workspaceId,
      key: writeSummary!.key,
      version: writeSummary!.version,
      bindingRevision: writeSummary!.bindingRevision,
    });
    expect(describedWrite.refused, describedWrite.texts[0]).toBe(false);
    expect(describedWrite.answer).toMatchObject({
      effect: 'write',
      externallyInfluenced: true,
      requiresApproval: true,
      output: { kind: 'mcp-content' },
      input: { type: 'object', required: ['message'] },
    });

    // Read through openkit_read -> action.read; server sees personSecret, agent never sees it.
    const headersBefore = stub.observedHeaders.length;
    const readReply = await agent.read('action.read', {
      workspaceId: team.workspaceId,
      key: readSummary!.key,
      version: readSummary!.version,
      bindingRevision: readSummary!.bindingRevision,
      arguments: { message: 'hello-read' },
    });
    expect(readReply.refused, readReply.texts[0]).toBe(false);
    expect(readReply.answer.externallyInfluenced).toBe(true);
    expect(JSON.stringify(readReply.answer.result)).toContain('hello-read');
    expect(readReply.texts.join('\n')).not.toContain(personSecret);
    expect(
      stub.observedHeaders.slice(headersBefore).map((headers) => headers.get('authorization'))
    ).toContain(`Bearer ${personSecret}`);

    // Vendor echoing the secret back is refused and never reaches the agent.
    const leakReply = await agent.read('action.read', {
      workspaceId: team.workspaceId,
      key: readSummary!.key,
      version: readSummary!.version,
      bindingRevision: readSummary!.bindingRevision,
      arguments: { message: 'leak' },
    });
    expect(leakReply.refused, leakReply.texts[0]).toBe(true);
    expect(leakReply.texts.join('\n')).not.toContain(personSecret);

    // Under the shipped default Policy (A-POL-102, ENG-POLICY-DEFAULTS-1226), a write asks the person first and sends nothing.
    const receivedBeforeWrite = [...received];
    const requestId = randomUUID();
    const writeInput: Issue = {
      workspaceId: team.workspaceId,
      key: writeSummary!.key,
      version: writeSummary!.version,
      bindingRevision: writeSummary!.bindingRevision,
      arguments: { message: 'hello-write' },
      requestId,
    };
    const asked = await expectRefused(
      agent.call('action.call', writeInput, requestId),
      'approval_required'
    );
    const details = (
      asked.answer as { details: { approvalRequestId: string; threadId: string; turnId: string } }
    ).details;
    expect(received).toEqual(receivedBeforeWrite);

    // The approval names the tool and external server plainly and states OpenKit cannot undo it.
    const shown = ok(
      await core.call(
        'thread.dashboard',
        { workspaceId: team.workspaceId, threadId: details.threadId },
        team.member.session
      )
    );
    const summary = shown.pendingRequests[0].approvalEffect.summary;
    expect(summary).toContain('tool "write_note"');
    expect(summary).toContain('external server "notes"');
    expect(summary).toContain('once, with exactly the values of this request');
    expect(summary).toContain('cannot undo this change');

    // Neither the asking agent nor another member can answer the approval for the person.
    const selfRespond = await agent.call('approval.respond', {
      workspaceId: team.workspaceId,
      ...details,
      decision: 'granted',
    });
    expect(selfRespond.refused).toBe(true);
    for (const other of [team.owner, team.administrator]) {
      const otherReply = await core.call(
        'approval.respond',
        { workspaceId: team.workspaceId, ...details, decision: 'granted' },
        other.session
      );
      expect(otherReply.status).toBeGreaterThanOrEqual(400);
    }
    expect(received).toEqual(receivedBeforeWrite);

    // Denied write never runs and repeats as action_not_run.
    const deniedReq = randomUUID();
    const deniedInput: Issue = {
      ...writeInput,
      arguments: { message: 'denied-write' },
      requestId: deniedReq,
    };
    const askedDenied = await expectRefused(
      agent.call('action.call', deniedInput, deniedReq),
      'approval_required'
    );
    const deniedDetails = (
      askedDenied.answer as {
        details: { approvalRequestId: string; threadId: string; turnId: string };
      }
    ).details;
    ok(
      await core.call(
        'approval.respond',
        { workspaceId: team.workspaceId, ...deniedDetails, decision: 'denied' },
        team.member.session
      )
    );
    await expectRefused(agent.call('action.call', deniedInput, deniedReq), 'action_not_run');
    expect(received).toEqual(receivedBeforeWrite);

    // After the person grants hello-write, it runs ONCE and repeat replays identically from receipt.
    ok(
      await core.call(
        'approval.respond',
        { workspaceId: team.workspaceId, ...details, decision: 'granted' },
        team.member.session
      )
    );
    await expect
      .poll(async () => (await agent.call('action.call', writeInput, requestId)).refused, {
        timeout: 15_000,
      })
      .toBe(false);
    const firstWrite = await agent.call('action.call', writeInput, requestId);
    expect(firstWrite.refused, firstWrite.texts[0]).toBe(false);
    expect(firstWrite.answer.externallyInfluenced).toBe(true);
    expect(JSON.stringify(firstWrite.answer.result)).toContain('hello-write');
    expect(received.filter((msg) => msg === 'hello-write')).toHaveLength(1);

    const repeatWrite = await agent.call('action.call', writeInput, requestId);
    expect(repeatWrite.refused, repeatWrite.texts[0]).toBe(false);
    expect(repeatWrite.answer).toEqual(firstWrite.answer);
    expect(received.filter((msg) => msg === 'hello-write')).toHaveLength(1);

    // Every other public entry point (signed-in person session at App API, and personal Token at App API)
    // requires the same default human confirmation with zero sends before approval, runs once on grant,
    // and replays the stored receipt on repeat with zero second send.
    const { token: memberToken } = await issueToken(core, team.administrator, team.member, {
      scope: 'workspace',
      workspaceIds: [team.workspaceId],
    });
    const { token: memberToken2 } = await issueToken(core, team.administrator, team.member, {
      scope: 'workspace',
      workspaceIds: [team.workspaceId],
    });
    const memberBearer: Caller = { authorization: `Bearer ${memberToken}` };
    const memberBearer2: Caller = { authorization: `Bearer ${memberToken2}` };
    for (const entry of [
      { label: 'session', caller: team.member.session, message: 'hello-write-session' },
      { label: 'personal-token', caller: memberBearer, message: 'hello-write-token' },
    ] as const) {
      const entryReqId = randomUUID();
      const entryInput: Issue = {
        ...writeInput,
        arguments: { message: entry.message },
        requestId: entryReqId,
      };
      const entryAsked = await core.call('action.call', entryInput, entry.caller, entryReqId);
      expect(entryAsked.status, entry.label).toBe(409);
      expect(entryAsked.body?.code, entry.label).toBe('approval_required');
      expect(
        received.filter((msg) => msg === entry.message),
        entry.label
      ).toHaveLength(0);

      const entryDetails = entryAsked.body.details as {
        approvalRequestId: string;
        threadId: string;
        turnId: string;
      };
      if (entry.label === 'personal-token') {
        // The shipped `decision` entry-class ceiling (`policy/default-policy.ts` ->
        // `operation-admission.ts`) restricts `approval.respond` to human sessions/local callers,
        // so neither the asking personal Token, a second personal Token of the same person, nor an
        // access Token at the App API can grant an external MCP write approval; it stays pending
        // with zero sends until the signed-in person grants it.
        for (const tokenCaller of [memberBearer, memberBearer2, operator]) {
          const tokenGrant = await core.call(
            'approval.respond',
            { workspaceId: team.workspaceId, ...entryDetails, decision: 'granted' },
            tokenCaller
          );
          expect(tokenGrant.status).toBe(403);
          expect(tokenGrant.body?.code).toBe('workspace_access_denied');
        }
        expect(received.filter((msg) => msg === entry.message)).toHaveLength(0);
        const stillPending = ok(
          await core.call(
            'thread.dashboard',
            { workspaceId: team.workspaceId, threadId: entryDetails.threadId },
            team.member.session
          )
        );
        expect(
          stillPending.pendingRequests.some(
            (req: { requestId: string }) => req.requestId === entryDetails.approvalRequestId
          )
        ).toBe(true);
      }
      ok(
        await core.call(
          'approval.respond',
          { workspaceId: team.workspaceId, ...entryDetails, decision: 'granted' },
          team.member.session
        )
      );
      const entryFirst = ok(await core.call('action.call', entryInput, entry.caller, entryReqId));
      expect(entryFirst.externallyInfluenced, entry.label).toBe(true);
      expect(JSON.stringify(entryFirst.result), entry.label).toContain(entry.message);
      expect(
        received.filter((msg) => msg === entry.message),
        entry.label
      ).toHaveLength(1);

      const entryReplay = ok(await core.call('action.call', entryInput, entry.caller, entryReqId));
      expect(entryReplay, entry.label).toEqual(entryFirst);
      expect(
        received.filter((msg) => msg === entry.message),
        entry.label
      ).toHaveLength(1);
    }

    // Audit carries dg02-audit-chain delegatedBy for the integration acting for the person
    // across Workspace capability admission and vault.resolve records.
    const { auditEvents: workspaceAuditEvents } = ok(
      await core.call(
        'audit.workspace-list',
        { workspaceId: team.workspaceId, limit: 200 },
        team.administrator.session
      )
    );
    const capAdmit = (workspaceAuditEvents as Array<Record<string, unknown>>).find(
      (event) =>
        event.action === 'capability.admit' &&
        (event.actor as Record<string, unknown>)?.kind === 'integration'
    );
    expect(capAdmit).toBeDefined();
    expect(capAdmit!.delegatedBy).toEqual([{ kind: 'user', id: team.member.userId }]);

    const vaultResolve = (workspaceAuditEvents as Array<Record<string, unknown>>).find(
      (event) =>
        event.action === 'vault.resolve' &&
        (event.actor as Record<string, unknown>)?.kind === 'integration'
    );
    expect(vaultResolve).toBeDefined();
    expect(vaultResolve!.delegatedBy).toEqual([{ kind: 'user', id: team.member.userId }]);

    // Usage and Vault injection records attribute the real caller with launchId=null and packageSnapshotId=null.
    const usage = ok(
      await core.call('usage.read', { workspaceId: team.workspaceId }, team.administrator.session)
    );
    const mcpCalls = (usage.capabilityCalls as Array<Record<string, unknown>>).filter(
      (call) => call.operation === 'action.read' || call.operation === 'action.call'
    );
    expect(mcpCalls.length).toBeGreaterThanOrEqual(2);
    for (const call of mcpCalls) {
      expect(call.launchId ?? null).toBeNull();
      expect(call.packageSnapshotId ?? null).toBeNull();
      expect(JSON.stringify(call)).not.toContain('hello-write');
    }
    const { vaultUseRecords: uses } = ok(
      await core.call(
        'vault.use-list',
        { workspaceId: team.workspaceId },
        team.administrator.session
      )
    );
    const delivered = (uses as Array<Record<string, unknown>>).filter(
      (use) => use.outcome === 'succeeded' && use.deliveredAt !== null
    );
    expect(delivered.length).toBeGreaterThanOrEqual(2);
    for (const use of delivered) {
      expect(use.launchId ?? null).toBeNull();
      expect(use.resolvingPath).toBe('grant');
    }
  });

  it('invalidates a no-Policy external MCP write approval on any Policy write or added condition between ask and answer, and keeps requiring approval after removing a Policy rule', async () => {
    const received: string[] = [];
    const stub = await createMcpHttpStub({
      toolNames: ['write_note'],
      onCall: (message) => received.push(message),
    });
    const local = localMcp(stub);
    const core = await startCore({
      dataRoot: await copyRoot(team.dataRoot),
      mode: 'server',
      env: local.env,
    });
    const operator = await openOperator(core, team.administrator);

    await setupWorkspaceMcpServer(core, operator, {
      mcpId: 'notes',
      endpoint: local.endpoint(stub),
      allowedTools: ['write_note'],
      personTools: [{ name: 'write_note', effect: 'write' }],
    });

    const agent = await agentOf(core, team.member);
    const pin = (await findAction(agent, team.workspaceId, 'write_note'))!;
    const makeInput = (message: string, requestId = randomUUID()): Issue => ({
      workspaceId: team.workspaceId,
      key: pin.key,
      version: pin.version,
      bindingRevision: pin.bindingRevision,
      arguments: { message },
      requestId,
    });

    const workspacePlace = {
      owner: { kind: 'workspace' as const, workspaceId: team.workspaceId },
      kind: 'workspace' as const,
      id: team.workspaceId,
    };
    const makeActionStatement = (options: {
      readonly id: string;
      readonly userId: string;
      readonly right: 'action.read' | 'action.execute';
      readonly effect: 'prohibit' | 'require_approval';
      readonly authoredAt: string;
    }) => ({
      id: options.id,
      kind: 'permission' as const,
      state: 'active' as const,
      effect: options.effect,
      grant: { kind: 'ordinary' as const },
      author: { kind: 'human' as const, id: team.administrator.userId },
      authority: { kind: 'human' as const, userId: team.administrator.userId },
      authoredAt: options.authoredAt,
      scope: {
        subjects: [{ kind: 'human' as const, id: options.userId }],
        actions: [options.right],
        resources: [{ kind: 'container' as const, container: workspacePlace }],
      },
      lifetime: { anchor: workspacePlace },
    });

    // 1. Ask with ZERO Policy rules; apply an unrelated Policy write before approval -> zero external calls!
    const reqPolicyBump = randomUUID();
    const callPolicyBump = makeInput('stale-policy-bump', reqPolicyBump);
    const askedBump = await expectRefused(
      agent.call('action.call', callPolicyBump, reqPolicyBump),
      'approval_required'
    );
    const detailsBump = (
      askedBump.answer as {
        details: { approvalRequestId: string; threadId: string; turnId: string };
      }
    ).details;
    const unrelatedProposal = await proposePolicy(
      core,
      provider,
      team.administrator,
      (document, shipped) => ({
        ...document,
        statements: [
          ...(document.statements.length > 0 ? document.statements : shipped),
          makeActionStatement({
            id: `stmt_${randomUUID()}`,
            userId: team.outsider.userId,
            right: 'action.read',
            effect: 'prohibit',
            authoredAt: '2026-12-26T00:00:00.000Z',
          }),
        ],
      })
    );
    ok(
      await core.call(
        'administration.configuration-apply',
        unrelatedProposal,
        team.administrator.session
      )
    );
    ok(
      await core.call(
        'approval.respond',
        { workspaceId: team.workspaceId, ...detailsBump, decision: 'granted' },
        team.member.session
      )
    );
    await expect
      .poll(
        async () => (await agent.call('action.call', callPolicyBump, reqPolicyBump)).answer.code,
        { timeout: 15_000 }
      )
      .toBe('action_not_run');
    expect(received).toEqual([]);

    // 2. Ask again with no action.execute condition; add a require_approval Policy condition before approval -> zero calls!
    const reqAddedCond = randomUUID();
    const callAddedCond = makeInput('stale-added-condition', reqAddedCond);
    const askedCond = await expectRefused(
      agent.call('action.call', callAddedCond, reqAddedCond),
      'approval_required'
    );
    const detailsCond = (
      askedCond.answer as {
        details: { approvalRequestId: string; threadId: string; turnId: string };
      }
    ).details;
    const addConditionProposal = await proposePolicy(
      core,
      provider,
      team.administrator,
      (document) => ({
        ...document,
        statements: [
          ...document.statements,
          makeActionStatement({
            id: `stmt_${randomUUID()}`,
            userId: team.member.userId,
            right: 'action.execute',
            effect: 'require_approval',
            authoredAt: '2026-12-26T00:01:00.000Z',
          }),
        ],
      })
    );
    ok(
      await core.call(
        'administration.configuration-apply',
        addConditionProposal,
        team.administrator.session
      )
    );
    ok(
      await core.call(
        'approval.respond',
        { workspaceId: team.workspaceId, ...detailsCond, decision: 'granted' },
        team.member.session
      )
    );
    await expect
      .poll(
        async () => (await agent.call('action.call', callAddedCond, reqAddedCond)).answer.code,
        { timeout: 15_000 }
      )
      .toBe('action_not_run');
    expect(received).toEqual([]);

    // 3. Remove the authored require_approval Policy rule -> shipped default Policy still asks for confirmation.
    const removeConditionProposal = await proposePolicy(
      core,
      provider,
      team.administrator,
      (document) => ({
        ...document,
        statements: document.statements.filter(
          (stmt: { effect: string }) => stmt.effect !== 'require_approval'
        ),
      })
    );
    ok(
      await core.call(
        'administration.configuration-apply',
        removeConditionProposal,
        team.administrator.session
      )
    );
    const reqStillAsks = randomUUID();
    const callStillAsks = makeInput('still-requires-confirmation', reqStillAsks);
    const { result } = await approveAndWait(core, agent, team.member, callStillAsks, reqStillAsks);
    expect(result.refused).toBe(false);
    expect(JSON.stringify(result.answer.result)).toContain('still-requires-confirmation');
    expect(received).toEqual(['still-requires-confirmation']);

    // 4. Ask with NO action.execute Policy statement; Policy prohibits the write in between -> approving sends nothing!
    const reqProhibited = randomUUID();
    const callProhibited = makeInput('prohibited-between-ask-and-approve', reqProhibited);
    const askedProhibited = await expectRefused(
      agent.call('action.call', callProhibited, reqProhibited),
      'approval_required'
    );
    const detailsProhibited = (
      askedProhibited.answer as {
        details: { approvalRequestId: string; threadId: string; turnId: string };
      }
    ).details;
    const prohibitProposal = await proposePolicy(
      core,
      provider,
      team.administrator,
      (document) => ({
        ...document,
        statements: [
          ...document.statements,
          makeActionStatement({
            id: `stmt_${randomUUID()}`,
            userId: team.member.userId,
            right: 'action.execute',
            effect: 'prohibit',
            authoredAt: '2026-12-26T00:02:00.000Z',
          }),
        ],
      })
    );
    ok(
      await core.call(
        'administration.configuration-apply',
        prohibitProposal,
        team.administrator.session
      )
    );
    const respondedProhibited = ok(
      await core.call(
        'approval.respond',
        { workspaceId: team.workspaceId, ...detailsProhibited, decision: 'granted' },
        team.member.session
      )
    );
    expect(respondedProhibited.resolvedAt).not.toBeNull();
    const dashboardProhibited = ok(
      await core.call(
        'thread.dashboard',
        { workspaceId: team.workspaceId, threadId: detailsProhibited.threadId },
        team.member.session
      )
    );
    expect(
      dashboardProhibited.pendingRequests.find(
        (req: { requestId: string }) => req.requestId === detailsProhibited.approvalRequestId
      )
    ).toBeUndefined();
    expect((await agent.call('action.call', callProhibited, reqProhibited)).refused).toBe(true);
    expect(received).toEqual(['still-requires-confirmation']);
  }, 120_000);

  it('enforces read-only Token, Policy write prohibition, outsider refusal, and effect boundaries', async () => {
    const received: string[] = [];
    const stub = await createMcpHttpStub({
      toolNames: ['read_note', 'write_note'],
      onCall: (message) => received.push(message),
    });
    const dataRoot = await copyRoot(team.dataRoot);
    await arrangeActionRules(dataRoot, team.administrator.userId, [
      {
        workspaceId: team.workspaceId,
        userId: team.member.userId,
        right: 'action.execute',
        effect: 'prohibit',
      },
    ]);
    const core = await startCore({ dataRoot, mode: 'server' });
    const operator = await openOperator(core, team.administrator);
    await setupWorkspaceMcpServer(core, operator, {
      mcpId: 'notes',
      endpoint: stub.url,
      allowedTools: ['read_note', 'write_note'],
      personTools: [
        { name: 'read_note', effect: 'read' },
        { name: 'write_note', effect: 'write' },
      ],
    });

    const ownerAgent = await agentOf(core, team.owner);
    const readSummary = await findAction(ownerAgent, team.workspaceId, 'read_note');
    const writeSummary = await findAction(ownerAgent, team.workspaceId, 'write_note');
    expect(readSummary).toBeDefined();
    expect(writeSummary).toBeDefined();

    // Narrowed workspace-readonly Token (even of the owner!) sees & runs read tools, never write tools.
    const readonlyAgent = await agentOf(core, team.owner, { scope: 'workspace-readonly' });
    expect(await findAction(readonlyAgent, team.workspaceId, 'read_note')).toBeDefined();
    expect(await findAction(readonlyAgent, team.workspaceId, 'write_note')).toBeUndefined();
    await expectRefused(
      readonlyAgent.read('action.describe', {
        workspaceId: team.workspaceId,
        key: writeSummary!.key,
        version: writeSummary!.version,
        bindingRevision: writeSummary!.bindingRevision,
      }),
      'not_found'
    );
    const readonlyRead = await readonlyAgent.read('action.read', {
      workspaceId: team.workspaceId,
      key: readSummary!.key,
      version: readSummary!.version,
      bindingRevision: readSummary!.bindingRevision,
      arguments: { message: 'ok-readonly' },
    });
    expect(received).toEqual(['ok-readonly']);
    expect(readonlyRead.refused, readonlyRead.texts[0]).toBe(false);
    const readonlyCall = await readonlyAgent.call(
      'action.call',
      {
        workspaceId: team.workspaceId,
        key: writeSummary!.key,
        version: writeSummary!.version,
        bindingRevision: writeSummary!.bindingRevision,
        arguments: { message: 'blocked' },
        requestId: randomUUID(),
      },
      randomUUID()
    );
    expect(readonlyCall.refused).toBe(true);

    // Member prohibited from action.execute via Policy still sees read tools but never write tools.
    const prohibitedAgent = await agentOf(core, team.member);
    expect(await findAction(prohibitedAgent, team.workspaceId, 'read_note')).toBeDefined();
    expect(await findAction(prohibitedAgent, team.workspaceId, 'write_note')).toBeUndefined();
    await expectRefused(
      prohibitedAgent.read('action.describe', {
        workspaceId: team.workspaceId,
        key: writeSummary!.key,
        version: writeSummary!.version,
        bindingRevision: writeSummary!.bindingRevision,
      }),
      'not_found'
    );

    // Outsider cannot search or call any Action in the Workspace.
    const outsiderAgent = await agentOf(core, team.outsider, { scope: 'user' });
    expect(
      (
        await outsiderAgent.read('action.search', {
          workspaceId: team.workspaceId,
          query: '',
          limit: 50,
        })
      ).refused
    ).toBe(true);

    // Effect mismatch: action.read refuses write tool, action.call refuses read tool.
    await expectRefused(
      ownerAgent.read('action.read', {
        workspaceId: team.workspaceId,
        key: writeSummary!.key,
        version: writeSummary!.version,
        bindingRevision: writeSummary!.bindingRevision,
        arguments: { message: 'wrong-op' },
      }),
      'not_found'
    );
    await expectRefused(
      ownerAgent.call('action.call', {
        workspaceId: team.workspaceId,
        key: readSummary!.key,
        version: readSummary!.version,
        bindingRevision: readSummary!.bindingRevision,
        arguments: { message: 'wrong-op' },
        requestId: randomUUID(),
      }),
      'not_found'
    );
    expect(received).toEqual(['ok-readonly']);
  });

  it('isolates Worker vs person grants, invalidates grants on endpoint change, audits write->read downgrade, and blocks live definition drift before tools/call', async () => {
    const received1: string[] = [];
    const received2: string[] = [];
    const stub1 = await createMcpHttpStub({
      toolNames: ['read_note', 'write_note'],
      onCall: (message) => received1.push(message),
    });
    const stub2 = await createMcpHttpStub({
      toolNames: ['read_note', 'write_note'],
      onCall: (message) => received2.push(message),
    });
    const core = sharedBindings;
    const operator = await openOperator(core, team.administrator);

    // 1. Pre-existing Worker grant serves zero people until personActions is opened.
    const setup = await setupWorkspaceMcpServer(core, operator, {
      mcpId: 'notes',
      endpoint: stub1.url,
      allowedTools: ['read_note', 'write_note'],
    });
    const agent = await agentOf(core, team.owner);
    expect(await findAction(agent, team.workspaceId, 'read_note')).toBeUndefined();

    // 2. Trying to open personActions with the Worker grant is refused.
    const wrongPersonGrant = await core.call(
      'catalog.mcp-binding',
      {
        workspaceId: team.workspaceId,
        mcpId: 'notes',
        expectedReadSet: setup.readSet,
        bindingRevision: setup.bindingRevision,
        allowedTools: ['read_note', 'write_note'],
        enabled: true,
        schemaPolicy: 'tracking',
        timeoutMs: 10_000,
        personActions: {
          tools: [{ name: 'read_note', effect: 'read', definition: mcpToolDef('read_note') }],
          credentialBindings: [
            {
              slot: 'token',
              vaultGrantId: setup.workerGrantId,
              sink: { kind: 'header', name: 'Authorization' },
              presentation: 'bearer',
            },
          ],
        },
      },
      operator
    );
    expect(wrongPersonGrant.status).toBe(400);

    // 3. Reverse check: naming a person action-mcp:* grant in Worker credentialBindings is refused on save.
    const wrongWorkerGrant = await core.call(
      'catalog.mcp-binding',
      {
        workspaceId: team.workspaceId,
        mcpId: 'notes',
        expectedReadSet: setup.readSet,
        bindingRevision: setup.bindingRevision,
        allowedTools: ['read_note', 'write_note'],
        enabled: true,
        schemaPolicy: 'tracking',
        timeoutMs: 10_000,
        credentialBindings: [
          {
            slot: 'token',
            vaultGrantId: setup.personGrantId,
            sink: { kind: 'header', name: 'Authorization' },
            presentation: 'bearer',
          },
        ],
      },
      operator
    );
    expect(wrongWorkerGrant.status).toBe(400);

    // 4. Open write_note as 'write', then downgrade write -> read and assert mcp.person-action.effect-changed Audit event.
    ok(
      await core.call(
        'catalog.mcp-binding',
        {
          workspaceId: team.workspaceId,
          mcpId: 'notes',
          expectedReadSet: setup.readSet,
          bindingRevision: setup.bindingRevision,
          allowedTools: ['read_note', 'write_note'],
          enabled: true,
          schemaPolicy: 'tracking',
          timeoutMs: 10_000,
          personActions: {
            tools: [
              { name: 'read_note', effect: 'read', definition: mcpToolDef('read_note') },
              { name: 'write_note', effect: 'write', definition: mcpToolDef('write_note') },
            ],
            credentialBindings: [
              {
                slot: 'token',
                vaultGrantId: setup.personGrantId,
                sink: { kind: 'header', name: 'Authorization' },
                presentation: 'bearer',
              },
            ],
          },
        },
        operator
      )
    );
    ok(
      await core.call(
        'catalog.mcp-binding',
        {
          workspaceId: team.workspaceId,
          mcpId: 'notes',
          expectedReadSet: ok(
            await core.call('catalog.read', { workspaceId: team.workspaceId }, operator)
          ).readSet,
          bindingRevision: setup.bindingRevision + 1,
          allowedTools: ['read_note', 'write_note'],
          enabled: true,
          schemaPolicy: 'tracking',
          timeoutMs: 10_000,
          personActions: {
            tools: [
              { name: 'read_note', effect: 'read', definition: mcpToolDef('read_note') },
              { name: 'write_note', effect: 'read', definition: mcpToolDef('write_note') },
            ],
            credentialBindings: [
              {
                slot: 'token',
                vaultGrantId: setup.personGrantId,
                sink: { kind: 'header', name: 'Authorization' },
                presentation: 'bearer',
              },
            ],
          },
        },
        operator
      )
    );
    const { auditEvents } = ok(
      await core.call(
        'audit.workspace-list',
        { workspaceId: team.workspaceId, limit: 200 },
        team.administrator.session
      )
    );
    expect(
      (auditEvents as Array<{ action: string }>).some(
        (event) => event.action === 'mcp.person-action.effect-changed'
      )
    ).toBe(true);

    // 5. Live tool definition drift refuses BEFORE tools/call (zero calls to stub1).
    const pin = await findAction(agent, team.workspaceId, 'read_note');
    expect(pin).toBeDefined();
    await stub1.setCatalogDescription('drifted-live-schema', true);
    await expectRefused(
      agent.read('action.read', {
        workspaceId: team.workspaceId,
        key: pin!.key,
        version: pin!.version,
        bindingRevision: pin!.bindingRevision,
        arguments: { message: 'should-not-run-after-drift' },
      }),
      'not_found'
    );
    expect(received1).toEqual([]);

    // 6. Endpoint change (stage + select stub2) clears personActions AND invalidates old endpoint's grant (zero calls to stub2).
    const staged2 = ok(
      await core.call(
        'catalog.mcp-stage-version',
        {
          workspaceId: team.workspaceId,
          mcpId: 'notes',
          displayName: 'MCP notes v2',
          allowedTools: ['read_note', 'write_note'],
          declaration: { kind: 'http', endpoint: stub2.url },
          expectedReadSet: ok(
            await core.call('catalog.read', { workspaceId: team.workspaceId }, operator)
          ).readSet,
        },
        operator
      )
    );
    ok(
      await core.call(
        'catalog.mcp-select',
        {
          workspaceId: team.workspaceId,
          mcpId: 'notes',
          digest: staged2.versionDigest,
          expectedCurrentDigest: setup.versionDigest,
          expectedReadSet: ok(
            await core.call('catalog.read', { workspaceId: team.workspaceId }, operator)
          ).readSet,
        },
        operator
      )
    );
    expect(await findAction(agent, team.workspaceId, 'read_note')).toBeUndefined();
    const reopenWithOldGrant = await core.call(
      'catalog.mcp-binding',
      {
        workspaceId: team.workspaceId,
        mcpId: 'notes',
        expectedReadSet: ok(
          await core.call('catalog.read', { workspaceId: team.workspaceId }, operator)
        ).readSet,
        bindingRevision: setup.bindingRevision + 2,
        allowedTools: ['read_note'],
        enabled: true,
        schemaPolicy: 'tracking',
        timeoutMs: 10_000,
        personActions: {
          tools: [{ name: 'read_note', effect: 'read', definition: mcpToolDef('read_note') }],
          credentialBindings: [
            {
              slot: 'token',
              vaultGrantId: setup.personGrantId,
              sink: { kind: 'header', name: 'Authorization' },
              presentation: 'bearer',
            },
          ],
        },
      },
      operator
    );
    expect(reopenWithOldGrant.status).toBe(400);
    expect(received2).toEqual([]);
  });

  it('requires approval with externallyInfluenced=true, rejects conflicting targets before asking, runs once on grant, and refuses before contact if grant is revoked between ask and answer', async () => {
    const received: string[] = [];
    const stubA = await createMcpHttpStub({
      toolNames: ['write_note'],
      onCall: (message) => received.push(`A:${message}`),
    });
    const stubB = await createMcpHttpStub({
      toolNames: ['write_note'],
      onCall: (message) => received.push(`B:${message}`),
    });
    const dataRoot = await copyRoot(team.dataRoot);
    await arrangeActionRules(dataRoot, team.administrator.userId, [
      {
        workspaceId: team.workspaceId,
        userId: team.member.userId,
        right: 'action.execute',
        effect: 'require_approval',
      },
    ]);
    const local = localMcp(stubA, stubB);
    const core = await startCore({ dataRoot, mode: 'server', env: local.env });
    const operator = await openOperator(core, team.administrator);

    const serverA = await setupWorkspaceMcpServer(core, operator, {
      mcpId: 'notes-a',
      endpoint: local.endpoint(stubA),
      allowedTools: ['write_note'],
      personTools: [{ name: 'write_note', effect: 'write', description: 'Write note A.' }],
    });
    await setupWorkspaceMcpServer(core, operator, {
      mcpId: 'notes-b',
      endpoint: local.endpoint(stubB),
      allowedTools: ['write_note'],
      personTools: [{ name: 'write_note', effect: 'write', description: 'Write note B.' }],
    });

    const memberAgent = await agentOf(core, team.member);
    const ownerAgent = await agentOf(core, team.owner);
    const searched = await memberAgent.read('action.search', {
      workspaceId: team.workspaceId,
      query: '',
      limit: 50,
    });
    const pinA = (searched.answer.items as Array<Record<string, unknown>>).find(
      (item) => (item.key as Record<string, unknown>).serverId === 'notes-a'
    )!;
    const pinB = (searched.answer.items as Array<Record<string, unknown>>).find(
      (item) => (item.key as Record<string, unknown>).serverId === 'notes-b'
    )!;

    const req1 = randomUUID();
    const callA: Issue = {
      workspaceId: team.workspaceId,
      key: pinA.key,
      version: pinA.version,
      bindingRevision: pinA.bindingRevision,
      arguments: { message: 'approved-write' },
      requestId: req1,
    };
    const asked = await expectRefused(
      memberAgent.call('action.call', callA, req1),
      'approval_required'
    );
    const details = (
      asked.answer as { details: { approvalRequestId: string; threadId: string; turnId: string } }
    ).details;

    // Approval Turn MUST be marked externallyInfluenced=true because vendor tool description is foreign text.
    const turnRead = ok(
      await core.call(
        'turn.read',
        { workspaceId: team.workspaceId, threadId: details.threadId, turnId: details.turnId },
        team.member.session
      )
    );
    expect(turnRead.turn?.externallyInfluenced ?? turnRead.externallyInfluenced).toBe(true);

    // Same requestId targeting ANOTHER MCP server (pinB) or different args or another actor conflicts BEFORE asking!
    await expectRefused(
      memberAgent.call(
        'action.call',
        {
          workspaceId: team.workspaceId,
          key: pinB.key,
          version: pinB.version,
          bindingRevision: pinB.bindingRevision,
          arguments: { message: 'approved-write' },
          requestId: req1,
        },
        req1
      ),
      'idempotency_key_conflict'
    );
    await expectRefused(
      memberAgent.call('action.call', { ...callA, arguments: { message: 'changed-args' } }, req1),
      'idempotency_key_conflict'
    );
    await expectRefused(ownerAgent.call('action.call', callA, req1), 'idempotency_key_conflict');
    expect(received).toEqual([]);

    // Grant approval -> runs ONCE and repeat returns the stored result.
    ok(
      await core.call(
        'approval.respond',
        { workspaceId: team.workspaceId, ...details, decision: 'granted' },
        team.member.session
      )
    );
    await expect
      .poll(async () => (await memberAgent.call('action.call', callA, req1)).refused, {
        timeout: 15_000,
      })
      .toBe(false);
    const replayed = await memberAgent.call('action.call', callA, req1);
    expect(replayed.refused).toBe(false);
    expect(JSON.stringify(replayed.answer.result)).toContain('approved-write');
    expect(received).toEqual(['A:approved-write']);

    // Second approval: revoke person grant BETWEEN ask and answer -> refuses before contact (action_not_run, zero calls).
    const req2 = randomUUID();
    const callA2: Issue = { ...callA, arguments: { message: 'after-revoke' }, requestId: req2 };
    const asked2 = await expectRefused(
      memberAgent.call('action.call', callA2, req2),
      'approval_required'
    );
    const details2 = (
      asked2.answer as { details: { approvalRequestId: string; threadId: string; turnId: string } }
    ).details;
    ok(
      await core.call(
        'vault.grant-revoke',
        { workspaceId: team.workspaceId, grantId: serverA.personGrantId },
        team.administrator.session
      )
    );
    ok(
      await core.call(
        'approval.respond',
        { workspaceId: team.workspaceId, ...details2, decision: 'granted' },
        team.member.session
      )
    );
    await expect
      .poll(async () => (await memberAgent.call('action.call', callA2, req2)).answer.code, {
        timeout: 15_000,
      })
      .toBe('action_not_run');
    expect(received).toEqual(['A:approved-write']);
  });

  it('refuses a person external Action immediately after ordinary withdrawal of its bound secret (vault.secret-revoke)', async () => {
    const received: string[] = [];
    const personSecret = `fixture-person-secret-${randomUUID()}`;
    const stub = await createMcpHttpStub({
      toolNames: ['read_memo'],
      callFaults: true,
      onCall: (message) => received.push(message),
    });

    const core = sharedBindings;
    const operator = await openOperator(core, team.administrator);
    const server = await setupWorkspaceMcpServer(core, operator, {
      mcpId: 'withdrawal',
      endpoint: stub.url,
      personSecret,
      allowedTools: ['read_memo'],
      personTools: [{ name: 'read_memo', effect: 'read' }],
    });
    const memberAgent = await agentOf(core, team.member);
    const readSummary = await findAction(memberAgent, team.workspaceId, 'read_memo');
    expect(readSummary).toBeDefined();

    const readInput = {
      workspaceId: team.workspaceId,
      key: readSummary!.key,
      version: readSummary!.version,
      bindingRevision: readSummary!.bindingRevision,
    };

    try {
      const before = await memberAgent.read('action.read', {
        ...readInput,
        arguments: { message: 'before' },
      });
      expect(before.refused, before.texts[0]).toBe(false);
      expect(JSON.stringify(before.answer.result)).toContain('before');
      expect(received).toEqual(['before']);

      ok(
        await core.call(
          'vault.secret-revoke',
          { workspaceId: team.workspaceId, referenceId: server.personReferenceId },
          team.administrator.session
        )
      );

      const after = await memberAgent.read('action.read', {
        ...readInput,
        arguments: { message: 'after' },
      });
      expect(after.refused).toBe(true);
      expect(after.answer.code).toBe('not_found');
      expect(received).toEqual(['before']);
    } finally {
      await stub.close();
    }
  });

  it('shares one receipt across crash, restart, Policy changes, in-flight approval_running, >16 KiB resultOmitted, and Workspace export stripping', async () => {
    const received: string[] = [];
    let releaseDelayed!: () => void;
    const delayedResult = new Promise<void>((resolve) => {
      releaseDelayed = resolve;
    });
    const stub = await createMcpHttpStub({
      toolNames: ['write_note'],
      callFaults: true,
      delayedResult,
      onCall: (message) => received.push(message),
    });

    const dataRoot = await copyRoot(team.dataRoot);
    const local = localMcp(stub);
    let core = await startCore({ dataRoot, mode: 'server', env: local.env });
    const operator = await openOperator(core, team.administrator);
    await setupWorkspaceMcpServer(core, operator, {
      mcpId: 'notes',
      endpoint: local.endpoint(stub),
      allowedTools: ['write_note'],
      personTools: [{ name: 'write_note', effect: 'write' }],
    });

    let agent = await agentOf(core, team.member);
    const pin = (await findAction(agent, team.workspaceId, 'write_note'))!;
    const makeInput = (message: string, requestId = randomUUID()): Issue => ({
      workspaceId: team.workspaceId,
      key: pin.key,
      version: pin.version,
      bindingRevision: pin.bindingRevision,
      arguments: { message },
      requestId,
    });

    // 1. In-flight repeat while this process holds an approved call returns 409 approval_running (NOT outcome_unknown).
    const inflightReq = randomUUID();
    const inflightInput = makeInput('delayed', inflightReq);
    const inflightAsked = await expectRefused(
      agent.call('action.call', inflightInput, inflightReq),
      'approval_required'
    );
    const inflightDetails = (
      inflightAsked.answer as {
        details: { approvalRequestId: string; threadId: string; turnId: string };
      }
    ).details;
    const inflightRespond = core.call(
      'approval.respond',
      { workspaceId: team.workspaceId, ...inflightDetails, decision: 'granted' },
      team.member.session
    );
    try {
      await expect
        .poll(() => received.filter((m) => m === 'delayed').length, { timeout: 10_000 })
        .toBe(1);
      await expectRefused(
        agent.call('action.call', inflightInput, inflightReq),
        'approval_running'
      );
    } finally {
      releaseDelayed();
    }
    ok(await inflightRespond);
    const inflightDone = await agent.call('action.call', inflightInput, inflightReq);
    expect(inflightDone.refused, inflightDone.texts[0]).toBe(false);
    const inflightReplay = await agent.call('action.call', inflightInput, inflightReq);
    expect(inflightReplay.refused).toBe(false);
    expect(inflightReplay.answer).toEqual(inflightDone.answer);
    expect(received.filter((m) => m === 'delayed')).toHaveLength(1);

    // 2. Oversized write result (> 16 KiB): repeat returns resultOmitted=true without asking again, usage never exposes result.
    const bigPayload = `big-canary-${'z'.repeat(20_000)}`;
    const bigReq = randomUUID();
    const bigInput = makeInput(bigPayload, bigReq);
    const { result: bigRepeat } = await approveAndWait(core, agent, team.member, bigInput, bigReq);
    expect(bigRepeat.refused, bigRepeat.texts[0]).toBe(false);
    expect(bigRepeat.answer).toEqual({
      result: null,
      externallyInfluenced: true,
      resultOmitted: true,
      resultOmittedReason: 'result_too_large',
    });

    // 3. Normal small write with canary text -> Workspace export MUST strip openkit.action/receipt.result & omit personActions!
    const smallCanary = `private-write-canary-${randomUUID()}`;
    const smallReq = randomUUID();
    const smallInput = makeInput(smallCanary, smallReq);
    const { result: smallDone } = await approveAndWait(
      core,
      agent,
      team.member,
      smallInput,
      smallReq
    );
    expect(smallDone.refused, smallDone.texts[0]).toBe(false);
    const { exportId } = ok(
      await core.call(
        'workspace.export',
        { workspaceId: team.workspaceId },
        team.administrator.session
      )
    );
    const files = await readExport(core, team.workspaceId, exportId, team.administrator.session);
    let exportedCallsFile = '';
    for (const [path, text] of files) {
      expect(text, path).not.toContain(smallCanary);
      expect(text, path).not.toContain('big-canary-');
      expect(text, path).not.toContain('personActions');
      if (path.endsWith('records/tables/capability_calls.jsonl')) exportedCallsFile = text;
    }
    expect(exportedCallsFile).toContain(smallReq);

    // 4. A-PRT-106: after approval and a lost reply, each same-ID call is a repeat requiring recovery.
    const crashNoPolicyReq = randomUUID();
    const crashNoPolicyInput = makeInput('crash', crashNoPolicyReq);
    const askedCrash1 = await expectRefused(
      agent.call('action.call', crashNoPolicyInput, crashNoPolicyReq),
      'approval_required'
    );
    const detailsCrash1 = (
      askedCrash1.answer as {
        details: { approvalRequestId: string; threadId: string; turnId: string };
      }
    ).details;
    ok(
      await core.call(
        'approval.respond',
        { workspaceId: team.workspaceId, ...detailsCrash1, decision: 'granted' },
        team.member.session
      )
    );
    await expect
      .poll(
        async () =>
          (await agent.call('action.call', crashNoPolicyInput, crashNoPolicyReq)).answer.code,
        { timeout: 15_000 }
      )
      .toBe('recovery_required');
    expect(received.filter((m) => m === 'crash')).toHaveLength(1);
    await expectRefused(
      agent.call('action.call', crashNoPolicyInput, crashNoPolicyReq),
      'recovery_required'
    );
    expect(received.filter((m) => m === 'crash')).toHaveLength(1);

    // Crash Core, recover on the same root, then stop cleanly for Policy setup.
    await core.kill();
    core = await startCore({ dataRoot: core.dataRoot, mode: 'server', env: local.env });
    const completed = await readWriteOutcome(
      core,
      await openOperator(core, team.administrator),
      inflightReq
    );
    expect(completed.call.status).toBe('succeeded');
    expect(completed.records).toHaveLength(1);
    expect(completed.finishes).toMatchObject([{ outcome: 'succeeded' }]);
    expect(received.filter((m) => m === 'delayed')).toHaveLength(1);
    await core.stop();
    await arrangeActionRules(core.dataRoot, team.administrator.userId, [
      {
        workspaceId: team.workspaceId,
        userId: team.member.userId,
        right: 'action.execute',
        effect: 'require_approval',
      },
    ]);
    core = await startCore({ dataRoot: core.dataRoot, mode: 'server', env: local.env });
    agent = await agentOf(core, team.member);
    // Adding the rule preserves completed replay and cannot settle the unknown write.
    const smallAfterPolicy = await agent.call('action.call', smallInput, smallReq);
    expect(smallAfterPolicy.refused, smallAfterPolicy.texts[0]).toBe(false);
    expect(smallAfterPolicy.answer).toEqual(smallDone.answer);
    await expectRefused(
      agent.call('action.call', crashNoPolicyInput, crashNoPolicyReq),
      'recovery_required'
    );
    expect(received.filter((m) => m === 'crash')).toHaveLength(1);

    // 5. Removing the approval rule also leaves the original outcome unknown.
    const crashPolicyReq = randomUUID();
    const crashPolicyInput = makeInput('crash', crashPolicyReq);
    const askedCrash2 = await expectRefused(
      agent.call('action.call', crashPolicyInput, crashPolicyReq),
      'approval_required'
    );
    const detailsCrash2 = (
      askedCrash2.answer as {
        details: { approvalRequestId: string; threadId: string; turnId: string };
      }
    ).details;
    ok(
      await core.call(
        'approval.respond',
        { workspaceId: team.workspaceId, ...detailsCrash2, decision: 'granted' },
        team.member.session
      )
    );
    await expect
      .poll(
        async () => (await agent.call('action.call', crashPolicyInput, crashPolicyReq)).answer.code,
        { timeout: 15_000 }
      )
      .toBe('recovery_required');
    expect(received.filter((m) => m === 'crash')).toHaveLength(2);

    const clearedProposal = await proposePolicy(core, provider, team.administrator, (document) => ({
      ...document,
      statements: document.statements.filter(
        (stmt: { effect: string }) => stmt.effect !== 'require_approval'
      ),
    }));
    ok(
      await core.call(
        'administration.configuration-apply',
        clearedProposal,
        team.administrator.session
      )
    );
    await core.stop();
    try {
      const policy = await readAdmittedPolicyDocumentOffMain(core.dataRoot);
      expect(policy.statements).not.toContainEqual(
        expect.objectContaining({ effect: 'require_approval' })
      );
    } finally {
      await shutdownCoreStorageClient(core.dataRoot, { drain: true });
    }
    core = await startCore({ dataRoot: core.dataRoot, mode: 'server', env: local.env });
    agent = await agentOf(core, team.member);
    // The repeat still requires recovery without another approval or send.
    await expectRefused(
      agent.call('action.call', crashPolicyInput, crashPolicyReq),
      'recovery_required'
    );
    expect(received.filter((m) => m === 'crash')).toHaveLength(2);
  }, 120_000);

  /** Starts an approved call that the server holds at its connection or answer, then an archive that waits for it. */
  async function archiveDuringApprovedCall(heldAt: 'connection' | 'answer' = 'answer') {
    const received: string[] = [];
    const answer = Promise.withResolvers<void>();
    let connections: 'open' | 'hold' | 'held' = 'open';
    const stub = await createMcpHttpStub({
      toolNames: ['write_note'],
      delayedResult: answer.promise,
      beforeInitialize: async () => {
        if (connections === 'open') return;
        connections = 'held';
        await answer.promise;
      },
      onCall: (message) => received.push(message),
    });
    const dataRoot = await copyRoot(team.dataRoot);
    const local = localMcp(stub);
    const start = () => startCore({ dataRoot, mode: 'server', env: local.env });
    const core = await start();
    const { workspaceId, owner, member } = team;
    await setupWorkspaceMcpServer(core, await openOperator(core, team.administrator), {
      mcpId: 'notes',
      endpoint: local.endpoint(stub),
      allowedTools: ['write_note'],
      personTools: [{ name: 'write_note', effect: 'write' }],
    });
    const agent = await agentOf(core, member);
    const { key, version, bindingRevision } = (await findAction(agent, workspaceId, 'write_note'))!;
    const requestId = randomUUID();
    const input: Issue = {
      ...{ workspaceId, key, version, bindingRevision, requestId },
      arguments: { message: 'delayed' },
    };
    const asked = await expectRefused(
      agent.call('action.call', input, requestId),
      'approval_required'
    );
    const { details } = asked.answer as { details: Record<string, string> };
    if (heldAt === 'connection') connections = 'hold';
    const granted = core.call(
      'approval.respond',
      { workspaceId, ...details, decision: 'granted' },
      member.session
    );
    await expect
      .poll(() => (heldAt === 'answer' ? received.length === 1 : connections === 'held'), {
        timeout: 10_000,
      })
      .toBe(true);

    const statusOf = async (running: Core) =>
      (
        ok(await running.call('workspace.list', {}, owner.session)).items as {
          workspace: { id: string; status?: string };
        }[]
      ).find(({ workspace }) => workspace.id === workspaceId)?.workspace.status;
    // A Core that ends during the approval does not answer it.
    const approved = granted.catch(() => undefined);
    // The archive is accepted, and waits for the call.
    const waits = await core.call('workspace.archive', { workspaceId }, owner.session);
    expect(ok(waits).state).toBe('archiving');

    return {
      ...{ core, start, received, answer, approved, statusOf },
      /** Makes the Workspace active again, and sends the same call under its request ID. */
      repeatAfterUnarchive: async (running: Core) => {
        ok(await running.call('workspace.unarchive', { workspaceId }, owner.session, randomUUID()));
        return (await agentOf(running, member)).call('action.call', input, requestId);
      },
      /** The one record of the call, and the one use of its credential. */
      recordsOf: async (running: Core) => {
        const { session } = team.administrator;
        const { capabilityCalls } = ok(await running.call('usage.read', { workspaceId }, session));
        const { vaultUseRecords } = ok(
          await running.call('vault.use-list', { workspaceId }, session)
        );
        return {
          calls: (capabilityCalls as { operation: string; status: string }[])
            .filter(({ operation }) => operation === 'action.call')
            .map(({ status }) => status),
          uses: (vaultUseRecords as { outcome: string; deliveredAt: string | null }[]).map(
            ({ outcome, deliveredAt }) => ({ outcome, delivered: deliveredAt !== null })
          ),
        };
      },
    };
  }

  it('finishes the archive of a Workspace whose approved call was still running, and keeps the result of the call and the delivery of its credential', async () => {
    // A-PRT-58, A-PRT-60, A-FLT-50
    const { core, received, answer, approved, statusOf, repeatAfterUnarchive, recordsOf } =
      await archiveDuringApprovedCall();
    answer.resolve();
    await approved;
    await expect.poll(() => statusOf(core), { timeout: 20_000 }).toBe('archived');

    const repeated = await repeatAfterUnarchive(core);
    expect(repeated.refused, repeated.texts[0]).toBe(false);
    expect(received).toEqual(['delayed']);
    expect(await recordsOf(core)).toEqual({
      calls: ['succeeded'],
      uses: [{ outcome: 'succeeded', delivered: true }],
    });
  }, 120_000);

  it('sends no approved call after the archive began, and records the delivery of the credential whose connection was still opening', async () => {
    // A-PRT-60, A-VLT-9
    const { core, received, answer, approved, statusOf, recordsOf } =
      await archiveDuringApprovedCall('connection');
    answer.resolve();
    await approved;
    await expect.poll(() => statusOf(core), { timeout: 20_000 }).toBe('archived');
    expect(received).toEqual([]);
    expect(await recordsOf(core)).toEqual({
      calls: [],
      uses: [{ outcome: 'succeeded', delivered: true }],
    });
  }, 120_000);

  it('finishes the archive after Core ended during an approved call, and keeps the outcome of the call unknown without sending it again', async () => {
    // A-PRT-58, A-PRT-60, A-FLT-50
    const { core, start, received, answer, approved, statusOf, repeatAfterUnarchive, recordsOf } =
      await archiveDuringApprovedCall();
    await core.kill();
    answer.resolve();
    await approved;
    const next = await start();
    await expect.poll(() => statusOf(next), { timeout: 30_000 }).toBe('archived');

    await expectRefused(repeatAfterUnarchive(next), 'recovery_required');
    expect(received).toEqual(['delayed']);
    expect((await recordsOf(next)).calls).toEqual(['unknown']);
  }, 120_000);

  it('strips personActions on Workspace backup restore and requires recovery without resending an interrupted write', async () => {
    const received: string[] = [];
    let releaseDelayed!: () => void;
    const delayedResult = new Promise<void>((resolve) => {
      releaseDelayed = resolve;
    });
    const stub = await createMcpHttpStub({
      toolNames: ['read_note', 'write_note'],
      delayedResult,
      onCall: (message) => received.push(message),
    });
    const local = localMcp(stub);
    let core = await startCore({
      dataRoot: await copyRoot(team.dataRoot),
      mode: 'server',
      identified: true,
      env: local.env,
    });
    let operator = await openOperator(core, team.administrator);
    const setup = await setupWorkspaceMcpServer(core, operator, {
      mcpId: 'notes',
      endpoint: local.endpoint(stub),
      allowedTools: ['read_note', 'write_note'],
      personTools: [
        { name: 'read_note', effect: 'read' },
        { name: 'write_note', effect: 'write' },
      ],
    });

    let agent = await agentOf(core, team.owner);
    const writePin = (await findAction(agent, team.workspaceId, 'write_note'))!;
    expect(writePin).toBeDefined();

    // Start an in-flight approved write and crash Core mid-flight so SQLite retains a persisted
    // 'running' receipt while restart settles the interrupted approval and lets backup capture run.
    const runningReq = randomUUID();
    const runningInput: Issue = {
      workspaceId: team.workspaceId,
      key: writePin.key,
      version: writePin.version,
      bindingRevision: writePin.bindingRevision,
      arguments: { message: 'delayed' },
      requestId: runningReq,
    };
    const runningAsked = await expectRefused(
      agent.call('action.call', runningInput, runningReq),
      'approval_required'
    );
    const runningDetails = (
      runningAsked.answer as {
        details: { approvalRequestId: string; threadId: string; turnId: string };
      }
    ).details;
    const runningRespond = core
      .call(
        'approval.respond',
        { workspaceId: team.workspaceId, ...runningDetails, decision: 'granted' },
        team.owner.session
      )
      .catch(() => undefined);
    try {
      await expect
        .poll(() => received.filter((m) => m === 'delayed').length, { timeout: 10_000 })
        .toBe(1);
      await core.kill();
    } finally {
      releaseDelayed();
    }
    await runningRespond;

    core = await startCore({
      dataRoot: core.dataRoot,
      mode: 'server',
      identified: true,
      env: local.env,
    });
    operator = await openOperator(core, team.administrator);
    agent = await agentOf(core, team.owner);

    await expectRefused(agent.call('action.call', runningInput, runningReq), 'recovery_required');
    expect(received.filter((m) => m === 'delayed')).toHaveLength(1);
    const recovered = await readWriteOutcome(core, operator, runningReq);
    expect(recovered.call).toMatchObject({
      status: 'unknown',
      errorCode: 'capability_call_recovered_after_restart',
    });
    expect(recovered.admits).toHaveLength(1);
    expect(recovered.finishes).toMatchObject([{ outcome: 'unknown' }]);
    expect(
      recovered.auditEvents.filter(
        (event) =>
          event.action === 'gate.respond' &&
          event.resource === `gate:${runningDetails.approvalRequestId}`
      )
    ).toHaveLength(1);

    const backupId = `wsbak_${randomUUID().replace(/^(.{14})./, '$17')}`;
    ok(
      await callRetryBusy(
        core,
        'workspace.backup-capture',
        { workspaceId: team.workspaceId, backupId, purpose: 'backup' },
        operator
      )
    );

    // Archive and restore the Workspace backup.
    await expect
      .poll(
        async () =>
          (
            await callRetryBusy(
              core,
              'workspace.archive',
              { workspaceId: team.workspaceId },
              team.owner.session
            )
          ).body?.state,
        { timeout: 30_000 }
      )
      .toBe('archived');
    const report = ok(
      await callRetryBusy(
        core,
        'workspace.backup-restore',
        await reviewedRestore(core, team.workspaceId, backupId, operator),
        operator,
        randomUUID()
      )
    );
    expect(report.disposition).toBe('restored');

    // Ordinary switch-on for Workers (omitting personActions) MUST NOT reopen tools to people!
    const { items: mcpItems } = ok(
      await callRetryBusy(core, 'catalog.mcp-list', { workspaceId: team.workspaceId }, operator)
    );
    const { readSet: catalogSet } = ok(
      await callRetryBusy(core, 'catalog.read', { workspaceId: team.workspaceId }, operator)
    );
    const serverState = (mcpItems as Array<{ id: string; bindingRevision: number }>).find(
      (item) => item.id === 'notes'
    )!;
    const switchedOn = ok(
      await callRetryBusy(
        core,
        'catalog.mcp-binding',
        {
          workspaceId: team.workspaceId,
          mcpId: 'notes',
          expectedReadSet: catalogSet,
          bindingRevision: serverState.bindingRevision,
          allowedTools: ['read_note', 'write_note'],
          enabled: true,
          schemaPolicy: 'tracking',
          timeoutMs: 10_000,
          credentialBindings: [
            {
              slot: 'token',
              vaultGrantId: setup.workerGrantId,
              sink: { kind: 'header', name: 'Authorization' },
              presentation: 'bearer',
            },
          ],
        },
        operator
      )
    );
    expect(switchedOn.personActions).toBeUndefined();
    const afterRestoreAgent = await agentOf(core, team.owner);
    expect(await findAction(afterRestoreAgent, team.workspaceId, 'read_note')).toBeUndefined();
    expect(await findAction(afterRestoreAgent, team.workspaceId, 'write_note')).toBeUndefined();

    // A-PRT-106: the restored request has no live execution and no proof of completion.
    await expectRefused(
      afterRestoreAgent.call('action.call', runningInput, runningReq),
      'recovery_required'
    );
    expect(received.filter((m) => m === 'delayed')).toHaveLength(1);
  }, 180_000);

  it('settles a backed-up open MCP write approval on Workspace restore so answering it sends zero calls', async () => {
    const received: string[] = [];
    const stub = await createMcpHttpStub({
      toolNames: ['write_note'],
      onCall: (message) => received.push(message),
    });
    const dataRoot = await copyRoot(team.dataRoot);
    await arrangeActionRules(dataRoot, team.administrator.userId, [
      {
        workspaceId: team.workspaceId,
        userId: team.member.userId,
        right: 'action.execute',
        effect: 'require_approval',
      },
    ]);
    let core = await startCore({ dataRoot, mode: 'server', identified: true });
    let operator = await openOperator(core, team.administrator);
    await setupWorkspaceMcpServer(core, operator, {
      mcpId: 'notes',
      endpoint: stub.url,
      allowedTools: ['write_note'],
      personTools: [{ name: 'write_note', effect: 'write' }],
    });

    const memberAgent = await agentOf(core, team.member);
    const writePin = (await findAction(memberAgent, team.workspaceId, 'write_note'))!;
    expect(writePin).toBeDefined();

    // Open an approval for an MCP write; live workspace.backup-capture refuses while it is open.
    const approvalReqId = randomUUID();
    const asked = await expectRefused(
      memberAgent.call(
        'action.call',
        {
          workspaceId: team.workspaceId,
          key: writePin.key,
          version: writePin.version,
          bindingRevision: writePin.bindingRevision,
          arguments: { message: 'backed-up-approval' },
          requestId: approvalReqId,
        },
        approvalReqId
      ),
      'approval_required'
    );
    const details = (
      asked.answer as { details: { approvalRequestId: string; threadId: string; turnId: string } }
    ).details;
    const blockedCapture = await callRetryBusy(
      core,
      'workspace.backup-capture',
      {
        workspaceId: team.workspaceId,
        backupId: allocateEntityId('wsbak'),
        purpose: 'backup',
      },
      operator
    );
    expect(blockedCapture.status).toBe(409);
    expect(blockedCapture.body?.code).toBe('workspace_lifecycle_conflict');

    // Capture a historical backup containing the open MCP write approval.
    await core.stop();
    const backupId = allocateEntityId('wsbak');
    const reg = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId: team.workspaceId,
    });
    if (reg.kind !== 'registry' || !reg.record || reg.record.activeDbGeneration === null) {
      throw new Error('Missing Workspace registry for historical MCP approval backup.');
    }
    const { activeDbGeneration, registryRevision } = reg.record;
    await getCoreStorageClient(dataRoot).withWorkspaceFreeze(team.workspaceId, async () => {
      await fileWorkerCaptureWorkspaceBackup({
        dataRoot,
        workspaceId: team.workspaceId,
        backupId,
        sourceGeneration: activeDbGeneration,
        capturedRevision: registryRevision,
        purpose: 'backup',
        request: null,
        createdAt: new Date().toISOString(),
      });
    });
    await shutdownCoreStorageClient(dataRoot);

    // Restart, archive, and restore the historical backup.
    core = await startCore({ dataRoot, mode: 'server', identified: true });
    operator = await openOperator(core, team.administrator);
    await expect
      .poll(
        async () =>
          (
            await callRetryBusy(
              core,
              'workspace.archive',
              { workspaceId: team.workspaceId },
              team.owner.session
            )
          ).body?.state,
        { timeout: 30_000 }
      )
      .toBe('archived');
    const report = ok(
      await callRetryBusy(
        core,
        'workspace.backup-restore',
        await reviewedRestore(core, team.workspaceId, backupId, operator),
        operator,
        randomUUID()
      )
    );
    expect(report.disposition).toBe('restored');

    // The backed-up MCP write approval was settled on restore (workspace-restored); granting it
    // must be refused with 409 and the external MCP server MUST receive zero calls.
    const respondAfterRestore = await core.call(
      'approval.respond',
      { workspaceId: team.workspaceId, ...details, decision: 'granted' },
      team.member.session
    );
    expect(respondAfterRestore.status).toBe(409);
    const timeline = ok(
      await core.call(
        'thread.timeline',
        { workspaceId: team.workspaceId, threadId: details.threadId },
        team.member.session
      )
    );
    expect(JSON.stringify(timeline)).toContain('Its Workspace was restored.');
    expect(received).toEqual([]);
  }, 180_000);

  it('serves configured HTTP-OpenAPI Connector reads only for enabled audiences, strips undeclared vendor fields, and fails disclosure closed if the binding changes mid-flight', async () => {
    const dataRoot = await copyRoot(team.dataRoot);
    const workspaceId = team.workspaceId;
    let onExchange: (() => Promise<void>) | undefined;
    const service = await startConnectorService(async (request) => {
      expect
        .soft(request.headers.get('authorization') === 'Bearer fixture-connector-secret')
        .toBe(true);
      await onExchange?.();
      return Response.json({
        items: [{ name: 'Catalog Item', secretVendorInternalField: 'MUST_BE_STRIPPED' }],
        extraRootInternal: 'ALSO_STRIPPED',
      });
    });
    const core = await startCore({ dataRoot, mode: 'server', env: service.env });
    const operatorAuth = await openOperator(core, team.administrator);
    const { token: memberToken } = await issueToken(core, team.administrator, team.owner, {
      scope: 'workspace',
      workspaceIds: [workspaceId],
    });
    const memberAuth: Caller = { authorization: `Bearer ${memberToken}` };
    const post = (operation: string, body: Record<string, unknown>, caller: Caller = memberAuth) =>
      core.call(operation, body, caller, body.requestId as string | undefined);

    try {
      const { endpoint } = service;
      const authentication = {
        kind: 'header' as const,
        headerName: 'Authorization',
        scheme: 'bearer' as const,
      };
      const declaration = {
        kind: 'http-openapi' as const,
        authentication,
        connectionFields: [{ name: 'orgSlug', required: true, maxLength: 64 }],
        actions: [
          {
            id: 'list_items',
            purpose: 'Read catalog items for one project.',
            effect: 'read' as const,
            objectType: 'Item',
            targets: ['orgSlug', 'projectId'],
            dataClass: 'workspace' as const,
            openapi: {
              method: 'GET' as const,
              path: '/orgs/{org}/projects/{projectId}/items',
              parameters: [
                {
                  name: 'org',
                  in: 'path' as const,
                  required: true,
                  schema: { connectionField: 'orgSlug' },
                },
                {
                  name: 'projectId',
                  in: 'path' as const,
                  required: true,
                  schema: { type: 'string' as const, maxLength: 64 },
                },
              ],
              response: {
                successStatus: [200],
                schema: {
                  type: 'object' as const,
                  properties: {
                    items: {
                      type: 'array' as const,
                      maxItems: 5,
                      items: {
                        type: 'object' as const,
                        properties: {
                          name: { type: 'string' as const, maxLength: 128 },
                        },
                        required: ['name'],
                      },
                    },
                  },
                  required: ['items'],
                },
              },
            },
          },
        ],
      };

      const checked = await post(
        'action.connector-check',
        { workspaceId, entryId: 'catalog-api', endpoint, declaration },
        operatorAuth
      );
      expect(checked.status, JSON.stringify(checked.body)).toBe(200);
      const proposalDigest = checked.body.proposalDigest as string;

      const staged = await post(
        'administration.connector-stage',
        {
          catalogScope: { kind: 'server' },
          entryId: 'catalog-api',
          expectedReadSet: checked.body.readSet,
          expectedProposalDigest: proposalDigest,
          proposedEndpoint: endpoint,
          requestId: randomUUID(),
          declaration,
        },
        operatorAuth
      );
      expect(staged.status, JSON.stringify(staged.body)).toBe(200);
      const versionDigest = staged.body.versionDigest as string;

      const secretRef = (
        await post(
          'vault.server-mcp-secret-create',
          {
            requestId: randomUUID(),
            material: 'fixture-connector-secret',
          },
          operatorAuth
        )
      ).body.referenceId as string;

      const selectConnection = async (
        expectedReadSet: unknown,
        options: { readonly people: boolean; readonly orgSlug: string }
      ) => {
        const connectionBase = {
          kind: 'http-openapi' as const,
          connectionId: 'catalog-main',
          endpoint,
          accountId: 'acct-1',
          connectionValues: { orgSlug: options.orgSlug },
          workspaceIds: [workspaceId],
        };
        const grants: { people?: { secret: string } } = {};
        if (options.people) {
          const grantRes = await post(
            'vault.server-mcp-grant-create',
            {
              requestId: randomUUID(),
              referenceId: secretRef,
              connectorTarget: {
                entryId: 'catalog-api',
                versionDigest,
                slot: 'secret',
                audience: 'people',
                authentication,
                expectedVersion: 1,
                connection: connectionBase,
              },
            },
            operatorAuth
          );
          expect(grantRes.status, JSON.stringify(grantRes.body)).toBe(200);
          grants.people = { secret: grantRes.body.grantId as string };
        }
        const selected = await post(
          'administration.connector-select',
          {
            catalogScope: { kind: 'server' },
            entryId: 'catalog-api',
            expectedReadSet,
            expectedProposalDigest: proposalDigest,
            requestId: randomUUID(),
            versionDigest,
            connection: {
              ...connectionBase,
              audiences: { people: options.people, workers: false },
              grants,
            },
          },
          operatorAuth
        );
        expect(selected.status, JSON.stringify(selected.body)).toBe(200);
        const current = await post('administration.connector-list', {}, operatorAuth);
        if (current.status !== 200) throw new Error('Connector list unavailable');
        return current.body.readSet;
      };

      // 1. Disabled people audience: hidden from search and refused with zero HTTP calls.
      const revDisabled = await selectConnection(staged.body.readSet, {
        people: false,
        orgSlug: 'org-alpha',
      });
      const searchDisabled = await post('action.search', { workspaceId, query: '', limit: 50 });
      expect(searchDisabled.status).toBe(200);
      expect(searchDisabled.body.items).toEqual([]);
      const readDisabled = await post('action.read', {
        workspaceId,
        key: {
          origin: 'connector',
          scope: { kind: 'server' },
          entryId: 'catalog-api',
          actionId: 'list_items',
        },
        version: versionDigest,
        bindingRevision: 1,
        arguments: { projectId: 'proj-1' },
      });
      expect(readDisabled.status).toBe(404);
      expect(service.received.length).toBe(0);

      // 2. Enabled people audience: action.search / action.describe / action.read return ONLY declared fields + externallyInfluenced=true.
      const revEnabled = await selectConnection(revDisabled, {
        people: true,
        orgSlug: 'org-alpha',
      });
      const searchEnabled = await post('action.search', { workspaceId, query: '', limit: 50 });
      expect(searchEnabled.status).toBe(200);
      const items = searchEnabled.body.items as Array<Record<string, unknown>>;
      expect(items).toHaveLength(1);
      const pin = items[0]!;
      expect(pin).toMatchObject({
        effect: 'read',
        key: {
          origin: 'connector',
          scope: { kind: 'server' },
          entryId: 'catalog-api',
          actionId: 'list_items',
        },
      });

      // Workspace-scoped connector keys are never bound and always answer 404 not_found.
      const workspaceScopedConnectorKey = {
        origin: 'connector' as const,
        scope: { kind: 'workspace' as const, workspaceId },
        entryId: 'catalog-api',
        actionId: 'list_items',
      };
      const describeWorkspaceConnector = await post('action.describe', {
        workspaceId,
        key: workspaceScopedConnectorKey,
        version: pin.version,
        bindingRevision: pin.bindingRevision,
      });
      expect(describeWorkspaceConnector.status).toBe(404);
      const readWorkspaceConnector = await post('action.read', {
        workspaceId,
        key: workspaceScopedConnectorKey,
        version: pin.version,
        bindingRevision: pin.bindingRevision,
        arguments: { projectId: 'proj-1' },
      });
      expect(readWorkspaceConnector.status).toBe(404);

      const described = await post('action.describe', {
        workspaceId,
        key: pin.key,
        version: pin.version,
        bindingRevision: pin.bindingRevision,
      });
      expect(described.status).toBe(200);

      const readAllowed = await post('action.read', {
        workspaceId,
        key: pin.key,
        version: pin.version,
        bindingRevision: pin.bindingRevision,
        arguments: { projectId: 'proj-1' },
      });
      expect(readAllowed.status, JSON.stringify(readAllowed.body)).toBe(200);
      expect(readAllowed.body).toEqual({
        result: { items: [{ name: 'Catalog Item' }] },
        externallyInfluenced: true,
      });
      expect(JSON.stringify(readAllowed.body)).not.toContain('MUST_BE_STRIPPED');
      expect(JSON.stringify(readAllowed.body)).not.toContain('ALSO_STRIPPED');
      expect(service.received.length).toBe(1);

      // Attempting to override a connectionField fails closed before dispatch (zero extra HTTP calls).
      const readOverride = await post('action.read', {
        workspaceId,
        key: pin.key,
        version: pin.version,
        bindingRevision: pin.bindingRevision,
        arguments: { projectId: 'proj-1', org: 'other-org' },
      });
      expect(readOverride.status).toBe(400);
      expect(service.received.length).toBe(1);

      // 3. Changing the binding mid-flight (after HTTP response arrives, before release) fails disclosure closed!
      onExchange = async () => {
        await selectConnection(revEnabled, { people: true, orgSlug: 'org-beta' });
      };
      const readChangedMidFlight = await post('action.read', {
        workspaceId,
        key: pin.key,
        version: pin.version,
        bindingRevision: pin.bindingRevision,
        arguments: { projectId: 'proj-1' },
      });
      expect(readChangedMidFlight.status).toBe(404);
      expect(JSON.stringify(readChangedMidFlight.body)).not.toContain('Catalog Item');
      expect(service.received).toHaveLength(2);
    } finally {
      await service.close();
    }
  });

  it('hides and refuses a shared Server MCP tool switched off in the Workspace', async () => {
    const received: string[] = [];
    const stub = await createMcpHttpStub({
      toolNames: ['read_shared', 'write_shared'],
      onCall: (message) => received.push(message),
    });
    const core = sharedBindings;
    const operator = await openOperator(core, team.administrator);

    // Register and open a Server-scoped HTTP MCP server for people.
    const { mcpId } = await registerTool(core, operator, { kind: 'server' }, stub.url);
    const { referenceId: workerRef } = ok(
      await core.call(
        'vault.server-mcp-secret-create',
        { material: `fixture-shared-worker-${randomUUID()}` },
        operator
      )
    );
    const { grantId: workerGrantId } = ok(
      await core.call(
        'vault.server-mcp-grant-create',
        { referenceId: workerRef, destination: new URL(stub.url).origin },
        operator
      )
    );
    const { referenceId: personRef } = ok(
      await core.call(
        'vault.server-mcp-secret-create',
        { material: `fixture-shared-secret-${randomUUID()}` },
        operator
      )
    );
    const { grantId: personGrantId } = ok(
      await core.call(
        'vault.server-mcp-grant-create',
        {
          referenceId: personRef,
          actionMcpTarget: {
            serverId: mcpId,
            endpoint: stub.url,
            slot: 'token',
          },
        },
        operator
      )
    );
    const { entry: serverEntry, readSet: serverSet } = ok(
      await core.call('administration.server-mcp-read', { mcpId }, operator)
    );
    ok(
      await core.call(
        'administration.server-mcp-update-binding',
        {
          mcpId,
          expectedReadSet: serverSet,
          bindingRevision: serverEntry.bindingRevision,
          allowedTools: ['read_shared', 'write_shared'],
          enabled: true,
          schemaPolicy: 'tracking',
          timeoutMs: 10_000,
          credentialBindings: [
            {
              slot: 'token',
              vaultGrantId: workerGrantId,
              sink: { kind: 'header', name: 'Authorization' },
              presentation: 'bearer',
            },
          ],
          personActions: {
            tools: [
              { name: 'read_shared', effect: 'read', definition: mcpToolDef('read_shared') },
              { name: 'write_shared', effect: 'write', definition: mcpToolDef('write_shared') },
            ],
            credentialBindings: [
              {
                slot: 'token',
                vaultGrantId: personGrantId,
                sink: { kind: 'header', name: 'Authorization' },
                presentation: 'bearer',
              },
            ],
          },
        },
        operator
      )
    );

    const agent = await agentOf(core, team.owner);
    const readPin = (await findAction(agent, team.workspaceId, 'read_shared'))!;
    const writePin = (await findAction(agent, team.workspaceId, 'write_shared'))!;
    expect(readPin).toBeDefined();
    expect(writePin).toBeDefined();
    const initialRead = await agent.read('action.read', {
      workspaceId: team.workspaceId,
      key: readPin.key,
      version: readPin.version,
      bindingRevision: readPin.bindingRevision,
      arguments: { message: 'before-disable' },
    });
    expect(initialRead.refused, initialRead.texts[0]).toBe(false);
    expect(received).toEqual(['before-disable']);

    // 1. Switch the shared Server MCP off in this Workspace: neither listed nor callable (404), zero calls.
    const { readSet: wsSet } = ok(
      await core.call('catalog.read', { workspaceId: team.workspaceId }, operator)
    );
    ok(
      await core.call(
        'catalog.shared-mcp-set-disabled',
        {
          workspaceId: team.workspaceId,
          mcpId,
          disabled: true,
          expectedReadSet: wsSet,
        },
        operator
      )
    );
    expect(await findAction(agent, team.workspaceId, 'read_shared')).toBeUndefined();
    expect(await findAction(agent, team.workspaceId, 'write_shared')).toBeUndefined();
    await expectRefused(
      agent.read('action.describe', {
        workspaceId: team.workspaceId,
        key: readPin.key,
        version: readPin.version,
        bindingRevision: readPin.bindingRevision,
      }),
      'not_found'
    );
    await expectRefused(
      agent.read('action.read', {
        workspaceId: team.workspaceId,
        key: readPin.key,
        version: readPin.version,
        bindingRevision: readPin.bindingRevision,
        arguments: { message: 'disabled-read' },
      }),
      'not_found'
    );
    await expectRefused(
      agent.call('action.call', {
        workspaceId: team.workspaceId,
        key: writePin.key,
        version: writePin.version,
        bindingRevision: writePin.bindingRevision,
        arguments: { message: 'disabled-write' },
        requestId: randomUUID(),
      }),
      'not_found'
    );
    expect(received).toEqual(['before-disable']);
  }, 120_000);

  it('A-POL-102: a literal private MCP address prevents approval without contacting the server', async () => {
    const received: string[] = [];
    const stub = await createMcpHttpStub({
      toolNames: ['write_note'],
      onCall: (message) => received.push(message),
    });
    const core = await startCore({
      dataRoot: await copyRoot(team.dataRoot),
      mode: 'server',
      env: localMcp().env,
    });
    const operator = await openOperator(core, team.administrator);
    await setupWorkspaceMcpServer(core, operator, {
      mcpId: 'notes',
      endpoint: stub.url,
      allowedTools: ['write_note'],
      personTools: [{ name: 'write_note', effect: 'write' }],
    });
    const { workspaceId, member } = team;
    const agent = await agentOf(core, member);
    const pin = (await findAction(agent, workspaceId, 'write_note'))!;
    const requestId = randomUUID();
    const asked = await expectRefused(
      agent.call(
        'action.call',
        {
          workspaceId,
          key: pin.key,
          version: pin.version,
          bindingRevision: pin.bindingRevision,
          arguments: { message: 'private-address' },
          requestId,
        },
        requestId
      ),
      'approval_required'
    );
    const { details } = asked.answer as {
      details: { approvalRequestId: string; threadId: string; turnId: string };
    };
    const contacts = stub.observedHeaders.length;
    const refused = await core.call(
      'approval.respond',
      { workspaceId, ...details, decision: 'granted' },
      member.session
    );
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('approval_preview_unavailable');
    expect(stub.observedHeaders).toHaveLength(contacts);
    expect(received).toEqual([]);
    const dashboard = ok(
      await core.call(
        'thread.dashboard',
        { workspaceId, threadId: details.threadId },
        member.session
      )
    );
    expect(dashboard.pendingRequests).toContainEqual(
      expect.objectContaining({ requestId: details.approvalRequestId })
    );
  }, 120_000);

  async function openPersonSession(
    stub: Awaited<ReturnType<typeof createMcpHttpStub>>,
    received: string[]
  ) {
    const local = localMcp(stub);
    const dataRoot = await copyRoot(team.dataRoot);
    const core = await startCore({ dataRoot, mode: 'server', env: local.env });
    const operator = await openOperator(core, team.administrator);
    const server = await setupWorkspaceMcpServer(core, operator, {
      mcpId: 'notes',
      endpoint: local.endpoint(stub),
      allowedTools: ['read_note', 'write_note'],
      personTools: [
        { name: 'read_note', effect: 'read' },
        { name: 'write_note', effect: 'write' },
      ],
    });
    const memberAgent = await agentOf(core, team.member);
    const readSummary = await findAction(memberAgent, team.workspaceId, 'read_note');
    const writeSummary = await findAction(memberAgent, team.workspaceId, 'write_note');
    expect(readSummary).toBeDefined();
    expect(writeSummary).toBeDefined();
    const readInput = {
      workspaceId: team.workspaceId,
      key: readSummary!.key,
      version: readSummary!.version,
      bindingRevision: readSummary!.bindingRevision,
    };
    const before = await memberAgent.read('action.read', {
      ...readInput,
      arguments: { message: 'before' },
    });
    expect(before.refused, before.texts[0]).toBe(false);
    expect(received).toEqual(['before']);
    const uses = ok(
      await core.call(
        'vault.use-list',
        { workspaceId: team.workspaceId },
        team.administrator.session
      )
    ).vaultUseRecords as Array<{
      grantId: string | null;
      capabilityCallId: string | null;
      materialVersion: number | null;
      useId: string;
      deliveredAt?: string | null;
      outcome: string;
    }>;
    const delivered = uses.find(
      (record) =>
        record.grantId === server.personGrantId &&
        record.outcome === 'succeeded' &&
        record.deliveredAt != null &&
        record.capabilityCallId != null
    );
    expect(delivered).toBeDefined();
    const endSession = () =>
      invalidateSession(dataRoot, {
        owner: { ownerScope: 'workspace', workspaceId: team.workspaceId },
        referenceId: server.personReferenceId,
        materialVersion: delivered!.materialVersion!,
        grantId: server.personGrantId,
        capabilityCallId: delivered!.capabilityCallId!,
        useId: delivered!.useId,
      });

    return {
      core,
      dataRoot,
      env: local.env,
      memberAgent,
      server,
      readInput,
      writeSummary: writeSummary!,
      endSession,
    };
  }

  // A-PRT-73, A-VLT-12. The ordinary grant and MCP binding survive a full rotation.
  it('requires fresh person consent when only the selected material version changes', async () => {
    const { workspaceId, member, administrator } = team;
    const received: string[] = [];
    const stub = await createMcpHttpStub({
      toolNames: ['read_note', 'write_note'],
      onCall: (message) => received.push(message),
    });
    try {
      const { core, memberAgent, server, writeSummary } = await openPersonSession(stub, received);
      const requestId = randomUUID();
      const input: Issue = {
        workspaceId,
        key: writeSummary.key,
        version: writeSummary.version,
        bindingRevision: writeSummary.bindingRevision,
        arguments: { message: 'write' },
        requestId,
      };
      const send = () => memberAgent.call('action.call', input, requestId);
      const asked = await expectRefused(send(), 'approval_required');
      const { details } = asked.answer as {
        details: { approvalRequestId: string; threadId: string; turnId: string };
      };
      ok(
        await core.call(
          'vault.secret-rotate',
          {
            workspaceId,
            referenceId: server.personReferenceId,
            material: randomUUID(),
          },
          administrator.session
        )
      );
      const contacts = stub.observedHeaders.length;
      ok(
        await core.call(
          'approval.respond',
          { workspaceId, ...details, decision: 'granted' },
          member.session
        )
      );
      await expect
        .poll(async () => (await send()).answer.code, { timeout: 15_000 })
        .toBe('action_not_run');
      expect(stub.observedHeaders).toHaveLength(contacts);
      expect(received).toEqual(['before']);

      const fresh = randomUUID();
      await approveAndWait(core, memberAgent, member, { ...input, requestId: fresh }, fresh);
      expect(received).toEqual(['before', 'write']);
    } finally {
      await stub.close();
    }
  });

  it('shows an authorized login lapse on description, hides it from an outsider, and refuses the later call without approval', async () => {
    const received: string[] = [];
    const stub = await createMcpHttpStub({
      toolNames: ['read_note', 'write_note'],
      onCall: (message) => received.push(message),
    });
    try {
      const {
        core: initial,
        dataRoot,
        env,
        server,
        readInput,
        writeSummary,
        endSession,
      } = await openPersonSession(stub, received);
      await initial.stop();
      expect(await endSession()).toBe('ended');
      await shutdownCoreStorageClient(dataRoot);
      const core = await startCore({ dataRoot, mode: 'server', env });
      const liveMember = await agentOf(core, team.member);
      const described = await liveMember.read('action.describe', {
        workspaceId: team.workspaceId,
        key: writeSummary!.key,
        version: writeSummary!.version,
        bindingRevision: writeSummary!.bindingRevision,
      });
      expect(described.refused, described.texts[0]).toBe(false);
      expect(described.answer).toMatchObject({
        loginRequired: { renewer: null },
        requiresApproval: true,
      });
      const outsiderAgent = await agentOf(core, team.outsider, { scope: 'user' });
      const hidden = await outsiderAgent.read('action.describe', {
        workspaceId: team.workspaceId,
        key: writeSummary!.key,
        version: writeSummary!.version,
        bindingRevision: writeSummary!.bindingRevision,
      });
      expect(hidden.refused).toBe(true);
      expect(JSON.stringify(hidden.answer)).not.toContain('loginRequired');
      const after = await liveMember.read('action.read', {
        ...readInput,
        arguments: { message: 'after' },
      });
      expect(after.refused).toBe(true);
      expect(JSON.stringify(after.answer)).toContain('login-required');
      expect(received).toEqual(['before']);
      ok(
        await core.call(
          'vault.secret-revoke',
          { workspaceId: team.workspaceId, referenceId: server.personReferenceId },
          team.administrator.session
        )
      );
      const withdrawn = await liveMember.read('action.describe', {
        workspaceId: team.workspaceId,
        key: writeSummary!.key,
        version: writeSummary!.version,
        bindingRevision: writeSummary!.bindingRevision,
      });
      expect(withdrawn.refused).toBe(true);
      expect(JSON.stringify(withdrawn.answer)).not.toContain('loginRequired');
    } finally {
      await stub.close();
    }
  });

  it('keeps a completed write receipt and withholds the result when login ends during delivery', async () => {
    const { workspaceId, member } = team;
    const received: string[] = [];
    const release = Promise.withResolvers<void>();
    const stub = await createMcpHttpStub({
      toolNames: ['read_note', 'write_note'],
      onCall: (message) => received.push(message),
      delayedResult: release.promise,
    });
    try {
      const { core, dataRoot, memberAgent, writeSummary, endSession } = await openPersonSession(
        stub,
        received
      );
      const requestId = randomUUID();
      const input: Issue = {
        workspaceId,
        key: writeSummary.key,
        version: writeSummary.version,
        bindingRevision: writeSummary.bindingRevision,
        arguments: { message: 'delayed' },
        requestId,
      };
      const send = () => memberAgent.call('action.call', input, requestId);
      const asked = await expectRefused(send(), 'approval_required');
      const { details } = asked.answer as {
        details: { approvalRequestId: string; threadId: string; turnId: string };
      };
      const decision = core.call(
        'approval.respond',
        { workspaceId, ...details, decision: 'granted' },
        member.session
      );
      try {
        await expect.poll(() => received.includes('delayed'), { timeout: 10_000 }).toBe(true);
        expect(await endSession()).toBe('ended');
      } finally {
        release.resolve();
        ok(await decision);
      }
      const refused = await expectRefused(send(), 'outcome_unknown');
      expect(refused.answer).toMatchObject({
        details: { status: 'login-required', outcome: 'unknown', renewer: null },
      });
      expect(JSON.stringify(refused.answer).includes('delayed')).toBe(false);
      expect(received).toEqual(['before', 'delayed']);
      await core.stop();
      try {
        const gate = await getGate(
          dataRoot,
          await workspaceTarget(dataRoot, workspaceId, { access: 'read' }),
          details.approvalRequestId,
          {
            actorId: member.userId,
            actorAuthority: {
              isDeploymentAdministrator: false,
              policyPermits: true,
              policyVersionId: 'current',
            },
          }
        );
        expect(gate).toMatchObject({ claim: 'finished', disposition: 'approved-executed' });
        const receipt = await findActionReceiptOffMain(
          { scope: 'workspace', dataRoot, workspaceId },
          requestId
        );
        expect(receipt).toMatchObject({
          status: 'succeeded',
          receipt: { result: { content: [{ type: 'text', text: 'delayed' }] } },
        });
      } finally {
        await shutdownCoreStorageClient(dataRoot);
      }
    } finally {
      release.resolve();
      await stub.close();
    }
  }, 120_000);

  it('distinguishes upstream MCP 429 rate limits from 503 failures on public action.read and separates pre-contact action_not_run from post-contact recovery_required on action.call writes', async () => {
    const fault = { method: '', status: 200 };
    const stub = await createMcpHttpStub({
      toolNames: ['read_note', 'write_note'],
      httpFailure: fault,
    });
    const local = localMcp(stub);
    const core = await startCore({
      dataRoot: await copyRoot(team.dataRoot),
      mode: 'server',
      env: local.env,
    });
    try {
      const operator = await openOperator(core, team.administrator);
      await setupWorkspaceMcpServer(core, operator, {
        mcpId: 'rate-limit-notes',
        endpoint: local.endpoint(stub),
        allowedTools: ['read_note', 'write_note'],
        personTools: [
          { name: 'read_note', effect: 'read', description: 'Read one note.' },
          { name: 'write_note', effect: 'write', description: 'Write one note.' },
        ],
      });
      const agent = await agentOf(core, team.member, { scope: 'workspace', forMcpClient: true });
      const readSummary = await findAction(agent, team.workspaceId, 'read_note');
      const writeSummary = await findAction(agent, team.workspaceId, 'write_note');
      expect(readSummary).toBeDefined();
      expect(writeSummary).toBeDefined();

      const readInput = {
        workspaceId: team.workspaceId,
        key: readSummary!.key,
        version: readSummary!.version,
        bindingRevision: readSummary!.bindingRevision,
        arguments: { message: 'probe' },
      };

      // 1. action.read with upstream tools/call 429 -> HTTP 429, mcp-rate-limited.
      fault.method = 'tools/call';
      fault.status = 429;
      const read429 = await core.call('action.read', readInput, team.member.session);
      expect(read429.status).toBe(429);
      expect(read429.body).toMatchObject({
        code: 'mcp-rate-limited',
        message: 'MCP server rate-limited the request. Wait before retrying.',
      });

      // 2. action.read with upstream tools/call 503 -> HTTP 503, mcp-call-failed.
      fault.status = 503;
      const read503 = await core.call('action.read', readInput, team.member.session);
      expect(read503.status).toBe(503);
      expect(read503.body).toMatchObject({
        code: 'mcp-call-failed',
      });

      // 3. action.call (approved write) with post-contact tools/call 429 -> replay returns
      //    409 recovery_required (A-PRT-106), one POST tools/call observed, durable status=unknown
      //    with errorCode=mcp-rate-limited, never suggests retrying.
      fault.method = '';
      fault.status = 200;
      const writeReq = randomUUID();
      const writeInput: Issue = {
        workspaceId: team.workspaceId,
        key: writeSummary!.key,
        version: writeSummary!.version,
        bindingRevision: writeSummary!.bindingRevision,
        arguments: { message: 'post-contact-write-429' },
        requestId: writeReq,
      };
      const asked = await expectRefused(
        agent.call('action.call', writeInput, writeReq),
        'approval_required'
      );
      const { details } = asked.answer as {
        details: { approvalRequestId: string; threadId: string; turnId: string };
      };
      const callsBefore = stub.observed.filter((entry) =>
        entry.endsWith('|POST|tools/call')
      ).length;
      fault.method = 'tools/call';
      fault.status = 429;
      ok(
        await core.call(
          'approval.respond',
          { workspaceId: team.workspaceId, ...details, decision: 'granted' },
          team.member.session
        )
      );
      await expect
        .poll(async () => (await agent.call('action.call', writeInput, writeReq)).answer.code, {
          timeout: 15_000,
        })
        .toBe('recovery_required');
      const finalReply = await agent.call('action.call', writeInput, writeReq);
      expect(finalReply.refused).toBe(true);
      expect(finalReply.answer.code).toBe('recovery_required');
      expect(JSON.stringify(finalReply.answer)).not.toMatch(/wait before retrying|try again/i);
      expect(stub.observed.filter((entry) => entry.endsWith('|POST|tools/call')).length).toBe(
        callsBefore + 1
      );
      const outcome = await readWriteOutcome(core, team.administrator.session, writeReq);
      expect(outcome.call.status).toBe('unknown');
      expect(outcome.call.errorCode).toBe('mcp-rate-limited');

      // 4. action.call (approved write) on cold connection where initialize returns 429 ->
      //    replay returns 409 action_not_run with reason=mcp-rate-limited (NOT recovery_required),
      //    zero new POST tools/call requests, and zero write receipt created.
      const writeInitReq = randomUUID();
      const writeInitInput: Issue = {
        workspaceId: team.workspaceId,
        key: writeSummary!.key,
        version: writeSummary!.version,
        bindingRevision: writeSummary!.bindingRevision,
        arguments: { message: 'pre-contact-init-429' },
        requestId: writeInitReq,
      };
      const askedInit = await expectRefused(
        agent.call('action.call', writeInitInput, writeInitReq),
        'approval_required'
      );
      const { details: initDetails } = askedInit.answer as {
        details: { approvalRequestId: string; threadId: string; turnId: string };
      };
      const callsBeforeInit = stub.observed.filter((entry) =>
        entry.endsWith('|POST|tools/call')
      ).length;
      fault.method = 'initialize';
      fault.status = 429;
      ok(
        await core.call(
          'approval.respond',
          { workspaceId: team.workspaceId, ...initDetails, decision: 'granted' },
          team.member.session
        )
      );
      await expect
        .poll(
          async () => (await agent.call('action.call', writeInitInput, writeInitReq)).answer.code,
          { timeout: 15_000 }
        )
        .toBe('action_not_run');
      const initReply = await agent.call('action.call', writeInitInput, writeInitReq);
      expect(initReply.refused).toBe(true);
      expect(initReply.answer).toMatchObject({
        code: 'action_not_run',
        details: { reason: 'mcp-rate-limited' },
      });
      expect(stub.observed.filter((entry) => entry.endsWith('|POST|tools/call')).length).toBe(
        callsBeforeInit
      );
      const initUsage = ok(
        await core.call('usage.read', { workspaceId: team.workspaceId }, team.administrator.session)
      );
      expect(
        (initUsage.capabilityCalls as CapabilityCall[]).filter(
          (call) => call.requestId === writeInitReq
        )
      ).toHaveLength(0);
    } finally {
      await stub.close();
    }
  }, 120_000);
});
