// openkit-test-platform: posix

import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseWorkspacePolicyDocument } from '@openkit/config-schema';
import {
  allocateEntityId,
  POLICY_EVALUATED_RULES_MAX_ENTRIES,
  type PolicyDocumentV1,
  RequestIdSchema,
} from '@openkit/protocol';
import { effectivePolicyStatementDigest, policyDigest } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { loadBootPolicyKernel } from '../bootstrap/policy.js';
import { readCapabilityAdmissionProofInTx } from '../capability/gateway-storage.js';
import { readAdmittedPolicyDocumentOffMain } from '../policy/admitted-document.js';
import { comparePermissionDecisionRules } from '../policy/decision-rules.js';
import { PolicyInterception } from '../policy/interception.js';
import {
  listServerPermissionDecisionsOffMain,
  listWorkspacePermissionDecisionsOffMain,
  recordBootPolicySelfCheckDecisions,
  recordGatewayPolicyDecision,
  recordProductPermissionDecision,
} from '../policy/permission-decisions.js';
import { readWorkspacePolicyHeadForResourceRequest } from '../policy/resource-policy-requests.js';
import { evaluatePolicyKernel } from '../policy/workspace-access.js';
import { shutdownAllCoreStorageClients } from '../storage/core-write-entry.js';
import { workspaceDbPath } from '../storage/db.js';
import { withReadOnlyTxInWorker } from '../storage/migrate.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { reviewedRestore } from '../test-support/confirmed-workspace-restore.js';
import {
  type Core,
  disposeCores,
  joinWorkspace,
  ok,
  type Person,
  startCore,
  stopCores,
} from '../test-support/core-process.js';
import { createMcpHttpStub, type McpHttpStub } from '../test-support/mcp-http-stub.js';
import {
  type ModelProvider,
  proposePolicy,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import { issueToken } from '../test-support/outside-agent.js';
import {
  accepted,
  endOfTask,
  openWorkers,
  seedWorkers,
  startTask,
  type WorkerSeed,
  type WorkerTurn,
  workerTurn,
} from '../test-support/outside-host.js';
import { openOperator, registerTool } from '../test-support/stored-credentials.js';

/*
 * Contract for sprint-access section 4.1 (A decision names its rules):
 * - Every new PermissionDecision records bounded evaluated_rules_json (document, statementId,
 *   digest, role) in the same transaction as the row, with no statement text.
 * - Equal statement IDs in Server Policy and Workspace Policy are recorded and compared
 *   independently; stored records never change (A-POL-21, A-POL-22).
 * - More than 64 contributing rules truncate deterministically to 64 with truncated: true,
 *   keeping deciding rules first.
 * - Public list endpoints never expose evaluatedRules.
 * - SQL CHECK rejects non-object JSON in core, workspace, and user DBs; NULL legacy rows remain
 *   readable with rulesTruncated omitted; damaged JSON fails closed on read and backup copy.
 */

const SERVER = 'team-tool';
let upstream: McpHttpStub;
let provider: ModelProvider;
let seed: WorkerSeed;

function workspaceContainer(workspaceId: string) {
  return {
    kind: 'container' as const,
    container: {
      owner: { kind: 'workspace' as const, workspaceId },
      kind: 'workspace' as const,
      id: workspaceId,
    },
  };
}

function makeProhibitionStatement(input: {
  id: string;
  authorId: string;
  subjectUserId: string;
  workspaceId: string;
  action: string;
  owner: 'server' | 'workspace';
}): PolicyDocumentV1['statements'][number] {
  return {
    id: input.id,
    kind: 'permission',
    state: 'active',
    effect: 'prohibit',
    author: { kind: 'human', id: input.authorId },
    authority: { kind: 'human', userId: input.authorId },
    authoredAt: '2026-12-26T00:00:00.000Z',
    grant: { kind: 'ordinary' },
    lifetime: {
      anchor:
        input.owner === 'server'
          ? { owner: { kind: 'server' }, kind: 'server', id: 'server' }
          : {
              owner: { kind: 'workspace', workspaceId: input.workspaceId },
              kind: 'workspace',
              id: input.workspaceId,
            },
    },
    scope: {
      subjects: [{ kind: 'human', id: input.subjectUserId }],
      actions: [input.action],
      resources: [workspaceContainer(input.workspaceId)],
    },
  };
}

async function applyServerPolicy(
  core: Core,
  administrator: Person,
  mutate: (document: { schemaVersion: 1; statements: Record<string, unknown>[] }) => {
    schemaVersion: 1;
    statements: Record<string, unknown>[];
  }
) {
  const candidate = await proposePolicy(core, provider, administrator, mutate);
  ok(await core.call('administration.configuration-apply', candidate, administrator.session));
}

beforeAll(async () => {
  upstream = await createMcpHttpStub({ toolNames: ['echo'] });
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
  const { dataRoot, administrator } = seed.team;
  const agentPath = join(dataRoot, 'config', 'agents', 'codex.agent.jsonc');
  const agentText = await readFile(agentPath, 'utf8');
  await writeFile(agentPath, agentText.replace(/"mcp":\s*\[\]/, `"mcp": [{ "id": "${SERVER}" }]`));
  const core = await startCore({ dataRoot, mode: 'server', identified: true });
  const operator = await openOperator(core, administrator);
  await registerTool(core, operator, { kind: 'server' }, upstream.url);
  const { entry, revision, credentialBindings } = ok(
    await core.call('administration.server-mcp-read', { mcpId: SERVER }, operator)
  );
  ok(
    await core.call(
      'administration.server-mcp-update-binding',
      {
        mcpId: SERVER,
        expectedRevision: revision,
        bindingRevision: entry.bindingRevision,
        allowedTools: ['echo'],
        enabled: true,
        schemaPolicy: 'tracking',
        timeoutMs: 10_000,
        credentialBindings,
      },
      operator
    )
  );
  await core.stop();
}, 300_000);

afterEach(async () => {
  await stopCores();
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
  await upstream?.close();
});

describe('PermissionDecision evaluated rules contract (sprint-access 4.1)', () => {
  it('keeps baseline Team Tool proof and evaluated rules on denials, policy writes, boot self-checks and gateway decisions while stripping public lists', async () => {
    const { workspaceId, owner, administrator } = seed.team;
    const { core, host } = await openWorkers(seed);

    let release = () => {};
    const done = new Promise<void>((resolve) => {
      release = resolve;
    });
    host.worker = async (turn) => {
      await turn.start();
      await done;
      accepted(await turn.finish());
    };

    const task = await startTask(core, workspaceId, owner);
    const turn: WorkerTurn = await workerTurn(host, task);

    // 1. The routine Team Tool allow is proved by the call and its admission Audit (A-EVD-3, A-EVD-8).
    const allowedReply = await turn.tool(SERVER, 'echo', { message: 'first' }, randomUUID());
    expect(allowedReply.status).toBe(200);
    expect(JSON.parse(allowedReply.text).result.isError).not.toBe(true);

    // 2. Apply Server Policy prohibiting this Team Tool -> policy.write@decide + tool denial both record rules.
    await applyServerPolicy(core, administrator, () => ({
      schemaVersion: 1,
      statements: [
        {
          id: 'server-block-team-echo',
          kind: 'permission',
          state: 'active',
          effect: 'prohibit',
          author: { kind: 'human', id: administrator.userId },
          authority: { kind: 'human', userId: administrator.userId },
          authoredAt: '2026-12-26T00:00:00.000Z',
          grant: { kind: 'ordinary' },
          lifetime: {
            anchor: {
              owner: { kind: 'workspace', workspaceId },
              kind: 'workspace',
              id: workspaceId,
            },
          },
          scope: {
            subjects: [{ kind: 'human', id: owner.userId }],
            actions: ['tool.use'],
            resources: [{ kind: 'mcp-tool', workspaceId, serverId: SERVER, toolName: 'echo' }],
          },
        },
      ],
    }));
    const deniedReply = await turn.tool(SERVER, 'echo', { message: 'blocked' }, randomUUID());
    expect(deniedReply.status).toBe(200);
    expect(JSON.parse(deniedReply.text).result.isError).toBe(true);

    // 2b. Replace with a Server Policy prohibition on `tool.use` -> HTTP boundary refuses 403 before tool dispatch.
    await applyServerPolicy(core, administrator, () => ({
      schemaVersion: 1,
      statements: [
        makeProhibitionStatement({
          id: 'server-block-tool-use',
          authorId: administrator.userId,
          subjectUserId: owner.userId,
          workspaceId,
          action: 'tool.use',
          owner: 'server',
        }) as unknown as Record<string, unknown>,
      ],
    }));
    const serverDeniedReply = await turn.tool(
      SERVER,
      'echo',
      { message: 'blocked-by-server' },
      randomUUID()
    );
    expect(serverDeniedReply.status).toBe(403);

    // Clear the Server Policy prohibition so the Task finish/readback can inspect Workspace records cleanly.
    await applyServerPolicy(core, administrator, () => ({ schemaVersion: 1, statements: [] }));

    release();
    expect(await endOfTask(core, host, task, owner)).toMatchObject({ status: 'completed' });

    // 3. Public list endpoints never expose evaluatedRules (neither to members nor administrators).
    const wsPublic = ok(
      await core.call('permission.workspace-list', { workspaceId }, owner.session)
    );
    const toolDecisions = wsPublic.permissionDecisions.filter(
      (row: { enforcementPoint: string }) => row.enforcementPoint === 'worker.tool-call'
    );
    expect(toolDecisions).toMatchObject([
      { ownerScope: 'workspace', workspaceId, action: 'tool.use', result: 'deny' },
    ]);
    for (const row of wsPublic.permissionDecisions) {
      expect(row).not.toHaveProperty('evaluatedRules');
    }
    const serverPublic = ok(await core.call('permission.server-list', {}, administrator.session));
    expect(serverPublic.permissionDecisions.length).toBeGreaterThanOrEqual(1);
    for (const row of serverPublic.permissionDecisions) {
      expect(row).not.toHaveProperty('evaluatedRules');
    }

    // 4. Backup capture, verify, export, and restore round-trip cleanly while Core owns the dataRoot.
    const backupId = 'wsbak_01a29bf6-0000-7000-8000-000000000401';
    const captured = ok(
      await core.call(
        'workspace.backup-capture',
        { workspaceId, backupId, purpose: 'backup' },
        administrator.session
      )
    );
    expect(captured.disposition).toBe('sealed');
    const verified = ok(
      await core.call('workspace.backup-verify', { workspaceId, backupId }, administrator.session)
    );
    expect(verified.disposition).toBe('verified');
    const exported = ok(
      await core.call('workspace.export', { workspaceId }, administrator.session)
    );
    expect(exported.exportId).toBeTruthy();
    ok(await core.call('workspace.archive', { workspaceId }, owner.session));
    ok(
      await core.call(
        'workspace.backup-restore',
        await reviewedRestore(core, workspaceId, backupId, administrator.session),
        administrator.session
      )
    );

    // Stop the Core child process before opening off-Main storage workers in this test process.
    await core.stop();

    // 5. Inspect retained SQLite records after restore via the off-Main Policy reader.
    const wsStored = await listWorkspacePermissionDecisionsOffMain(
      core.dataRoot,
      workspaceId,
      CORE_CALLER
    );
    expect(
      wsStored.filter(
        (row) => row.enforcementPoint === 'worker.tool-call' && row.result === 'allow'
      )
    ).toEqual([]);
    const deniedDecision = wsStored.find(
      (row) => row.enforcementPoint === 'worker.tool-call' && row.result === 'deny'
    );
    expect(deniedDecision).toMatchObject({
      decisionId: toolDecisions[0].decisionId,
      auditEventId: toolDecisions[0].auditEventId,
    });
    expect(deniedDecision?.evaluatedRules).toEqual({
      schemaVersion: 1,
      entries: [
        expect.objectContaining({
          document: 'server',
          statementId: 'server-block-team-echo',
          role: 'decided',
          digest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
        }),
      ],
      truncated: false,
    });

    withReadOnlyTxInWorker(workspaceDbPath(core.dataRoot, workspaceId), (tx) => {
      const capability = `mcp.${SERVER}.echo`;
      const calls = tx.all<{ call_id: string; request_id: string; started_at: string }>(
        `SELECT call_id, request_id, started_at, agent_id, package_snapshot_id, admission_decision_id
         FROM capability_calls WHERE workspace_id = ? AND thread_id = ? AND turn_id = ? AND launch_id = ?
         AND family = 'mcp' AND operation = 'tools/call' AND capability_id = ? AND service_ref = ?
         AND status = 'succeeded'`,
        workspaceId,
        task.threadId,
        task.turnId,
        turn.lineage.launchId,
        capability,
        SERVER
      );
      expect(calls).toMatchObject([
        {
          agent_id: turn.package.agent.agentId,
          package_snapshot_id: turn.lineage.packageSnapshotId,
          admission_decision_id: null,
        },
      ]);
      const call = calls[0]!;
      const requestId = RequestIdSchema.parse(call.request_id);
      const proof = readCapabilityAdmissionProofInTx(tx, call.call_id);
      expect(proof).toMatchObject({
        kind: 'baseline',
        callId: call.call_id,
        enforcementPoint: 'worker.tool-call',
        policySnapshotId: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
        actor: { kind: 'agent', id: turn.package.agent.agentId, responsibleUserId: owner.userId },
        requestId,
        occurredAt: call.started_at,
      });
      if (proof.kind !== 'baseline') throw new Error('Missing Team Tool admission proof.');
      expect(
        tx.all(
          `SELECT audit_event_id, action, resource, request_id, permission_decision_id
         FROM audit_events WHERE capability_call_id = ? AND action IN ('capability.admit', 'permission.decision')`,
          call.call_id
        )
      ).toEqual([
        {
          audit_event_id: proof.auditEventId,
          action: 'capability.admit',
          resource: `capability:${capability}`,
          request_id: requestId,
          permission_decision_id: null,
        },
      ]);

      // A refusal still names its own deciding rule and Audit after the copy.
      expect(
        tx.all(
          `SELECT audit_event_id, action, resource, outcome FROM audit_events WHERE permission_decision_id = ? AND action = 'permission.decision'`,
          deniedDecision!.decisionId
        )
      ).toEqual([
        {
          audit_event_id: deniedDecision!.auditEventId,
          action: 'permission.decision',
          resource: 'permission:tool.use',
          outcome: 'denied',
        },
      ]);
    });

    // Stored evaluatedRules never contains statement text fields like scope/effect/author or userId.
    const serializedRules = JSON.stringify(deniedDecision!.evaluatedRules);
    expect(serializedRules).not.toContain('scope');
    expect(serializedRules).not.toContain(owner.userId);

    // 6. Server Policy write, boot self-check, and gateway policy all record evaluated_rules_json.
    await recordBootPolicySelfCheckDecisions({
      coreDb: { dataRoot: core.dataRoot },
      bootId: `boot-${randomUUID()}`,
      kernel: loadBootPolicyKernel(),
    });
    await recordGatewayPolicyDecision({
      coreDb: { dataRoot: core.dataRoot },
      action: 'llm.gateway.chat_completions',
      providerId: 'openai',
      result: 'allow',
      reasonCode: 'gateway_allowed',
      route: '/v1/chat/completions',
    });
    const serverStored = await listServerPermissionDecisionsOffMain(core.dataRoot, CORE_CALLER);
    const policyWrite = serverStored.find((row) => row.enforcementPoint === 'policy.write@decide');
    expect(policyWrite?.evaluatedRules).toEqual({
      schemaVersion: 1,
      entries: [],
      truncated: false,
    });
    const bootRow = serverStored.find((row) => row.enforcementPoint === 'boot.policy.self_check');
    expect(bootRow?.evaluatedRules).toEqual({
      schemaVersion: 1,
      entries: [],
      truncated: false,
    });
    const gatewayRow = serverStored.find((row) => row.enforcementPoint === 'llm.gateway.policy');
    expect(gatewayRow?.evaluatedRules).toEqual({
      schemaVersion: 1,
      entries: [],
      truncated: false,
    });
  });

  it('records equal statementIds across Server Policy and Workspace Policy independently and bounds >64 rules', async () => {
    const { workspaceId, owner, administrator } = seed.team;
    const { core } = await openWorkers(seed);
    await core.stop();
    const workspaceDb = { scope: 'workspace' as const, dataRoot: core.dataRoot, workspaceId };

    // 1. Single mediated evaluation seeing equal statementId in BOTH Server Policy and Workspace Policy.
    const sharedServerStmt = makeProhibitionStatement({
      id: 'shared-rule',
      authorId: administrator.userId,
      subjectUserId: owner.userId,
      workspaceId,
      action: 'vault.use',
      owner: 'server',
    });
    const sharedWorkspaceStmt = makeProhibitionStatement({
      id: 'shared-rule',
      authorId: administrator.userId,
      subjectUserId: owner.userId,
      workspaceId,
      action: 'vault.use',
      owner: 'workspace',
    });
    const serverDoc: PolicyDocumentV1 = { schemaVersion: 1, statements: [sharedServerStmt] };
    const workspaceDoc: PolicyDocumentV1 = { schemaVersion: 1, statements: [sharedWorkspaceStmt] };
    const now = Date.now();
    const interception = new PolicyInterception();
    const decision = await interception.decide({
      workspaceDb,
      document: workspaceDoc,
      documentScope: 'workspace',
      proposal: {
        operation: 'vault.binding-deliver',
        workspaceId,
        capabilityCallId: null,
        resource: workspaceContainer(workspaceId),
        subject: {
          principal: { kind: 'human', id: owner.userId },
          onBehalfOf: null,
          actor: { kind: 'user', id: owner.userId },
          process: null,
          credentialKind: 'session',
          responsibleHumanId: owner.userId,
        },
        inputReferences: { workspaceId },
        inputAttributes: { contract: 'policy-operation-reference-input-v1' },
      },
      authorizationRevision: policyDigest({ shared: true }),
      authorCurrent: () => true,
      anchorCurrent: () => true,
      participantAuthorized: () => false,
      stillCurrent: () => true,
      finalKernel: () =>
        evaluatePolicyKernel({
          facts: {
            userId: owner.userId,
            activeUser: true,
            administrator: false,
            credential: {
              kind: 'session',
              current: true,
              workspaceBound: true,
              readOnly: false,
            },
          },
          target: { kind: 'workspace', workspaceId, active: true, membership: 'owner' },
          operation: 'vault.use',
          mutating: true,
          serverPolicy: { document: serverDoc, now },
          policy: {
            document: workspaceDoc,
            documentScope: 'workspace',
            subject: {
              principal: { kind: 'human', id: owner.userId },
              onBehalfOf: null,
              actor: { kind: 'user', id: owner.userId },
              process: null,
              credentialKind: 'session',
              responsibleHumanId: owner.userId,
            },
            now,
            authorCurrent: () => true,
            anchorCurrent: () => true,
          },
        }),
    });
    expect(decision.result).toBe('deny');

    const storedRows = await listWorkspacePermissionDecisionsOffMain(
      core.dataRoot,
      workspaceId,
      CORE_CALLER
    );
    const sharedStored = storedRows.find((row) => row.decisionId === decision.decisionId)!;
    expect(sharedStored.evaluatedRules).toEqual({
      schemaVersion: 1,
      entries: [
        {
          document: 'server',
          statementId: 'shared-rule',
          digest: effectivePolicyStatementDigest(sharedServerStmt, serverDoc),
          role: 'decided',
        },
        {
          document: 'workspace',
          statementId: 'shared-rule',
          digest: effectivePolicyStatementDigest(sharedWorkspaceStmt, workspaceDoc),
          role: 'decided',
        },
      ],
      truncated: false,
    });
    // Edit Workspace Policy, remove Server Policy rule, make Workspace Policy unreadable -> independent states.
    const editedWorkspaceDoc: PolicyDocumentV1 = {
      schemaVersion: 1,
      statements: [
        makeProhibitionStatement({
          id: 'shared-rule',
          authorId: administrator.userId,
          subjectUserId: owner.userId,
          workspaceId,
          action: 'vault.admin',
          owner: 'workspace',
        }),
      ],
    };
    expect(
      comparePermissionDecisionRules(sharedStored, {
        server: { schemaVersion: 1, statements: [] },
        workspace: editedWorkspaceDoc,
      })
    ).toEqual({
      rules: [
        { document: 'server', statementId: 'shared-rule', role: 'decided', state: 'gone' },
        { document: 'workspace', statementId: 'shared-rule', role: 'decided', state: 'changed' },
      ],
      rulesTruncated: false,
    });
    expect(
      comparePermissionDecisionRules(sharedStored, {
        server: serverDoc,
        workspace: null,
      })
    ).toEqual({
      rules: [
        { document: 'server', statementId: 'shared-rule', role: 'decided', state: 'same' },
        { document: 'workspace', statementId: 'shared-rule', role: 'decided', state: 'unknown' },
      ],
      rulesTruncated: false,
    });

    // 1b. Colliding authored ID control (REVIEW Point 2): a Workspace statement whose authored ID
    // equals `server-prohibit:shared-rule` for a DIFFERENT action (`workspace.write`) must NOT be
    // credited as deciding when only Server statement `shared-rule` matched `vault.use`.
    const collidingWorkspaceStmt = makeProhibitionStatement({
      id: 'server-prohibit:shared-rule',
      authorId: administrator.userId,
      subjectUserId: owner.userId,
      workspaceId,
      action: 'workspace.write',
      owner: 'workspace',
    });
    const collidingWorkspaceDoc: PolicyDocumentV1 = {
      schemaVersion: 1,
      statements: [collidingWorkspaceStmt],
    };
    const oneMatchDecision = await interception.decide({
      workspaceDb,
      document: collidingWorkspaceDoc,
      documentScope: 'workspace',
      proposal: {
        operation: 'vault.binding-deliver',
        workspaceId,
        capabilityCallId: null,
        resource: workspaceContainer(workspaceId),
        subject: {
          principal: { kind: 'human', id: owner.userId },
          onBehalfOf: null,
          actor: { kind: 'user', id: owner.userId },
          process: null,
          credentialKind: 'session',
          responsibleHumanId: owner.userId,
        },
        inputReferences: { workspaceId },
        inputAttributes: { contract: 'policy-operation-reference-input-v1' },
      },
      authorizationRevision: policyDigest({ collidingIdOneMatch: true }),
      authorCurrent: () => true,
      anchorCurrent: () => true,
      participantAuthorized: () => false,
      stillCurrent: () => true,
      finalKernel: () =>
        evaluatePolicyKernel({
          facts: {
            userId: owner.userId,
            activeUser: true,
            administrator: false,
            credential: {
              kind: 'session',
              current: true,
              workspaceBound: true,
              readOnly: false,
            },
          },
          target: { kind: 'workspace', workspaceId, active: true, membership: 'owner' },
          operation: 'vault.use',
          mutating: true,
          serverPolicy: { document: serverDoc, now },
          policy: {
            document: collidingWorkspaceDoc,
            documentScope: 'workspace',
            subject: {
              principal: { kind: 'human', id: owner.userId },
              onBehalfOf: null,
              actor: { kind: 'user', id: owner.userId },
              process: null,
              credentialKind: 'session',
              responsibleHumanId: owner.userId,
            },
            now,
            authorCurrent: () => true,
            anchorCurrent: () => true,
          },
        }),
    });
    expect(oneMatchDecision.result).toBe('deny');
    const afterOneMatch = await listWorkspacePermissionDecisionsOffMain(
      core.dataRoot,
      workspaceId,
      CORE_CALLER
    );
    const oneMatchStored = afterOneMatch.find(
      (row) => row.decisionId === oneMatchDecision.decisionId
    )!;
    expect(oneMatchStored.evaluatedRules).toEqual({
      schemaVersion: 1,
      entries: [
        {
          document: 'server',
          statementId: 'shared-rule',
          digest: effectivePolicyStatementDigest(sharedServerStmt, serverDoc),
          role: 'decided',
        },
      ],
      truncated: false,
    });

    // 2. More than 64 deciding rules in one real evaluation -> truncated to 64 with truncated: true.
    const manyStatements = Array.from(
      { length: POLICY_EVALUATED_RULES_MAX_ENTRIES + 4 },
      (_, index) =>
        makeProhibitionStatement({
          id: `bulk-rule-${String(index).padStart(2, '0')}`,
          authorId: administrator.userId,
          subjectUserId: owner.userId,
          workspaceId,
          action: 'vault.use',
          owner: 'server',
        })
    );
    const largeServerDoc: PolicyDocumentV1 = { schemaVersion: 1, statements: manyStatements };
    const largeDecision = await interception.decide({
      workspaceDb,
      document: largeServerDoc,
      documentScope: 'server',
      proposal: {
        operation: 'vault.binding-deliver',
        workspaceId,
        capabilityCallId: null,
        resource: workspaceContainer(workspaceId),
        subject: {
          principal: { kind: 'human', id: owner.userId },
          onBehalfOf: null,
          actor: { kind: 'user', id: owner.userId },
          process: null,
          credentialKind: 'session',
          responsibleHumanId: owner.userId,
        },
        inputReferences: { workspaceId },
        inputAttributes: { contract: 'policy-operation-reference-input-v1' },
      },
      authorizationRevision: policyDigest({ bulk: true }),
      authorCurrent: () => true,
      anchorCurrent: () => true,
      participantAuthorized: () => false,
      stillCurrent: () => true,
      finalKernel: () =>
        evaluatePolicyKernel({
          facts: {
            userId: owner.userId,
            activeUser: true,
            administrator: false,
            credential: {
              kind: 'session',
              current: true,
              workspaceBound: true,
              readOnly: false,
            },
          },
          target: { kind: 'workspace', workspaceId, active: true, membership: 'owner' },
          operation: 'vault.use',
          mutating: true,
          serverPolicy: { document: largeServerDoc, now },
        }),
    });
    const afterLarge = await listWorkspacePermissionDecisionsOffMain(
      core.dataRoot,
      workspaceId,
      CORE_CALLER
    );
    const largeStored = afterLarge.find((row) => row.decisionId === largeDecision.decisionId)!;
    expect(largeStored.evaluatedRules?.truncated).toBe(true);
    expect(largeStored.evaluatedRules?.entries).toHaveLength(POLICY_EVALUATED_RULES_MAX_ENTRIES);
    const comparedLarge = comparePermissionDecisionRules(largeStored, {
      server: largeServerDoc,
      workspace: null,
    });
    expect(comparedLarge.rulesTruncated).toBe(true);
    expect(comparedLarge.rules).toHaveLength(POLICY_EVALUATED_RULES_MAX_ENTRIES);
  });

  it('serves permission.decision-read with document, rulesTruncated, independent Server vs Workspace unknown state, and admin-only visibility on a real Core', async () => {
    const { workspaceId, owner, member, administrator } = seed.team;
    const { core } = await openWorkers(seed);
    const thread = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Policy comparison thread', visibility: 'workspace' },
        owner.session
      )
    );
    const threadContainer = {
      kind: 'container' as const,
      container: {
        owner: { kind: 'workspace' as const, workspaceId },
        kind: 'thread' as const,
        id: thread.id,
      },
    };
    const workspaceAnchor = {
      owner: { kind: 'workspace' as const, workspaceId },
      kind: 'workspace' as const,
      id: workspaceId,
    };

    // 1. Admit a Server Policy statement with id `shared-rule`.
    await applyServerPolicy(core, administrator, () => ({
      schemaVersion: 1,
      statements: [
        makeProhibitionStatement({
          id: 'shared-rule',
          authorId: administrator.userId,
          subjectUserId: owner.userId,
          workspaceId,
          action: 'vault.use',
          owner: 'server',
        }) as unknown as Record<string, unknown>,
      ],
    }));
    const savedServerDoc = await readAdmittedPolicyDocumentOffMain(core.dataRoot);
    const savedServerStmt = savedServerDoc.statements.find((s) => s.id === 'shared-rule')!;

    // 2. Write a valid Workspace Policy document with the SAME statement id `shared-rule`.
    const workspaceBoundary: PolicyDocumentV1['statements'][number] = {
      id: 'managed-thread-boundary',
      kind: 'managed-boundary',
      state: 'active',
      author: { kind: 'human', id: administrator.userId },
      authority: { kind: 'human', userId: administrator.userId },
      authoredAt: '2026-12-26T00:00:00.000Z',
      scope: { subjects: [], actions: [], resources: [threadContainer] },
      lifetime: { anchor: workspaceAnchor },
    };
    const workspaceRule: PolicyDocumentV1['statements'][number] = {
      id: 'shared-rule',
      kind: 'permission',
      state: 'active',
      effect: 'prohibit',
      author: { kind: 'human', id: administrator.userId },
      authority: { kind: 'human', userId: administrator.userId },
      authoredAt: '2026-12-26T00:00:00.000Z',
      grant: { kind: 'ordinary' },
      scope: {
        subjects: [{ kind: 'human', id: owner.userId }],
        actions: ['workspace.write'],
        resources: [threadContainer],
      },
      lifetime: { anchor: workspaceAnchor },
    };
    await joinWorkspace(core, workspaceId, owner, administrator);
    const desk = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Policy review', visibility: 'workspace' },
        administrator.session
      )
    );
    const raised = ok(
      await core.call(
        'workspace.resource-access-request',
        {
          workspaceId,
          threadId: desk.id,
          change: {
            resource: { family: 'thread', id: thread.id },
            replacement: { schemaVersion: 1, statements: [workspaceBoundary, workspaceRule] },
          },
        },
        administrator.session
      )
    );
    ok(
      await core.call(
        'approval.respond',
        {
          workspaceId,
          threadId: desk.id,
          approvalRequestId: raised.id,
          turnId: raised.turnId,
          decision: 'granted',
        },
        administrator.session
      )
    );
    ok(
      await core.call(
        'workspace.resource-access-apply',
        {
          workspaceId,
          threadId: desk.id,
          approvalRequestId: raised.id,
          confirmation: 'APPLY WORKSPACE RESOURCE POLICY',
        },
        administrator.session
      )
    );
    // Publication stamps the author and time. Compare the two actually stored rules.
    const { document: workspaceDoc, headRevisionId } =
      await readWorkspacePolicyHeadForResourceRequest({ dataRoot: core.dataRoot }, workspaceId);
    const savedWorkspaceStmt = workspaceDoc.statements.find((s) => s.id === 'shared-rule')!;
    const ordinaryAdminToken = await issueToken(core, administrator, administrator, {
      scope: 'workspace-readonly',
      workspaceIds: [workspaceId],
    });
    const serverAdminToken = await issueToken(core, administrator, administrator, {
      scope: 'server-admin',
    });
    const ordinaryAdminBearer = { authorization: `Bearer ${ordinaryAdminToken.token}` };
    const serverAdminBearer = { authorization: `Bearer ${serverAdminToken.token}` };

    await core.stop();

    // 3. Record three Workspace decisions: shared-rule (both documents), truncated (64 entries), legacy NULL.
    const workspaceDb = { scope: 'workspace' as const, dataRoot: core.dataRoot, workspaceId };
    const sharedDecisionId = allocateEntityId('pd');
    await recordProductPermissionDecision({
      workspaceDb,
      decisionId: sharedDecisionId,
      ownerScope: 'workspace',
      workspaceId,
      policyEngineVersion: 'nanocore-policy:v1',
      policySnapshotId: policyDigest(savedServerDoc),
      subjectSummary: {
        principal: { kind: 'human', id: owner.userId },
        responsibleHumanId: owner.userId,
      },
      action: 'workspace.write',
      resourceSummary: { workspaceId },
      contextSummary: {},
      result: 'deny',
      reasonCode: 'prohibited',
      enforcementPoint: 'vault.binding-deliver@decide',
      evaluatedRules: {
        schemaVersion: 1,
        entries: [
          {
            document: 'server',
            statementId: 'shared-rule',
            digest: effectivePolicyStatementDigest(savedServerStmt, savedServerDoc),
            role: 'decided',
          },
          {
            document: 'workspace',
            statementId: 'shared-rule',
            digest: effectivePolicyStatementDigest(savedWorkspaceStmt, workspaceDoc),
            role: 'matched',
          },
        ],
        truncated: false,
      },
      auditActor: { kind: 'user', id: owner.userId },
    });

    const truncatedDecisionId = allocateEntityId('pd');
    await recordProductPermissionDecision({
      workspaceDb,
      decisionId: truncatedDecisionId,
      ownerScope: 'workspace',
      workspaceId,
      policyEngineVersion: 'nanocore-policy:v1',
      policySnapshotId: policyDigest(savedServerDoc),
      subjectSummary: {
        principal: { kind: 'human', id: owner.userId },
        responsibleHumanId: owner.userId,
      },
      action: 'vault.use',
      resourceSummary: { workspaceId },
      contextSummary: {},
      result: 'deny',
      reasonCode: 'prohibited',
      enforcementPoint: 'vault.binding-deliver@decide',
      evaluatedRules: {
        schemaVersion: 1,
        entries: Array.from({ length: POLICY_EVALUATED_RULES_MAX_ENTRIES }, (_, index) => ({
          document: 'server' as const,
          statementId: `bulk-${String(index).padStart(2, '0')}`,
          digest: policyDigest(`bulk-${index}`),
          role: 'decided' as const,
        })),
        truncated: true,
      },
      auditActor: { kind: 'user', id: owner.userId },
    });

    const legacyDecisionId = allocateEntityId('pd');
    await recordProductPermissionDecision({
      workspaceDb,
      decisionId: legacyDecisionId,
      ownerScope: 'workspace',
      workspaceId,
      policyEngineVersion: 'nanocore-policy:v1',
      policySnapshotId: policyDigest(savedServerDoc),
      subjectSummary: {
        principal: { kind: 'human', id: owner.userId },
        responsibleHumanId: owner.userId,
      },
      action: 'vault.use',
      resourceSummary: { workspaceId },
      contextSummary: {},
      result: 'allow',
      reasonCode: 'granted',
      enforcementPoint: 'vault.binding-deliver@decide',
      auditActor: { kind: 'user', id: owner.userId },
    });

    // 4. Restart Core with both valid Server Policy and valid Workspace Policy.
    await shutdownAllCoreStorageClients();
    const live = await startCore({ dataRoot: core.dataRoot, mode: 'server' });
    const adminReadShared = ok(
      await live.call(
        'permission.decision-read',
        { workspaceId, decisionId: sharedDecisionId },
        administrator.session
      )
    );
    expect(adminReadShared.rules).toEqual([
      { document: 'server', statementId: 'shared-rule', role: 'decided', state: 'same' },
      { document: 'workspace', statementId: 'shared-rule', role: 'matched', state: 'same' },
    ]);
    expect(adminReadShared.rulesTruncated).toBe(false);
    expect(adminReadShared.permissionDecision).not.toHaveProperty('evaluatedRules');

    // Administrator with active server-admin Token gets rules and rulesTruncated.
    const adminTokenRead = ok(
      await live.call(
        'permission.decision-read',
        { workspaceId, decisionId: sharedDecisionId },
        serverAdminBearer
      )
    );
    expect(adminTokenRead.rules).toEqual(adminReadShared.rules);
    expect(adminTokenRead.rulesTruncated).toBe(false);

    // Truncated decision reports rulesTruncated: true; legacy NULL decision omits rulesTruncated.
    const adminReadTruncated = ok(
      await live.call(
        'permission.decision-read',
        { workspaceId, decisionId: truncatedDecisionId },
        administrator.session
      )
    );
    expect(adminReadTruncated.rulesTruncated).toBe(true);
    expect(adminReadTruncated.rules).toHaveLength(POLICY_EVALUATED_RULES_MAX_ENTRIES);

    const adminReadLegacy = ok(
      await live.call(
        'permission.decision-read',
        { workspaceId, decisionId: legacyDecisionId },
        administrator.session
      )
    );
    expect(adminReadLegacy.rules).toBeNull();
    expect('rulesTruncated' in adminReadLegacy).toBe(false);

    // Non-administrators (member, owner) and an administrator presenting a non-admin Token get neither field.
    for (const caller of [member.session, owner.session, ordinaryAdminBearer] as const) {
      const nonAdminRead = ok(
        await live.call(
          'permission.decision-read',
          { workspaceId, decisionId: sharedDecisionId },
          caller
        )
      );
      expect('rules' in nonAdminRead).toBe(false);
      expect('rulesTruncated' in nonAdminRead).toBe(false);
    }

    // Revoking the server-admin Token immediately refuses access and leaks no rules.
    ok(
      await live.call(
        'credential.revoke',
        { kind: 'access-token', id: serverAdminToken.tokenId },
        administrator.session
      )
    );
    const endedTokenRead = await live.call(
      'permission.decision-read',
      { workspaceId, decisionId: sharedDecisionId },
      serverAdminBearer
    );
    expect([401, 403]).toContain(endedTokenRead.status);
    expect(endedTokenRead.raw).not.toContain('shared-rule');

    // 5. Make only Workspace Policy unreadable (anchored to a different Workspace ID, valid JSON/schema)
    // and restart Core -> Server rule stays 'same', Workspace rule becomes 'unknown' on a real Core.
    await live.stop();
    const otherWorkspaceId = allocateEntityId('ws');
    const otherOwner = { kind: 'workspace', workspaceId: otherWorkspaceId };
    const otherDocument = parseWorkspacePolicyDocument(otherWorkspaceId, {
      ...workspaceDoc,
      statements: workspaceDoc.statements.map((rule) => ({
        ...rule,
        scope: {
          ...rule.scope,
          resources: [
            { kind: 'container', container: { ...threadContainer.container, owner: otherOwner } },
          ],
        },
        lifetime: { anchor: { ...workspaceAnchor, owner: otherOwner, id: otherWorkspaceId } },
      })),
    });
    const db = new Database(workspaceDbPath(core.dataRoot, workspaceId), { fileMustExist: true });
    try {
      // Damage only ownership on the stopped copy. Keep the content digest valid and restore each trigger in the transaction.
      db.transaction(() => {
        const update = (table: string, change: string, count: number, ...values: string[]) => {
          const trigger = `${table}_no_update`;
          const original = db
            .prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name=?")
            .pluck()
            .get(trigger);
          if (typeof original !== 'string') throw new Error('Missing Policy immutability trigger.');
          db.exec(`DROP TRIGGER ${trigger}`);
          const result = db
            .prepare(
              `UPDATE ${table} SET ${change} WHERE scope_kind='workspace' AND scope_id=? AND revision_id=?`
            )
            .run(...values, workspaceId, headRevisionId);
          expect(result.changes).toBe(count);
          db.exec(original);
        };
        update(
          'policy_revision_statements',
          'lifetime_anchor_owner_id=?, lifetime_anchor_id=?',
          2,
          otherWorkspaceId,
          otherWorkspaceId
        );
        update('policy_revision_statement_resources', 'container_owner_id=?', 2, otherWorkspaceId);
        update('policy_revisions', 'content_digest=?', 1, policyDigest(otherDocument));
      })();
      db.pragma('wal_checkpoint(TRUNCATE)');
    } finally {
      db.close();
    }
    const withUnreadableWorkspacePolicy = await startCore({
      dataRoot: core.dataRoot,
      mode: 'server',
    });
    const readWithUnknownWorkspace = ok(
      await withUnreadableWorkspacePolicy.call(
        'permission.decision-read',
        { workspaceId, decisionId: sharedDecisionId },
        administrator.session
      )
    );
    expect(readWithUnknownWorkspace.rules).toEqual([
      { document: 'server', statementId: 'shared-rule', role: 'decided', state: 'same' },
      { document: 'workspace', statementId: 'shared-rule', role: 'matched', state: 'unknown' },
    ]);
    expect(readWithUnknownWorkspace.rulesTruncated).toBe(false);
  });
});
