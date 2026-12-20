import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evaluateAccess, type PolicyState } from '@openkit/policy-kernel';
import { allocateEntityId, type PolicyDocumentV1, PolicyDocumentV1Schema } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { listWorkspaceAuditEvents } from '../audit-events.js';
import { createAdministrationConfiguration } from '../config/administration-configuration.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { RuntimeConfigFileService } from '../config/runtime-config-files.js';
import { quickChatWorkspaceIdForUser } from '../lib/store.js';
import type { GatewayDecisionResult } from '../llm/gateway-decision.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { openCoreDb, openWorkspaceDb } from '../storage/db.js';
import { applyMigrations, applyScopedMigrations } from '../storage/migrate.js';
import { createDemoStore } from '../test-support/demo-store.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { withHumanMcpApproval } from '../test-support/mcp-tool-policy.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { readAdmittedPolicyDocument } from './admitted-document.js';
import { preparePolicyConfiguration } from './configuration.js';
import { PolicyInterception } from './interception.js';
import {
  listExportableWorkspacePermissionDecisions,
  policyStatementUsedByDecision,
  readPolicyStatementUseCount,
} from './permission-decisions.js';
import {
  type PolicyProposal,
  preparePolicyDocument,
  selectHumanToolConditions,
} from './statements.js';

const userId = 'usr_00000000-0000-7000-8000-000000000001';
const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
const human = { kind: 'human' as const, id: userId };
const participantVersion = `sha256:${'1'.repeat(64)}`;
const now = '2026-10-19T07:31:00.000Z';
const agentId = 'policy-reviewer';
const supervisorId = 'policy-supervisor';
const otherHumanId = 'usr_00000000-0000-7000-8000-000000000002';
const scope = {
  subjects: [human],
  actions: ['tool.use'],
  resources: [{ kind: 'mcp-tool' as const, workspaceId, serverId: 'issues', toolName: 'read' }],
};
const proposal: PolicyProposal = {
  operation: 'mcp.call-tool',
  workspaceId,
  capabilityCallId: 'cap_00000000-0000-7000-8000-000000000001',
  resource: {
    kind: 'mcp-tool' as const,
    workspaceId: workspaceId,
    serverId: 'issues',
    toolName: 'read',
  },
  inputReferences: {
    argumentsDigest: policyDigest({ issue: 1 }),
    catalogRevision: 'catalog-fixture',
    packageSnapshotId: 'package-fixture',
    schemaDigest: null,
  },
  inputAttributes: {},
  subject: {
    principal: human,
    onBehalfOf: null,
    actor: { kind: 'agent', id: 'worker', responsibleUserId: userId },
    process: {
      workspaceId,
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      turnId: 'tu_00000000-0000-7000-8000-000000000001',
    },
    credentialKind: 'worker-package',
    responsibleHumanId: userId,
  },
};

/** Current human-authored I16 binding, used before the agent declaration is admitted. */
function deterministicBinding() {
  return {
    id: 'review-issues',
    kind: 'binding' as const,
    author: human,
    authority: { kind: 'human' as const, userId },
    authoredAt: now,
    state: 'active' as const,
    scope,
    lifetime: {
      anchor: {
        owner: { kind: 'workspace' as const, workspaceId },
        kind: 'workspace',
        id: workspaceId,
      },
    },
    operation: 'mcp.call-tool',
    stage: 'decide' as const,
    mode: 'gate' as const,
    participant: { kind: 'deterministic' as const, id: 'test-review', version: participantVersion },
    inputDisclosure: scope,
    order: 0,
    timeoutMs: 100,
    failure: 'escalate-to-human' as const,
    circuit: { failures: 1, recoveryAfterMs: 60_000 },
  };
}

/** One declaration retains creation identity and a single current responsibility edge. */
function agentDeclaration(id: string, responsibility = human, responsibleHumanId = userId) {
  const { participant: _participant, ...common } = deterministicBinding();
  return {
    id: `principal:${id}`,
    kind: 'agent-principal',
    author: common.author,
    authority: common.authority,
    authoredAt: common.authoredAt,
    state: 'active',
    scope: { ...scope, subjects: [{ kind: 'agent', id }] },
    lifetime: common.lifetime,
    agentId: id,
    creator: human,
    responsibleHumanId,
    responsibility,
  };
}

