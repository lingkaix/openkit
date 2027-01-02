// S3 §4.4 & gateway-evidence-1228: actual Policy decision evidence on both public Gateway endpoints
// across Server (Core DB) and Workspace (Workspace DB) owners.
import { randomUUID } from 'node:crypto';
import { createModels, fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai';
import { allocateEntityId, type PolicyDocumentV1 } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Actor } from '../auth/identity.js';
import {
  applyAccessTokenLifecycleOffMain,
  resolveSessionDeploymentAdminTokenIdOffMain,
} from '../auth/identity-storage.js';
import type { AuthVariables } from '../auth/middleware.js';
import {
  listCapabilityCallsOffMain,
  readCapabilityAdmissionProofInTx,
  startCapabilityCallOffMain,
} from '../capability/gateway-storage.js';
import type { RuntimeConfigSnapshot } from '../config/runtime-config.js';
import { registerLlmGatewayRoutes } from '../llm/gateway-routes.js';
import { PiAiGatewayClient } from '../llm/pi-ai-client.js';
import { LLMGatewayProviderDispatcher } from '../llm/provider-dispatcher.js';
import { compileServerPolicy } from '../policy/admitted-document.js';
import { EMPTY_POLICY_DOCUMENT } from '../policy/statements.js';
import { resolveProviderProfileToLLMConfig } from '../providers/llm-config.js';
import { ProviderRegistry } from '../providers/registry.js';
import {
  gateway,
  leaf,
  model,
  publishGatewayPolicy,
} from '../test-support/gateway-routing-fixture.js';
import { createWorkspaceFixture } from '../test-support/workspace-fixture.js';
import { ensurePersonalWorkspace } from '../workspace/workspace-provisioning.js';
import { workspaceDbPath } from './db.js';
import { coreDbPath } from './fs-layout.js';
import { withReadOnlyTxInWorker } from './migrate.js';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function serverProhibitionPolicy(
  adminId: string,
  prohibitedUserId: string,
  id: string
): PolicyDocumentV1 {
  return {
    schemaVersion: 1,
    statements: [
      {
        id,
        kind: 'permission',
        state: 'active',
        effect: 'prohibit',
        grant: { kind: 'ordinary' },
        author: { kind: 'human', id: adminId },
        authority: { kind: 'human', userId: adminId },
        authoredAt: new Date().toISOString(),
        scope: {
          subjects: [{ kind: 'human', id: prohibitedUserId }],
          actions: ['llm.gateway.use'],
          resources: [
            {
              kind: 'container',
              container: { owner: { kind: 'server' }, kind: 'server', id: 'server' },
            },
          ],
        },
        lifetime: { anchor: { owner: { kind: 'server' }, kind: 'server', id: 'server' } },
      },
    ],
  };
}

async function createPublicGatewayHarness() {
  const userA = allocateEntityId('usr');
  const userB = allocateEntityId('usr');
  const adminId = allocateEntityId('usr');
  const admin2Id = allocateEntityId('usr');
  const fixture = await createWorkspaceFixture([userA, userB, adminId, admin2Id]);
  onTestFinished(fixture.close);
  await ensurePersonalWorkspace(fixture.dataRoot, adminId);
  await ensurePersonalWorkspace(fixture.dataRoot, admin2Id);

  const models = createModels();
  const remote = fauxProvider({ provider: 'openai', models: [{ id: 'gpt-5.1' }] });
  remote.setResponses([
    fauxAssistantMessage('ok-1'),
    fauxAssistantMessage('ok-2'),
    fauxAssistantMessage('ok-3'),
    fauxAssistantMessage('ok-4'),
    fauxAssistantMessage('ok-5'),
    fauxAssistantMessage('ok-6'),
    fauxAssistantMessage('ok-7'),
    fauxAssistantMessage('ok-8'),
    fauxAssistantMessage('ok-9'),
    fauxAssistantMessage('ok-10'),
    fauxAssistantMessage('ok-11'),
    fauxAssistantMessage('ok-12'),
  ]);
  models.setProvider(remote.provider);

  const providerRegistry = new ProviderRegistry([
    {
      id: 'local-provider',
      displayName: 'Local Provider',
      kind: 'local',
      vendor: 'openai',
      models: ['gpt-5.1'],
      modelMetadata: {
        'gpt-5.1': {
          limit: { context: 128_000, output: 4096 },
          modalities: { input: ['text'], output: ['text'] },
        },
      },
    },
  ]);
  const gatewayConfig = gateway(model('team-model', [leaf('local-provider', 'local', 'gpt-5.1')]));

  // Deliberately EMPTY runtimeConfig policy.mediation so stored proof MUST come from the real
  // admitted SQLite Policy head, never from runtimeConfig or EMPTY_POLICY_DOCUMENT fallback.
  const runtimeConfig = (): RuntimeConfigSnapshot =>
    ({
      gatewayConfig,
      providerRegistry,
      modelPresets: [],
      openKitConfig: { schemaVersion: 1, policy: {} },
    }) as unknown as RuntimeConfigSnapshot;

  const makeApp = (authActor: Actor) => {
    const app = new Hono<{ Variables: AuthVariables }>();
    app.use('*', async (c, next) => {
      c.set('actor', authActor);
      await next();
    });
    registerLlmGatewayRoutes({
      app,
      coreDb: { dataRoot: fixture.dataRoot },
      serverWork: { dataRoot: fixture.dataRoot },
      isOn: async () => true,
      llmGatewayDispatcher: new LLMGatewayProviderDispatcher({
        piAiClient: new PiAiGatewayClient({ models }),
      }),
      resolveGatewayProvider: (id, nativeModel, _ctx, registry) => {
        const prof = registry.get(id);
        if (!prof) throw new Error(`Missing profile ${id}`);
        return resolveProviderProfileToLLMConfig(prof, () => null, nativeModel);
      },
      providerCredentialConfigured: () => true,
      runtimeConfig,
    });
    return app;
  };

  return { fixture, userA, userB, adminId, admin2Id, makeApp, remote };
}