/** Real schema/admission is the producer of the document consumed by interception. */
function agentDocument(responsibleHumanId = userId, participantId = agentId) {
  const root = { kind: 'human' as const, id: responsibleHumanId };
  const supervisor = agentDeclaration(supervisorId, root, responsibleHumanId);
  const declaration = {
    ...agentDeclaration(participantId, root, responsibleHumanId),
    responsibility: { kind: 'agent', id: supervisorId },
  };
  const raw = {
    schemaVersion: 1,
    statements: [
      supervisor,
      declaration,
      {
        ...deterministicBinding(),
        ...(participantId === 'security-review'
          ? { lifetime: { anchor: { owner: { kind: 'server' }, kind: 'server', id: 'server' } } }
          : {}),
        participant: { kind: 'agent', id: participantId, version: policyDigest(declaration) },
      },
    ],
  };
  expect(
    PolicyDocumentV1Schema.safeParse(raw).success,
    'The native document schema must admit the agent declaration and participant.'
  ).toBe(true);
  return preparePolicyDocument({
    current: { schemaVersion: 1, statements: [] },
    proposed: PolicyDocumentV1Schema.parse(raw),
    userId,
    now,
  }).document;
}

/** The actual admitted binding supplies transport identity and its exact revision. */
function admittedBinding(document: PolicyDocumentV1) {
  const binding = document.statements.find((statement) => statement.kind === 'binding');
  if (!binding) throw new Error('Expected admitted binding.');
  return binding;
}

/** Agent assessments are transient; durable evidence holds only their digest. */
function assessment(decision: 'allow' | 'deny' | 'escalate') {
  return {
    decision,
    risk: 'The request reads one issue.',
    authorizationAssessment: 'The current agent grant covers this exact read.',
    rationale: `Return ${decision} for this bounded fixture.`,
  };
}

/** The real synchronous Kernel supplies the final permission result. */
function kernel(allow = true) {
  const state: PolicyState = {
    elements: [
      { id: 'u', kind: 'user' },
      { id: 'ua', kind: 'userAttribute' },
      { id: 'o', kind: 'object' },
      { id: 'oa', kind: 'objectAttribute' },
      { id: 'pc', kind: 'policyClass' },
    ],
    assignments: [
      { child: 'u', parent: 'ua' },
      { child: 'ua', parent: 'pc' },
      { child: 'o', parent: 'oa' },
      { child: 'oa', parent: 'pc' },
    ],
    operations: [{ id: 'tool.use', accessRights: ['tool-use'] }],
    associations: allow
      ? [{ id: 'grant', userAttribute: 'ua', targetAttribute: 'oa', accessRights: ['tool-use'] }]
      : [],
  };
  return evaluateAccess(state, { user: 'u', operation: 'tool.use', target: 'o' });
}

const cleanup: (() => void)[] = [];
afterEach(async () => {
  await shutdownControlStoreWorkerClient();
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const close of cleanup.splice(0)) close();
});

/** Composes native admission, interception and the real decision/Audit storage owners. */
function fixture(document: PolicyDocumentV1) {
  const root = mkdtempSync(join(tmpdir(), 'openkit-agent-gate-'));
  const workspaceDb = openWorkspaceDb(root, workspaceId);
  cleanup.push(() => {
    workspaceDb.sqlite.close();
    rmSync(root, { recursive: true, force: true });
  });
  applyScopedMigrations(workspaceDb);
  return {
    workspaceDb,
    document,
    proposal,
    resourceSummary: { serverId: 'issues', toolName: 'read' },
    contextSummary: {
      packageSnapshotId: proposal.inputReferences.packageSnapshotId,
      catalogRevision: proposal.inputReferences.catalogRevision,
    },
    authorizationRevision: policyDigest({ member: userId }),
    authorCurrent: () => true,
    anchorCurrent: () => true,
    participantAuthorized: () => true,
    stillCurrent: () => true,
    finalKernel: () => kernel(),
  };
}