async function postGateway(
  app: Hono<{ Variables: AuthVariables }>,
  endpoint: 'chat_completions' | 'responses',
  metadata: Record<string, unknown>
) {
  const path = endpoint === 'responses' ? '/v1/responses' : '/v1/chat/completions';
  const body =
    endpoint === 'responses'
      ? { model: 'team-model', input: 'Hello', metadata }
      : {
          model: 'team-model',
          messages: [{ role: 'user', content: 'Hello' }],
          metadata,
        };
  return app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('Public Gateway Policy admission evidence (gateway-evidence-1228, S3 §4.4)', () => {
  it('records the actual nonempty active Server Policy digest as baseline for eligible A across both endpoints and both owners, then denies A with deciding evidence and zero provider contact when switched to A', async () => {
    const { fixture, userA, userB, adminId, makeApp, remote } = await createPublicGatewayHarness();
    const emptyDigest = policyDigest(EMPTY_POLICY_DOCUMENT);

    // 1. Active nonempty Server Policy prohibits B only (A is eligible and unrelated to B).
    const prohibitBDoc = serverProhibitionPolicy(adminId, userB, 'prohibit-b-only');
    const compiledB = compileServerPolicy(prohibitBDoc);
    expect(compiledB.invalidError).toBeUndefined();
    expect(compiledB.revision).not.toBe(emptyDigest);
    await publishGatewayPolicy(fixture.dataRoot, adminId, compiledB.document);

    const appA = makeApp({ kind: 'local', userId: userA });

    for (const endpoint of ['chat_completions', 'responses'] as const) {
      const action = `llm.gateway.${endpoint}`;

      // (a) Server scope (Core DB, no workspaceId metadata)
      const serverReqId = randomUUID();
      const serverRes = await postGateway(appA, endpoint, { openkit: { requestId: serverReqId } });
      expect(serverRes.status).toBe(200);

      const serverCalls = (
        await listCapabilityCallsOffMain(
          { scope: 'core', dataRoot: fixture.dataRoot },
          { family: 'llm' }
        )
      ).filter((c) => c.operation === endpoint && c.requestId === serverReqId);
      expect(serverCalls).toHaveLength(1);
      const serverCall = serverCalls[0]!;
      withReadOnlyTxInWorker(coreDbPath(fixture.dataRoot), (tx) => {
        const proof = readCapabilityAdmissionProofInTx(tx, serverCall.id);
        expect(proof).toMatchObject({
          kind: 'baseline',
          callId: serverCall.id,
          requestId: serverReqId,
          policySnapshotId: compiledB.revision,
          enforcementPoint: action,
          actor: { kind: 'user', id: userA },
        });
        expect(proof.kind === 'baseline' && proof.policySnapshotId).not.toBe(emptyDigest);
        expect(
          tx.all('SELECT decision_id FROM permission_decisions WHERE action = ?', action)
        ).toEqual([]);
      });

      // (b) Workspace scope (Workspace DB, explicit workspaceId metadata)
      const wsReqId = randomUUID();
      const wsRes = await postGateway(appA, endpoint, {
        openkit: { workspaceId: fixture.workspaceId, requestId: wsReqId },
      });
      expect(wsRes.status).toBe(200);

      const wsCalls = (
        await listCapabilityCallsOffMain(
          { scope: 'workspace', dataRoot: fixture.dataRoot, workspaceId: fixture.workspaceId },
          { family: 'llm' }
        )
      ).filter((c) => c.operation === endpoint && c.requestId === wsReqId);
      expect(wsCalls).toHaveLength(1);
      const wsCall = wsCalls[0]!;
      withReadOnlyTxInWorker(workspaceDbPath(fixture.dataRoot, fixture.workspaceId), (tx) => {
        const proof = readCapabilityAdmissionProofInTx(tx, wsCall.id);
        expect(proof).toMatchObject({
          kind: 'baseline',
          callId: wsCall.id,
          requestId: wsReqId,
          policySnapshotId: compiledB.revision,
          enforcementPoint: action,
          actor: { kind: 'user', id: userA },
        });
        expect(proof.kind === 'baseline' && proof.policySnapshotId).not.toBe(emptyDigest);
        expect(
          tx.all('SELECT decision_id FROM permission_decisions WHERE action = ?', action)
        ).toEqual([]);
      });
    }

    const callsBeforeDenial = remote.state.callCount;
    expect(callsBeforeDenial).toBe(4);

    // 2. Switch the Server Policy prohibition to A: both endpoints and both owners MUST deny (403)
    //    with ZERO provider contact and record the applicable deciding PermissionDecision + Audit.
    const prohibitADoc = serverProhibitionPolicy(adminId, userA, 'prohibit-a-now');
    const compiledA = compileServerPolicy(prohibitADoc);
    expect(compiledA.invalidError).toBeUndefined();
    expect(compiledA.revision).not.toBe(compiledB.revision);
    await publishGatewayPolicy(fixture.dataRoot, adminId, compiledA.document);

    for (const endpoint of ['chat_completions', 'responses'] as const) {
      const action = `llm.gateway.${endpoint}`;

      // (a) Server-scope denial recorded in Core DB
      const serverDenyReqId = randomUUID();
      const serverDenyRes = await postGateway(appA, endpoint, {
        openkit: { requestId: serverDenyReqId },
      });
      expect(serverDenyRes.status).toBe(403);

      withReadOnlyTxInWorker(coreDbPath(fixture.dataRoot), (tx) => {
        const decisions = tx.all<{
          readonly decision_id: string;
          readonly result: string;
          readonly reason_code: string;
          readonly policy_snapshot_id: string;
          readonly enforcement_point: string;
          readonly audit_event_id: string | null;
          readonly evaluated_rules_json: string | null;
        }>(
          `SELECT decision_id, result, reason_code, policy_snapshot_id, enforcement_point,
                  audit_event_id, evaluated_rules_json
           FROM permission_decisions
           WHERE action = ? AND result = 'deny'`,
          action
        );
        expect(decisions).toHaveLength(1);
        const dec = decisions[0]!;
        expect(dec).toMatchObject({
          result: 'deny',
          reason_code: 'prohibited',
          policy_snapshot_id: compiledA.revision,
          enforcement_point: action,
        });
        expect(dec.audit_event_id).toBeTruthy();
        expect(JSON.parse(dec.evaluated_rules_json ?? 'null')).toMatchObject({
          entries: [{ document: 'server', statementId: 'prohibit-a-now', role: 'decided' }],
        });
        expect(
          tx.get(
            'SELECT 1 FROM audit_events WHERE audit_event_id = ? AND permission_decision_id = ?',
            dec.audit_event_id,
            dec.decision_id
          )
        ).toBeDefined();
      });

      // (b) Workspace-scope denial recorded in Workspace DB
      const wsDenyReqId = randomUUID();
      const wsDenyRes = await postGateway(appA, endpoint, {
        openkit: { workspaceId: fixture.workspaceId, requestId: wsDenyReqId },
      });
      expect(wsDenyRes.status).toBe(403);

      withReadOnlyTxInWorker(workspaceDbPath(fixture.dataRoot, fixture.workspaceId), (tx) => {
        const decisions = tx.all<{
          readonly decision_id: string;
          readonly result: string;
          readonly reason_code: string;
          readonly policy_snapshot_id: string;
          readonly enforcement_point: string;
          readonly audit_event_id: string | null;
          readonly evaluated_rules_json: string | null;
        }>(
          `SELECT decision_id, result, reason_code, policy_snapshot_id, enforcement_point,
                  audit_event_id, evaluated_rules_json
           FROM permission_decisions
           WHERE action = ? AND result = 'deny'`,
          action
        );
        expect(decisions).toHaveLength(1);
        const dec = decisions[0]!;
        expect(dec).toMatchObject({
          result: 'deny',
          reason_code: 'prohibited',
          policy_snapshot_id: compiledA.revision,
          enforcement_point: action,
        });
        expect(dec.audit_event_id).toBeTruthy();
        expect(JSON.parse(dec.evaluated_rules_json ?? 'null')).toMatchObject({
          entries: [{ document: 'server', statementId: 'prohibit-a-now', role: 'decided' }],
        });
        expect(
          tx.get(
            'SELECT 1 FROM audit_events WHERE audit_event_id = ? AND permission_decision_id = ?',
            dec.audit_event_id,
            dec.decision_id
          )
        ).toBeDefined();
      });
    }

    // ZERO provider contact on any denied call!
    expect(remote.state.callCount).toBe(callsBeforeDenial);
  });

  it('records a linked winning PermissionDecision for a governed allow (delegated Token issuer chain) in both owners, preserves evidence on replay after Policy change, denies when issuer is prohibited, and refuses missing or contradictory admission proof before dispatch', async () => {
    const { fixture, userA, userB, adminId, admin2Id, makeApp, remote } =
      await createPublicGatewayHarness();
    const prohibitBDoc = serverProhibitionPolicy(adminId, userB, 'prohibit-b-governed');
    const compiledB = compileServerPolicy(prohibitBDoc);
    await publishGatewayPolicy(fixture.dataRoot, adminId, compiledB.document);

    // Issue real delegated Tokens for userA using adminId's server-admin Token (issuer-chain
    // delegation -> governed allow in BOTH Workspace and Server scopes).
    const adminTokenId = await resolveSessionDeploymentAdminTokenIdOffMain(
      fixture.dataRoot,
      adminId
    );
    expect(adminTokenId).toBeTruthy();
    const nowIso = new Date().toISOString();
    const expiresIso = new Date(Date.now() + 3_600_000).toISOString();
    const delegatedWsTokenId = allocateEntityId('tok');
    const issuedWs = await applyAccessTokenLifecycleOffMain(fixture.dataRoot, {
      kind: 'issue',
      actor: {
        kind: 'session',
        userId: adminId,
        adminTokenId: adminTokenId!,
      },
      ownerUserId: userA,
      forMcpClient: true,
      scope: 'workspace',
      workspaceIds: [fixture.workspaceId],
      expiresAt: expiresIso,
      token: {
        tokenId: delegatedWsTokenId,
        tokenHash: policyDigest(`delegated-ws-${delegatedWsTokenId}`),
      },
    });
    expect(issuedWs.kind).toBe('issue');
    const delegatedUserTokenId = allocateEntityId('tok');
    const issuedUser = await applyAccessTokenLifecycleOffMain(fixture.dataRoot, {
      kind: 'issue',
      actor: {
        kind: 'session',
        userId: adminId,
        adminTokenId: adminTokenId!,
      },
      ownerUserId: userA,
      scope: 'user',
      workspaceIds: [],
      expiresAt: expiresIso,
      token: {
        tokenId: delegatedUserTokenId,
        tokenHash: policyDigest(`delegated-user-${delegatedUserTokenId}`),
      },
    });
    expect(issuedUser.kind).toBe('issue');

    const appDelegatedWs = makeApp({
      kind: 'token',
      userId: userA,
      tokenId: delegatedWsTokenId,
      tokenScope: 'workspace',
      tokenWorkspaceIds: [fixture.workspaceId],
    });
    const appDelegatedUser = makeApp({
      kind: 'token',
      userId: userA,
      tokenId: delegatedUserTokenId,
      tokenScope: 'user',
    });

    // (a) Workspace-scope governed allow on /v1/responses
    const governedWsReqId = randomUUID();
    const governedWsRes = await postGateway(appDelegatedWs, 'responses', {
      openkit: { workspaceId: fixture.workspaceId, requestId: governedWsReqId },
    });
    expect(governedWsRes.status).toBe(200);

    const governedWsCalls = (
      await listCapabilityCallsOffMain(
        { scope: 'workspace', dataRoot: fixture.dataRoot, workspaceId: fixture.workspaceId },
        { family: 'llm' }
      )
    ).filter((c) => c.operation === 'responses' && c.requestId === governedWsReqId);
    expect(governedWsCalls).toHaveLength(1);
    const governedWsCall = governedWsCalls[0]!;
    let originalWsDecisionId = '';
    withReadOnlyTxInWorker(workspaceDbPath(fixture.dataRoot, fixture.workspaceId), (tx) => {
      const proof = readCapabilityAdmissionProofInTx(tx, governedWsCall.id);
      expect(proof).toMatchObject({
        kind: 'decision',
        callId: governedWsCall.id,
        decisionPresent: true,
        decisionResult: 'allow',
        requestId: governedWsReqId,
        actor: { kind: 'user', id: userA },
      });
      if (proof.kind !== 'decision') throw new Error('Expected linked decision proof.');
      originalWsDecisionId = proof.admissionDecisionId;
      const decRow = tx.get<{
        readonly policy_snapshot_id: string;
        readonly enforcement_point: string;
        readonly result: string;
      }>(
        'SELECT policy_snapshot_id, enforcement_point, result FROM permission_decisions WHERE decision_id = ?',
        proof.admissionDecisionId
      );
      expect(decRow).toEqual({
        policy_snapshot_id: compiledB.revision,
        enforcement_point: 'llm.gateway.responses',
        result: 'allow',
      });
    });

    // (b) Server-scope governed allow on /v1/chat/completions
    const governedServerReqId = randomUUID();
    const governedServerRes = await postGateway(appDelegatedUser, 'chat_completions', {
      openkit: { requestId: governedServerReqId },
    });
    expect(governedServerRes.status).toBe(200);

    const governedServerCalls = (
      await listCapabilityCallsOffMain(
        { scope: 'core', dataRoot: fixture.dataRoot },
        { family: 'llm' }
      )
    ).filter((c) => c.operation === 'chat_completions' && c.requestId === governedServerReqId);
    expect(governedServerCalls).toHaveLength(1);
    const governedServerCall = governedServerCalls[0]!;
    let originalServerDecisionId = '';
    withReadOnlyTxInWorker(coreDbPath(fixture.dataRoot), (tx) => {
      const proof = readCapabilityAdmissionProofInTx(tx, governedServerCall.id);
      expect(proof).toMatchObject({
        kind: 'decision',
        callId: governedServerCall.id,
        decisionPresent: true,
        decisionResult: 'allow',
        requestId: governedServerReqId,
        actor: { kind: 'user', id: userA },
      });
      if (proof.kind !== 'decision') throw new Error('Expected linked server decision proof.');
      originalServerDecisionId = proof.admissionDecisionId;
      const decRow = tx.get<{
        readonly policy_snapshot_id: string;
        readonly enforcement_point: string;
        readonly result: string;
      }>(
        'SELECT policy_snapshot_id, enforcement_point, result FROM permission_decisions WHERE decision_id = ?',
        proof.admissionDecisionId
      );
      expect(decRow).toEqual({
        policy_snapshot_id: compiledB.revision,
        enforcement_point: 'llm.gateway.chat_completions',
        result: 'allow',
      });
    });

    // (c) Publish a new Policy revision (v2 still prohibits B only):
    //     1) Replaying an active start on the same requestId in BOTH owners preserves the original
    //        call's proof and writes ZERO duplicate PermissionDecision rows.
    //     2) Re-submitting an already-completed HTTP requestId does NOT overwrite or duplicate the
    //        original stored proof or PermissionDecision rows.
    const coreOwner = { scope: 'core' as const, dataRoot: fixture.dataRoot };
    const wsOwner = {
      scope: 'workspace' as const,
      dataRoot: fixture.dataRoot,
      workspaceId: fixture.workspaceId,
    };
    const activeReplayReqWs = randomUUID();
    const firstWsStart = await startCapabilityCallOffMain(wsOwner, {
      requireAdmissionProof: true,
      admissionProof: {
        kind: 'baseline',
        policySnapshotId: compiledB.revision,
        enforcementPoint: 'llm.gateway.responses',
      },
      context: {
        workspaceId: fixture.workspaceId,
        authorityActor: { kind: 'user', id: userA },
        capabilityId: 'llm.responses',
        family: 'llm',
        operation: 'responses',
        providerRef: null,
        redactionClass: 'metadata-only',
        requestId: activeReplayReqWs,
        serviceRef: 'llm-gateway',
        summary: 'Replay test baseline ws call',
      },
    });
    const activeReplayReqServer = randomUUID();
    const firstServerStart = await startCapabilityCallOffMain(coreOwner, {
      requireAdmissionProof: true,
      admissionProof: {
        kind: 'baseline',
        policySnapshotId: compiledB.revision,
        enforcementPoint: 'llm.gateway.chat_completions',
      },
      context: {
        owner: { kind: 'server' },
        authorityActor: { kind: 'user', id: userA },
        capabilityId: 'llm.chat_completions',
        family: 'llm',
        operation: 'chat_completions',
        providerRef: null,
        redactionClass: 'metadata-only',
        requestId: activeReplayReqServer,
        serviceRef: 'llm-gateway',
        summary: 'Replay test baseline server call',
      },
    });

    const prohibitBV2Doc = serverProhibitionPolicy(adminId, userB, 'prohibit-b-governed-v2');
    const compiledBV2 = compileServerPolicy(prohibitBV2Doc);
    expect(compiledBV2.revision).not.toBe(compiledB.revision);
    await publishGatewayPolicy(fixture.dataRoot, adminId, compiledBV2.document);

    const replayedWsStart = await startCapabilityCallOffMain(wsOwner, {
      requireAdmissionProof: true,
      admissionProof: {
        kind: 'baseline',
        policySnapshotId: compiledBV2.revision,
        enforcementPoint: 'llm.gateway.responses',
      },
      context: {
        workspaceId: fixture.workspaceId,
        authorityActor: { kind: 'user', id: userA },
        capabilityId: 'llm.responses',
        family: 'llm',
        operation: 'responses',
        providerRef: null,
        redactionClass: 'metadata-only',
        requestId: activeReplayReqWs,
        serviceRef: 'llm-gateway',
        summary: 'Replay test baseline ws call',
      },
    });
    expect(replayedWsStart.inserted).toBe(false);
    expect(replayedWsStart.id).toBe(firstWsStart.id);

    const replayedServerStart = await startCapabilityCallOffMain(coreOwner, {
      requireAdmissionProof: true,
      admissionProof: {
        kind: 'baseline',
        policySnapshotId: compiledBV2.revision,
        enforcementPoint: 'llm.gateway.chat_completions',
      },
      context: {
        owner: { kind: 'server' },
        authorityActor: { kind: 'user', id: userA },
        capabilityId: 'llm.chat_completions',
        family: 'llm',
        operation: 'chat_completions',
        providerRef: null,
        redactionClass: 'metadata-only',
        requestId: activeReplayReqServer,
        serviceRef: 'llm-gateway',
        summary: 'Replay test baseline server call',
      },
    });
    expect(replayedServerStart.inserted).toBe(false);
    expect(replayedServerStart.id).toBe(firstServerStart.id);

    await postGateway(appDelegatedWs, 'responses', {
      openkit: { workspaceId: fixture.workspaceId, requestId: governedWsReqId },
    });
    withReadOnlyTxInWorker(workspaceDbPath(fixture.dataRoot, fixture.workspaceId), (tx) => {
      expect(readCapabilityAdmissionProofInTx(tx, firstWsStart.id)).toMatchObject({
        kind: 'baseline',
        policySnapshotId: compiledB.revision,
        enforcementPoint: 'llm.gateway.responses',
      });
      const proof = readCapabilityAdmissionProofInTx(tx, governedWsCall.id);
      expect(proof).toMatchObject({
        kind: 'decision',
        admissionDecisionId: originalWsDecisionId,
        decisionPresent: true,
      });
      const decRows = tx.all(
        'SELECT decision_id, policy_snapshot_id FROM permission_decisions WHERE action = ?',
        'llm.gateway.responses'
      );
      expect(decRows).toEqual([
        { decision_id: originalWsDecisionId, policy_snapshot_id: compiledB.revision },
      ]);
    });

    await postGateway(appDelegatedUser, 'chat_completions', {
      openkit: { requestId: governedServerReqId },
    });
    withReadOnlyTxInWorker(coreDbPath(fixture.dataRoot), (tx) => {
      expect(readCapabilityAdmissionProofInTx(tx, firstServerStart.id)).toMatchObject({
        kind: 'baseline',
        policySnapshotId: compiledB.revision,
        enforcementPoint: 'llm.gateway.chat_completions',
      });
      const proof = readCapabilityAdmissionProofInTx(tx, governedServerCall.id);
      expect(proof).toMatchObject({
        kind: 'decision',
        admissionDecisionId: originalServerDecisionId,
        decisionPresent: true,
      });
      const decRows = tx.all(
        'SELECT decision_id, policy_snapshot_id FROM permission_decisions WHERE action = ?',
        'llm.gateway.chat_completions'
      );
      expect(decRows).toEqual([
        { decision_id: originalServerDecisionId, policy_snapshot_id: compiledB.revision },
      ]);
    });

    // (d) Issuer intersection: second admin prohibits the Token issuer (adminId) on llm.gateway.use.
    //     userA's delegated Token MUST be denied (403, zero provider contact) while userA direct stays allowed.
    const prohibitIssuerDoc = serverProhibitionPolicy(admin2Id, adminId, 'prohibit-issuer-admin');
    const compiledIssuer = compileServerPolicy(prohibitIssuerDoc);
    await publishGatewayPolicy(fixture.dataRoot, admin2Id, compiledIssuer.document);
    const callsBeforeIssuerDeny = remote.state.callCount;
    const issuerDeniedRes = await postGateway(appDelegatedUser, 'chat_completions', {
      openkit: { requestId: randomUUID() },
    });
    expect(issuerDeniedRes.status).toBe(403);
    expect(remote.state.callCount).toBe(callsBeforeIssuerDeny);
    withReadOnlyTxInWorker(coreDbPath(fixture.dataRoot), (tx) => {
      const denyRows = tx.all<{
        readonly policy_snapshot_id: string;
        readonly evaluated_rules_json: string | null;
      }>(
        `SELECT policy_snapshot_id, evaluated_rules_json FROM permission_decisions
         WHERE action = 'llm.gateway.chat_completions' AND result = 'deny'`
      );
      expect(denyRows).toHaveLength(1);
      expect(denyRows[0]!.policy_snapshot_id).toBe(compiledIssuer.revision);
      expect(JSON.parse(denyRows[0]!.evaluated_rules_json ?? 'null')).toMatchObject({
        entries: [{ document: 'server', statementId: 'prohibit-issuer-admin', role: 'decided' }],
      });
    });

    const appDirectUser = makeApp({ kind: 'local', userId: userA });
    const directAllowedRes = await postGateway(appDirectUser, 'chat_completions', {
      openkit: { requestId: randomUUID() },
    });
    expect(directAllowedRes.status).toBe(200);
    expect(remote.state.callCount).toBe(callsBeforeIssuerDeny + 1);

    // Negative controls on BOTH owners: missing required proof, conflicting baseline+decision, and
    // dangling decision reference are ALL refused before inserting any capability_calls row.

    const missingServerCallId = allocateEntityId('cap');
    await expect(
      startCapabilityCallOffMain(coreOwner, {
        callId: missingServerCallId,
        requireAdmissionProof: true,
        context: {
          owner: { kind: 'server' },
          authorityActor: { kind: 'user', id: userA },
          capabilityId: 'llm.responses',
          family: 'llm',
          operation: 'responses',
          providerRef: null,
          redactionClass: 'metadata-only',
          requestId: randomUUID(),
          serviceRef: 'llm-gateway',
          summary: 'Missing proof must refuse',
        },
      })
    ).rejects.toThrow();

    const conflictingWsCallId = allocateEntityId('cap');
    const conflictingDecisionId = allocateEntityId('pd');
    await expect(
      startCapabilityCallOffMain(wsOwner, {
        callId: conflictingWsCallId,
        requireAdmissionProof: true,
        admissionProof: {
          kind: 'baseline',
          policySnapshotId: compiledB.revision,
          enforcementPoint: 'llm.gateway.responses',
        },
        decision: {
          decisionId: conflictingDecisionId,
          policyEngineVersion: 'nanocore-policy:v1',
          policySnapshotId: compiledB.revision,
          subjectSummary: { actor: { kind: 'user', id: userA } },
          action: 'llm.gateway.responses',
          resourceSummary: { kind: 'workspace', workspaceId: fixture.workspaceId },
          contextSummary: {},
          result: 'allow',
          reasonCode: 'granted',
          enforcementPoint: 'llm.gateway.responses',
          auditActor: { kind: 'user', id: userA },
          now: nowIso,
        },
        context: {
          workspaceId: fixture.workspaceId,
          authorityActor: { kind: 'user', id: userA },
          capabilityId: 'llm.responses',
          family: 'llm',
          operation: 'responses',
          providerRef: null,
          redactionClass: 'metadata-only',
          requestId: randomUUID(),
          serviceRef: 'llm-gateway',
          summary: 'Conflicting proof must refuse',
        },
      })
    ).rejects.toThrow();

    const danglingDecisionCallId = allocateEntityId('cap');
    await expect(
      startCapabilityCallOffMain(coreOwner, {
        callId: danglingDecisionCallId,
        requireAdmissionProof: true,
        admissionProof: {
          kind: 'decision',
          admissionDecisionId: allocateEntityId('pd'),
        },
        context: {
          owner: { kind: 'server' },
          authorityActor: { kind: 'user', id: userA },
          capabilityId: 'llm.chat_completions',
          family: 'llm',
          operation: 'chat_completions',
          providerRef: null,
          redactionClass: 'metadata-only',
          requestId: randomUUID(),
          serviceRef: 'llm-gateway',
          summary: 'Dangling decision proof must refuse',
        },
      })
    ).rejects.toThrow();

    withReadOnlyTxInWorker(coreDbPath(fixture.dataRoot), (tx) => {
      expect(
        tx.get(
          'SELECT 1 FROM capability_calls WHERE call_id IN (?, ?)',
          missingServerCallId,
          danglingDecisionCallId
        )
      ).toBeUndefined();
    });
    withReadOnlyTxInWorker(workspaceDbPath(fixture.dataRoot, fixture.workspaceId), (tx) => {
      expect(
        tx.get('SELECT 1 FROM capability_calls WHERE call_id = ?', conflictingWsCallId)
      ).toBeUndefined();
    });
  });
});