/** Real human candidate, confirmation, CAS, reload and private Artifact owners. */
async function configurationFixture() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-agent-activation-'));
  const coreDb = openCoreDb(dataRoot);
  applyMigrations(coreDb);
  ensureLocalUser(coreDb);
  const store = await createDemoStore({ dataRoot });
  recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId: userId });
  const workspaceDb = openWorkspaceDb(dataRoot, workspaceId);
  cleanup.push(() => {
    workspaceDb.sqlite.close();
    coreDb.sqlite.close();
    rmSync(dataRoot, { recursive: true, force: true });
  });
  const actor = { kind: 'local' as const, userId };
  const personalWorkspaceId = quickChatWorkspaceIdForUser(userId);
  const thread = await store.createThread(
    personalWorkspaceId,
    'Review agent Policy',
    allocateEntityId('th'),
    'administration',
    { visibility: 'private', privateOwnerUserId: userId }
  );
  const turn = await store.createTurn(
    personalWorkspaceId,
    thread.id,
    'Review this agent gate.',
    { kind: 'user', id: userId },
    null
  );
  mkdirSync(join(dataRoot, 'config'), { recursive: true });
  const serverPath = join(dataRoot, 'config/server.jsonc');
  writeFileSync(serverPath, JSON.stringify({ schemaVersion: 1 }));
  const manager = createRuntimeConfigManager({ dataRoot });
  const files = new RuntimeConfigFileService({
    dataRoot,
    userId,
    workspaceIds: [workspaceId, personalWorkspaceId],
    runtimeConfigManager: manager,
    readRuntimeConfigStatus: () => manager.status(),
  });
  const options = {
    actor,
    coreDb,
    store,
    files,
    runtimeConfig: () => manager.current(),
    reload: async () => await manager.reload({ mode: 'safe', dryRun: false }),
    repositoryWorkspaceDb: () => workspaceDb,
    inflightCommands: new WeakMap(),
  };
  const service = createAdministrationConfiguration(options);
  const request = (document: PolicyDocumentV1) => ({
    targetFamily: 'policy' as const,
    targetId: 'server' as const,
    expectedRevision: files.readFile('server.jsonc').file.revision!,
    changes: { proposed: document, rationale: 'Explicit human review of this exact agent gate.' },
  });
  const propose = (document: PolicyDocumentV1) =>
    service.propose(request(document), {
      threadId: thread.id,
      turnId: turn.id,
      requestId: randomUUID(),
    });
  return { ...options, service, manager, workspaceDb, serverPath, request, propose };
}

/** Projection-only requester effect: no route evaluation or native usage receipt is fabricated. */
function reviewResult(metric: GatewayDecisionResult['metric']): GatewayDecisionResult {
  return {
    decision: 'allow',
    reasonCode: 'no_objection',
    metric,
    usageRecordIds: [],
    capabilityCallId: allocateEntityId('cap'),
    route: {
      logicalModelId: 'outside-requester-projection',
      routeId: 'projection-only',
      mode: metric.kind === 'bridge_confidence' ? 'bridged' : 'native',
    },
  };
}

describe('P3 Security Review result through the public interception boundary', () => {
  it('uses inclusive native allow probability, never native confidence, for restrict-only projection', async () => {
    for (const [allowProbability, confidence, gateResult, finalResult] of [
      [0.9, 0.01, 'not_applicable', 'allow'],
      [0.899, 0.99, 'require_escalation', 'require_escalation'],
    ] as const) {
      const input = fixture(agentDocument(userId, 'security-review'));
      const binding = admittedBinding(input.document);
      const invoke = vi.fn(async () =>
        reviewResult({ kind: 'native_probability', allowProbability, confidence })
      );
      const result = await new PolicyInterception(undefined, {
        id: 'security-review',
        version: binding.participant.version,
        invoke,
      }).decide(input);
      expect(invoke).toHaveBeenCalledOnce();
      expect(result.result).toBe(finalResult);
      const rows = listExportableWorkspacePermissionDecisions(input.workspaceDb, workspaceId);
      expect(rows.find((row) => row.mediation?.role === 'gate')?.result).toBe(gateResult);
      expect(
        rows.find((row) => row.decisionId === result.decisionId)?.mediation?.kernel?.effect
      ).toBe('allow');
    }
  });

  it('uses the separate inclusive bridge confidence threshold without contributing allow', async () => {
    for (const [confidence, expected] of [
      [0.9, 'not_applicable'],
      [0.899, 'require_escalation'],
    ] as const) {
      const input = fixture(agentDocument(userId, 'security-review'));
      const binding = admittedBinding(input.document);
      const result = await new PolicyInterception(undefined, {
        id: 'security-review',
        version: binding.participant.version,
        invoke: async () => reviewResult({ kind: 'bridge_confidence', confidence }),
      }).decide(input);
      const rows = listExportableWorkspacePermissionDecisions(input.workspaceDb, workspaceId);
      expect(rows.find((row) => row.mediation?.role === 'gate')?.result).toBe(expected);
      expect(result.result).toBe(expected === 'not_applicable' ? 'allow' : expected);
    }
  });

  it('keeps actual Kernel denial and human-only approval stronger than an E9 no-objection', async () => {
    for (const humanRequired of [true, false]) {
      const input = fixture(agentDocument(userId, 'security-review'));
      const binding = admittedBinding(input.document);
      const document = humanRequired ? withHumanMcpApproval(input) : input.document;
      const permissions = selectHumanToolConditions({
        document,
        proposal: { ...proposal, serverId: 'issues', toolName: 'read' },
        authorCurrent: input.authorCurrent,
      });
      const finalKernel = vi.fn(() => kernel(humanRequired));
      const result = await new PolicyInterception(undefined, {
        id: 'security-review',
        version: binding.participant.version,
        invoke: async () =>
          reviewResult({
            kind: 'native_probability',
            allowProbability: 0.95,
            confidence: 0.95,
          }),
      }).decide({ ...input, document, permissions, finalKernel });
      expect(finalKernel).toHaveBeenCalledOnce();
      expect(result.result).toBe(humanRequired ? 'require_approval' : 'deny');
      const rows = listExportableWorkspacePermissionDecisions(input.workspaceDb, workspaceId);
      expect(rows.find((row) => row.mediation?.role === 'gate')?.result).toBe('not_applicable');
    }
  });

  it('does not accept the ordinary legacy freeform allow as a Security Review result', async () => {
    const input = fixture(agentDocument(userId, 'security-review'));
    const binding = admittedBinding(input.document);
    const invoke = vi.fn(async () => assessment('allow'));
    const result = await new PolicyInterception(undefined, {
      id: 'security-review',
      version: binding.participant.version,
      invoke,
    }).decide(input);
    expect(invoke).toHaveBeenCalledOnce();
    expect(result.result).toBe('require_escalation');
    const rows = listExportableWorkspacePermissionDecisions(input.workspaceDb, workspaceId);
    expect(rows.find((row) => row.mediation?.role === 'gate')?.result).toBe('require_escalation');
  });
});

describe('agent gate at native I16', () => {
  it('ends an exhausted agent gate on later calls while checking the final-use attempt before release', async () => {
    const input = fixture(agentDocument(otherHumanId));
    const binding = admittedBinding(input.document);
    binding.lifetime.uses = 1;
    const reference = { id: binding.id, digest: policyDigest(binding) };
    let humanCurrent = true;
    const invoke = vi.fn(async () => assessment('allow'));
    const finalKernel = vi.fn(() => kernel());
    const pipeline = new PolicyInterception(undefined, {
      id: agentId,
      version: binding.participant.version,
      invoke,
    });
    const evaluation = {
      ...input,
      authorCurrent: (id: string) => id !== otherHumanId || humanCurrent,
      finalKernel,
    };
    const first = await pipeline.decide(evaluation);
    expect(first.result).toBe('allow');
    expect(readPolicyStatementUseCount(input.workspaceDb, reference)).toBe(1);
    expect(policyStatementUsedByDecision(input.workspaceDb, reference, first)).toBe(true);
    expect((await pipeline.decide(evaluation)).result).toBe('allow');
    humanCurrent = false;
    expect.soft((await pipeline.decide(evaluation)).result).toBe('allow');
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(finalKernel).toHaveBeenCalledTimes(3);
    expect(readPolicyStatementUseCount(input.workspaceDb, reference)).toBe(1);

    const lastUse = fixture(agentDocument(otherHumanId));
    const lastBinding = admittedBinding(lastUse.document);
    lastBinding.lifetime.uses = 1;
    let lastHumanCurrent = true;
    const lastKernel = vi.fn(() => kernel());
    const lastInvoke = vi.fn(async () => {
      lastHumanCurrent = false;
      return assessment('allow');
    });
    const last = await new PolicyInterception(undefined, {
      id: agentId,
      version: lastBinding.participant.version,
      invoke: lastInvoke,
    }).decide({
      ...lastUse,
      authorCurrent: (id) => id !== otherHumanId || lastHumanCurrent,
      finalKernel: lastKernel,
    });
    expect(last.result).toBe('error');
    expect(lastInvoke).toHaveBeenCalledTimes(1);
    expect(lastKernel).toHaveBeenCalledTimes(1);
    expect(
      readPolicyStatementUseCount(lastUse.workspaceDb, {
        id: lastBinding.id,
        digest: policyDigest(lastBinding),
      })
    ).toBe(0);
  });

  it('refuses direct active configuration preparation without prior exact completed shadow evidence', async () => {
    const f = await configurationFixture();
    const original = readFileSync(f.serverPath, 'utf8');
    expect(() =>
      preparePolicyConfiguration({
        ...f,
        request: f.request(agentDocument()),
        loadedPolicy: undefined,
      })
    ).toThrow(/shadow/i);
    expect(readFileSync(f.serverPath, 'utf8')).toBe(original);
  });

  it('activates only the exact completed shadow gate through a separate human-confirmed candidate', async () => {
    const f = await configurationFixture();
    const shadow = agentDocument();
    admittedBinding(shadow).state = 'shadow';
    const original = readFileSync(f.serverPath, 'utf8');
    const proposedShadow = await f.propose(shadow);
    expect(readFileSync(f.serverPath, 'utf8')).toBe(original);
    await expect(
      f.service.apply({
        requestId: randomUUID(),
        candidate: proposedShadow.candidate,
        confirmation: { ...proposedShadow.confirmation, contentDigest: `sha256:${'0'.repeat(64)}` },
      })
    ).rejects.toThrow();
    expect(readFileSync(f.serverPath, 'utf8')).toBe(original);
    expect(
      await f.service.apply({
        requestId: randomUUID(),
        candidate: proposedShadow.candidate,
        confirmation: proposedShadow.confirmation,
      })
    ).toMatchObject({ persisted: true, reload: 'applied' });
    const loadedShadow = readAdmittedPolicyDocument(
      f.coreDb,
      f.manager.current().openKitConfig.policy?.mediation
    );
    const active = structuredClone(loadedShadow);
    admittedBinding(active).state = 'active';
    await expect(f.propose(active)).rejects.toThrow(/shadow/i);
    const binding = admittedBinding(loadedShadow);
    const evaluated = await new PolicyInterception(undefined, {
      id: agentId,
      version: binding.participant.version,
      invoke: async () => assessment('deny'),
    }).decide({
      workspaceDb: f.workspaceDb,
      document: loadedShadow,
      proposal,
      authorizationRevision: policyDigest({ member: userId }),
      authorCurrent: () => true,
      anchorCurrent: () => true,
      participantAuthorized: () => true,
      stillCurrent: () => true,
      finalKernel: () => kernel(),
    });
    expect(evaluated.result).toBe('allow');
    const different = structuredClone(active);
    admittedBinding(different).timeoutMs += 1;
    await expect(f.propose(different)).rejects.toThrow(/shadow/i);
    const beforeActivation = readFileSync(f.serverPath, 'utf8');
    const activation = await f.propose(active);
    expect(readFileSync(f.serverPath, 'utf8')).toBe(beforeActivation);
    expect(activation.preview.policyProposal).toMatchObject({
      proposer: human,
      validation: 'valid',
    });
    expect(
      await f.service.apply({
        requestId: randomUUID(),
        candidate: activation.candidate,
        confirmation: activation.confirmation,
      })
    ).toMatchObject({ persisted: true, reload: 'applied' });
    const loadedActive = readAdmittedPolicyDocument(
      f.coreDb,
      f.manager.current().openKitConfig.policy?.mediation
    );
    expect(admittedBinding(loadedActive).state).toBe('active');
    expect(admittedBinding(loadedActive).participant.version).toBe(binding.participant.version);
  });

  it('admits the human-authored declaration and preserves its creator when the author changes', () => {
    const proposed = {
      ...agentDeclaration(agentId),
      creator: { kind: 'agent', id: 'untrusted-creator' },
    };
    expect(
      PolicyDocumentV1Schema.safeParse({ schemaVersion: 1, statements: [proposed] }).success
    ).toBe(true);
    const created = preparePolicyDocument({
      current: { schemaVersion: 1, statements: [] },
      proposed: { schemaVersion: 1, statements: [proposed] },
      userId,
      now,
    }).document;
    expect(created.statements[0]).toMatchObject({ author: human, creator: human });
    const changed = preparePolicyDocument({
      current: created,
      proposed: {
        ...created,
        statements: [
          {
            ...created.statements[0],
            lifetime: { ...proposed.lifetime, notAfter: '2026-10-20T00:00:00Z' },
          },
        ],
      },
      userId: otherHumanId,
      now,
    }).document;
    expect(changed.statements[0]).toMatchObject({
      author: { kind: 'human', id: otherHumanId },
      creator: human,
    });
    expect(agentDocument().statements).toHaveLength(3);
  });

  it.each([
    ['allow', 'allow'],
    ['deny', 'deny'],
    ['escalate', 'require_escalation'],
  ] as const)(
    'maps the agent %s result and retains actual native evidence',
    async (decision, expected) => {
      const input = fixture(agentDocument());
      const calls: string[] = [];
      const invoke = vi.fn(async () => {
        calls.push('agent');
        return assessment(decision);
      });
      const deterministic = vi.fn(async () => ({ decision: 'deny' }));
      const binding = admittedBinding(input.document);
      const pipeline = new PolicyInterception(
        { id: agentId, version: binding.participant.version, invoke: deterministic },
        { id: agentId, version: binding.participant.version, invoke }
      );
      const result = await pipeline.decide({
        ...input,
        finalKernel: () => {
          calls.push('kernel');
          return kernel();
        },
      });
      expect(result.result).toBe(expected);
      expect(calls).toEqual(['agent', 'kernel']);
      expect(deterministic).not.toHaveBeenCalled();
      const rows = listExportableWorkspacePermissionDecisions(input.workspaceDb, workspaceId);
      expect(rows).toHaveLength(2);
      const gate = rows.find((row) => row.mediation?.role === 'gate')!;
      const final = rows.find((row) => row.decisionId === result.decisionId)!;
      expect(gate.result).toBe(expected);
      expect(gate.mediation?.subject).toEqual({
        principal: { kind: 'agent', id: agentId },
        actor: { kind: 'agent', id: agentId, responsibleUserId: userId },
        responsibleHumanId: userId,
        process: proposal.subject.process,
        onBehalfOf: human.id,
        credentialKind: 'worker-package',
      });
      expect(final.mediation?.subject).toEqual(proposal.subject);
      expect(final.mediation?.kernel?.effect).toBe('allow');
      expect(final.mediation?.invocations).toEqual([{ kind: 'decision', id: gate.decisionId }]);
      const events = input.workspaceDb.sqlite
        .prepare('SELECT policy_invocation_json FROM audit_events WHERE permission_decision_id = ?')
        .all(gate.decisionId) as { policy_invocation_json: string }[];
      expect(events).toHaveLength(1);
      expect(JSON.parse(events[0]!.policy_invocation_json)).toMatchObject({
        participant: { id: agentId },
        outcome: 'completed',
        outputDigest: policyDigest(assessment(decision)),
        subject: gate.mediation?.subject,
      });
      expect(events[0]!.policy_invocation_json).not.toContain(assessment(decision).rationale);
    }
  );

  it('escalates failed, invalid and unavailable agent execution without inventing a substantive result', async () => {
    for (const failure of ['throw', 'invalid', 'unavailable'] as const) {
      const input = fixture(agentDocument());
      const binding = admittedBinding(input.document);
      const invoke = vi.fn(async () => {
        if (failure === 'throw') throw new Error('Transport unavailable.');
        return { decision: 'allow' };
      });
      const participant =
        failure === 'unavailable'
          ? undefined
          : { id: agentId, version: binding.participant.version, invoke };
      const result = await new PolicyInterception(undefined, participant).decide(input);
      expect(result.result).toBe('require_escalation');
      const rows = listExportableWorkspacePermissionDecisions(input.workspaceDb, workspaceId);
      expect(rows.find((row) => row.mediation?.role === 'gate')?.result).toBe('require_escalation');
      expect(
        rows.find((row) => row.decisionId === result.decisionId)?.mediation?.kernel?.effect
      ).toBe('allow');
      const audit = input.workspaceDb.sqlite
        .prepare(
          'SELECT policy_invocation_json FROM audit_events WHERE policy_invocation_json IS NOT NULL'
        )
        .get() as { policy_invocation_json: string };
      expect(JSON.parse(audit.policy_invocation_json)).toMatchObject({
        outcome:
          failure === 'throw' ? 'error' : failure === 'invalid' ? 'malformed' : 'unavailable',
        outputDigest: null,
      });
    }
  });

  it('keeps a human-only requirement and the final Kernel denial stronger than agent allow', async () => {
    for (const humanRequired of [true, false]) {
      const input = fixture(agentDocument());
      const binding = admittedBinding(input.document);
      const calls: string[] = [];
      const document = humanRequired ? withHumanMcpApproval(input) : input.document;
      const permissions = selectHumanToolConditions({
        document,
        proposal: { ...proposal, serverId: 'issues', toolName: 'read' },
        authorCurrent: input.authorCurrent,
      });
      const result = await new PolicyInterception(undefined, {
        id: agentId,
        version: binding.participant.version,
        invoke: async () => {
          calls.push('agent');
          return assessment('allow');
        },
      }).decide({
        ...input,
        document,
        permissions,
        finalKernel: () => {
          calls.push('kernel');
          return kernel(humanRequired);
        },
      });
      expect(result.result).toBe(humanRequired ? 'require_approval' : 'deny');
      expect(calls).toEqual(['agent', 'kernel']);
    }
  });

  it.each(['missing', 'cyclic', 'lost-human', 'lost-author', 'shadow-lost-authority'] as const)(
    'suspends a %s responsibility chain before disclosure',
    async (fault) => {
      const input = fixture(agentDocument(fault === 'lost-author' ? userId : otherHumanId));
      if (fault === 'missing') input.document.statements.splice(0, 1);
      if (fault === 'cyclic')
        Object.assign(input.document.statements[0]!, {
          responsibility: { kind: 'agent', id: agentId },
        });
      const binding = admittedBinding(input.document);
      if (fault === 'shadow-lost-authority') binding.state = 'shadow';
      const invoke = vi.fn(async () => assessment('allow'));
      const finalKernel = vi.fn(() => kernel());
      const result = await new PolicyInterception(undefined, {
        id: agentId,
        version: binding.participant.version,
        invoke,
      }).decide({
        ...input,
        authorCurrent: (id) =>
          ((fault !== 'lost-human' && fault !== 'shadow-lost-authority') || id !== otherHumanId) &&
          (fault !== 'lost-author' || id !== userId),
        finalKernel,
      });
      expect(result.result).toBe(fault === 'shadow-lost-authority' ? 'allow' : 'error');
      expect(invoke).not.toHaveBeenCalled();
      expect(finalKernel).toHaveBeenCalledTimes(1);
      if (fault === 'shadow-lost-authority')
        expect(
          listExportableWorkspacePermissionDecisions(input.workspaceDb, workspaceId).find(
            (row) => row.mediation?.role === 'gate'
          )?.result
        ).toBe('error');
    }
  );

  it('rechecks the current terminal human after an agent result and before release', async () => {
    const input = fixture(agentDocument(otherHumanId));
    const binding = admittedBinding(input.document);
    let humanCurrent = true;
    const calls: string[] = [];
    const result = await new PolicyInterception(undefined, {
      id: agentId,
      version: binding.participant.version,
      invoke: async () => {
        calls.push('agent');
        humanCurrent = false;
        return assessment('allow');
      },
    }).decide({
      ...input,
      authorCurrent: (id) => id !== otherHumanId || humanCurrent,
      finalKernel: () => {
        calls.push('kernel');
        return kernel();
      },
    });
    expect(result.result).toBe('error');
    expect(calls).toEqual(['agent', 'kernel']);
  });

  it('does not inherit human rights when the declared agent domain excludes the Tool', async () => {
    const input = fixture(agentDocument());
    const declaration = input.document.statements.find(
      (statement) => statement.id === `principal:${agentId}`
    )!;
    declaration.scope.resources = [{ ...scope.resources[0]!, toolName: 'unrelated' }];
    const binding = admittedBinding(input.document);
    binding.participant.version = policyDigest(declaration);
    const invoke = vi.fn(async () => assessment('allow'));
    const result = await new PolicyInterception(undefined, {
      id: agentId,
      version: binding.participant.version,
      invoke,
    }).decide(input);
    expect(result.result).toBe('error');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('retains final decisions and linked Audit for empty and deterministic no-agent paths', async () => {
    for (const hasDeterministicGate of [false, true]) {
      const document = PolicyDocumentV1Schema.parse({
        schemaVersion: 1,
        statements: hasDeterministicGate ? [deterministicBinding()] : [],
      });
      const input = fixture(document);
      const invoke = vi.fn(async () => ({ decision: 'allow' }));
      const pipeline = new PolicyInterception({
        id: 'test-review',
        version: participantVersion,
        invoke,
      });
      const result = await pipeline.decide(input);
      const decisions = listExportableWorkspacePermissionDecisions(input.workspaceDb, workspaceId);
      const audit = listWorkspaceAuditEvents(input.workspaceDb, workspaceId);
      expect(result.result).toBe('allow');
      expect(invoke).toHaveBeenCalledTimes(hasDeterministicGate ? 1 : 0);
      expect(decisions).toHaveLength(hasDeterministicGate ? 2 : 1);
      expect(audit).toHaveLength(decisions.length);
      const final = decisions.find((row) => row.decisionId === result.decisionId);
      expect(final).toMatchObject({
        result: 'allow',
        mediation: {
          role: 'final',
          subject: proposal.subject,
          kernel: { effect: 'allow' },
        },
      });
      const gate = decisions.find((row) => row.mediation?.role === 'gate');
      if (hasDeterministicGate) {
        expect(gate).toMatchObject({ result: 'allow' });
        expect(final?.mediation?.invocations).toEqual([{ kind: 'decision', id: gate?.decisionId }]);
      } else {
        expect(gate).toBeUndefined();
        expect(final?.mediation?.invocations).toEqual([]);
      }
      // Each accepted decision retains its own Audit, independent of the writer connection.
      for (const decision of decisions) {
        expect(audit.find((event) => event.id === decision.auditEventId)).toMatchObject({
          action: 'permission.decision',
          permissionDecisionId: decision.decisionId,
          capabilityCallId: proposal.capabilityCallId,
          outcome: 'succeeded',
        });
      }
    }
  });
});
