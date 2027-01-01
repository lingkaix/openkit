import {
  allocateEntityId,
  type PolicyBindingV1,
  type PolicyDocumentV1,
  PolicySubjectV1Schema,
} from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { describe, expect, it } from 'vitest';
import type { OpenKitAccessTokenRecord } from '../auth/access-token-store.js';
import {
  runWithWorkspaceMembershipContext,
  type WorkspaceAuthorityCoreSnapshot,
} from '../auth/workspace-membership-context.js';
import { OperationError } from '../operation-error.js';
import {
  EMPTY_COMPILED_SERVER_POLICY,
  runWithAdmittedPolicySnapshot,
} from './admitted-document.js';
import { currentWorkspaceAuthority } from './operation-authorizer.js';
import {
  type PolicyProposal,
  policyScopeIncludesProposal,
  selectPolicyBindings,
  validatePolicyDocument,
} from './statements.js';
import {
  currentSchedulerAdmissionWorkspaceAuthority,
  type SchedulerAdmissionAuthorityRecord,
  selectorForSchedulerAdmission,
  turnDecisionSubject,
} from './worker-lineage-authorizer.js';
import { evaluatePolicyKernel } from './workspace-access.js';

const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
const threadId = 'th_00000000-0000-7000-8000-000000000001';
const turnId = 'tu_00000000-0000-7000-8000-000000000001';
const userId = 'usr_00000000-0000-7000-8000-000000000001';
const issuerId = 'usr_00000000-0000-7000-8000-000000000002';
const agentId = 'agent_codex_host';
const secondAgentId = 'agent_codex_second';
const processRef = { workspaceId, threadId, turnId };
const workspaceContainer = {
  owner: { kind: 'workspace' as const, workspaceId },
  kind: 'workspace' as const,
  id: workspaceId,
};
const workspaceResource = { kind: 'container' as const, container: workspaceContainer };
const NOW_MS = Date.parse('2026-12-25T15:00:00.000Z');
const NOW = new Date(NOW_MS);

function makeToken(
  overrides: Partial<OpenKitAccessTokenRecord> & { readonly tokenId: string }
): OpenKitAccessTokenRecord {
  return {
    ownerUserId: userId,
    scope: 'workspace',
    workspaceIds: [workspaceId],
    status: 'active',
    issuedAt: '2026-12-25T00:00:00.000Z',
    expiresAt: '2099-01-01T00:00:00.000Z',
    revokedAt: null,
    predecessorTokenId: null,
    rotatedGraceExpiresAt: null,
    issuerRef: { kind: 'user', id: userId },
    principalRef: null,
    lastUsedAt: null,
    lastUsedEntry: null,
    lastUsedSource: null,
    ...overrides,
  };
}

function withAuthority<T>(
  dataRoot: string,
  authority: WorkspaceAuthorityCoreSnapshot,
  fn: () => T | Promise<T>,
  snapshots: readonly {
    readonly dataRoot: string;
    readonly workspaceId: string;
    readonly generation: number;
    readonly members: readonly never[];
    readonly invitations: readonly never[];
  }[] = []
): Promise<T> {
  return runWithWorkspaceMembershipContext(
    dataRoot,
    undefined,
    async () => ({ snapshots: [...snapshots], authority }),
    fn
  );
}

describe('turnDecisionSubject (gh-908 / S8 contract)', () => {
  const dataRoot = '/virtual/turn-decision-subject';
  const owner = { dataRoot };

  it('throws typed 503 when the authority snapshot is absent', () => {
    const admission: SchedulerAdmissionAuthorityRecord = {
      workspaceId,
      threadId,
      turnId,
      triggerActor: { kind: 'user', id: userId },
      serverAdminTokenId: null,
      credentialRef: null,
    };
    expect(() =>
      turnDecisionSubject(owner, admission, agentId, {
        goalTask: false,
        isAgentCurrent: () => true,
        now: NOW,
      })
    ).toThrow(OperationError);
    try {
      turnDecisionSubject(owner, admission, agentId, {
        goalTask: false,
        isAgentCurrent: () => true,
        now: NOW,
      });
    } catch (error) {
      expect(error).toBeInstanceOf(OperationError);
      expect((error as OperationError).code).toBe('authority_snapshot_unavailable');
      expect((error as OperationError).status).toBe(503);
    }
  });

  it('resolves session (with and without adminTokenId), Token with issuer chain, local, and automation admissions without reading Policy or membership', async () => {
    const sessionId = 'sess_00000000-0000-7000-8000-000000000001';
    const adminTokenId = allocateEntityId('tok');
    const issuerTokenId = allocateEntityId('tok');
    const childTokenId = allocateEntityId('tok');

    const adminToken = makeToken({
      tokenId: adminTokenId,
      scope: 'server-admin',
      workspaceIds: [],
      ownerUserId: userId,
    });
    const issuerToken = makeToken({
      tokenId: issuerTokenId,
      ownerUserId: issuerId,
      scope: 'user',
      workspaceIds: [],
      issuerRef: { kind: 'user', id: issuerId },
    });
    const childToken = makeToken({
      tokenId: childTokenId,
      ownerUserId: userId,
      scope: 'workspace',
      workspaceIds: [workspaceId],
      issuerRef: { kind: 'token', id: issuerTokenId },
      principalRef: { kind: 'integration', id: childTokenId },
    });

    // Session with active adminTokenId (and verify selectorForSchedulerAdmission includes adminTokenId in extraTokenIds).
    const sessionAdmission: SchedulerAdmissionAuthorityRecord = {
      workspaceId,
      threadId,
      turnId,
      triggerActor: { kind: 'user', id: userId },
      serverAdminTokenId: adminTokenId,
      credentialRef: { kind: 'session', id: sessionId },
    };
    expect(selectorForSchedulerAdmission(sessionAdmission).extraTokenIds).toContain(adminTokenId);
    const sessionResult = await withAuthority(
      dataRoot,
      {
        dataRoot,
        mode: 'none',
        workspaces: {},
        workspacesComplete: false,
        actor: { kind: 'session', userId, sessionId, adminTokenId },
        presentedSession: { userId, expiresAt: NOW_MS + 60_000 },
        users: { [userId]: { active: true, kind: 'human' } },
        tokensById: { [adminTokenId]: adminToken },
        queriedTokenIds: [adminTokenId],
      },
      () =>
        turnDecisionSubject(owner, sessionAdmission, agentId, {
          goalTask: false,
          isAgentCurrent: (id) => id === agentId,
          now: NOW,
        })
    );
    expect(sessionResult).toEqual({
      responsibleHumanId: userId,
      agentId,
      credential: { kind: 'session', sessionId, adminTokenId },
      subject: {
        principal: { kind: 'agent', id: agentId },
        actor: { kind: 'agent', id: agentId, responsibleUserId: userId },
        process: processRef,
        onBehalfOf: userId,
        credentialKind: 'worker-package',
        responsibleHumanId: userId,
      },
      restrictingPrincipals: [{ kind: 'human', id: userId }],
    });

    // Session without adminTokenId on a Goal Task (onBehalfOf: null).
    const goalSessionAdmission: SchedulerAdmissionAuthorityRecord = {
      workspaceId,
      threadId,
      turnId,
      triggerActor: { kind: 'agent', id: 'goal-coordinator', responsibleUserId: userId },
      serverAdminTokenId: null,
      credentialRef: { kind: 'session', id: sessionId },
    };
    const goalSessionResult = await withAuthority(
      dataRoot,
      {
        dataRoot,
        mode: 'none',
        workspaces: {},
        workspacesComplete: false,
        actor: { kind: 'session', userId, sessionId },
        presentedSession: { userId, expiresAt: NOW_MS + 60_000 },
        users: { [userId]: { active: true, kind: 'human' } },
        tokensById: {},
      },
      () =>
        turnDecisionSubject(owner, goalSessionAdmission, agentId, {
          goalTask: true,
          isAgentCurrent: () => true,
          now: NOW,
        })
    );
    expect(goalSessionResult).toMatchObject({
      responsibleHumanId: userId,
      agentId,
      credential: { kind: 'session', sessionId, adminTokenId: null },
      subject: { principal: { kind: 'agent', id: agentId }, onBehalfOf: null },
    });

    // Token with issuer chain populates restrictingPrincipals with owner + issuer.
    const tokenAdmission: SchedulerAdmissionAuthorityRecord = {
      workspaceId,
      threadId,
      turnId,
      triggerActor: { kind: 'integration', id: childTokenId, responsibleUserId: userId },
      serverAdminTokenId: null,
      credentialRef: { kind: 'token', id: childTokenId },
    };
    const tokenResult = await withAuthority(
      dataRoot,
      {
        dataRoot,
        mode: 'none',
        workspaces: {},
        workspacesComplete: false,
        actor: { kind: 'token', userId, tokenId: childTokenId },
        users: {
          [userId]: { active: true, kind: 'human' },
          [issuerId]: { active: true, kind: 'human' },
        },
        tokensById: { [childTokenId]: childToken, [issuerTokenId]: issuerToken },
        queriedTokenIds: [childTokenId],
      },
      () =>
        turnDecisionSubject(owner, tokenAdmission, agentId, {
          goalTask: false,
          isAgentCurrent: () => true,
          now: NOW,
        })
    );
    expect(tokenResult).toMatchObject({
      responsibleHumanId: userId,
      agentId,
      credential: { kind: 'token', tokenId: childTokenId, scope: 'workspace' },
      restrictingPrincipals: [
        { kind: 'human', id: userId },
        { kind: 'human', id: issuerId },
      ],
    });

    // Local user admission -> kind 'local'.
    const localResult = await withAuthority(
      dataRoot,
      {
        dataRoot,
        mode: 'none',
        workspaces: {},
        workspacesComplete: false,
        users: { [userId]: { active: true, kind: 'local' } },
        tokensById: {},
      },
      () =>
        turnDecisionSubject(
          owner,
          {
            workspaceId,
            threadId,
            turnId,
            triggerActor: { kind: 'user', id: userId },
            serverAdminTokenId: null,
            credentialRef: null,
          },
          agentId,
          { goalTask: false, isAgentCurrent: () => true, now: NOW }
        )
    );
    expect(localResult?.credential).toEqual({ kind: 'local' });

    // Automation admission -> kind 'none'.
    const automationResult = await withAuthority(
      dataRoot,
      {
        dataRoot,
        mode: 'none',
        workspaces: {},
        workspacesComplete: false,
        users: { [userId]: { active: true, kind: 'human' } },
        tokensById: {},
      },
      () =>
        turnDecisionSubject(
          owner,
          {
            workspaceId,
            threadId,
            turnId,
            triggerActor: {
              kind: 'automation',
              id: allocateEntityId('auto'),
              responsibleUserId: userId,
            },
            serverAdminTokenId: null,
            credentialRef: null,
          },
          agentId,
          { goalTask: false, isAgentCurrent: () => true, now: NOW }
        )
    );
    expect(automationResult?.credential).toEqual({ kind: 'none' });
  });

  it('returns null when user is disabled, Agent is not current, Token is revoked/expired, session is expired, or session adminTokenId is revoked', async () => {
    const sessionId = 'sess_00000000-0000-7000-8000-000000000002';
    const tokenId = allocateEntityId('tok');
    const adminTokenId = allocateEntityId('tok');

    const baseSession: SchedulerAdmissionAuthorityRecord = {
      workspaceId,
      threadId,
      turnId,
      triggerActor: { kind: 'user', id: userId },
      serverAdminTokenId: null,
      credentialRef: { kind: 'session', id: sessionId },
    };

    // Disabled user
    expect(
      await withAuthority(
        dataRoot,
        {
          dataRoot,
          mode: 'none',
          workspaces: {},
          workspacesComplete: false,
          actor: { kind: 'session', userId, sessionId },
          presentedSession: { userId, expiresAt: NOW_MS + 60_000 },
          users: { [userId]: { active: false, kind: 'human' } },
          tokensById: {},
        },
        () =>
          turnDecisionSubject(owner, baseSession, agentId, {
            goalTask: false,
            isAgentCurrent: () => true,
            now: NOW,
          })
      )
    ).toBeNull();

    // Non-current Agent
    expect(
      await withAuthority(
        dataRoot,
        {
          dataRoot,
          mode: 'none',
          workspaces: {},
          workspacesComplete: false,
          actor: { kind: 'session', userId, sessionId },
          presentedSession: { userId, expiresAt: NOW_MS + 60_000 },
          users: { [userId]: { active: true, kind: 'human' } },
          tokensById: {},
        },
        () =>
          turnDecisionSubject(owner, baseSession, agentId, {
            goalTask: false,
            isAgentCurrent: () => false,
            now: NOW,
          })
      )
    ).toBeNull();

    // Expired session
    expect(
      await withAuthority(
        dataRoot,
        {
          dataRoot,
          mode: 'none',
          workspaces: {},
          workspacesComplete: false,
          actor: { kind: 'session', userId, sessionId },
          presentedSession: { userId, expiresAt: NOW_MS - 1_000 },
          users: { [userId]: { active: true, kind: 'human' } },
          tokensById: {},
        },
        () =>
          turnDecisionSubject(owner, baseSession, agentId, {
            goalTask: false,
            isAgentCurrent: () => true,
            now: NOW,
          })
      )
    ).toBeNull();

    // Revoked session adminTokenId
    expect(
      await withAuthority(
        dataRoot,
        {
          dataRoot,
          mode: 'none',
          workspaces: {},
          workspacesComplete: false,
          actor: { kind: 'session', userId, sessionId, adminTokenId },
          presentedSession: { userId, expiresAt: NOW_MS + 60_000 },
          users: { [userId]: { active: true, kind: 'human' } },
          tokensById: {
            [adminTokenId]: makeToken({
              tokenId: adminTokenId,
              scope: 'server-admin',
              workspaceIds: [],
              status: 'revoked',
              revokedAt: '2026-12-25T14:00:00.000Z',
            }),
          },
          queriedTokenIds: [adminTokenId],
        },
        () =>
          turnDecisionSubject(
            owner,
            { ...baseSession, serverAdminTokenId: adminTokenId },
            agentId,
            { goalTask: false, isAgentCurrent: () => true, now: NOW }
          )
      )
    ).toBeNull();

    // Revoked Token, and one that is active and past its end
    for (const lost of [
      { status: 'revoked' as const, revokedAt: '2026-12-25T14:00:00.000Z' },
      { expiresAt: '2026-12-25T14:59:59.000Z' },
    ])
      expect(
        await withAuthority(
          dataRoot,
          {
            dataRoot,
            mode: 'none',
            workspaces: {},
            workspacesComplete: false,
            actor: { kind: 'token', userId, tokenId },
            users: { [userId]: { active: true, kind: 'human' } },
            tokensById: {
              [tokenId]: makeToken({ tokenId, ...lost }),
            },
            queriedTokenIds: [tokenId],
          },
          () =>
            turnDecisionSubject(
              owner,
              {
                ...baseSession,
                credentialRef: { kind: 'token', id: tokenId },
              },
              agentId,
              { goalTask: false, isAgentCurrent: () => true, now: NOW }
            )
        )
      ).toBeNull();
  });
});

describe('direct-Task Kernel baseline and observer selection (gh-908)', () => {
  it('grants membership baseline to direct-Task Worker Agent on behalf of human, denies uninitiated Agent, and scopes Agent prohibitions', () => {
    const directSubject = PolicySubjectV1Schema.parse({
      principal: { kind: 'agent', id: agentId },
      onBehalfOf: userId,
      actor: { kind: 'agent', id: agentId, responsibleUserId: userId },
      process: processRef,
      credentialKind: 'worker-package',
      responsibleHumanId: userId,
    });
    const uninitiatedSubject = PolicySubjectV1Schema.parse({
      ...directSubject,
      onBehalfOf: null,
    });
    const secondSubject = PolicySubjectV1Schema.parse({
      ...directSubject,
      principal: { kind: 'agent', id: secondAgentId },
      actor: { kind: 'agent', id: secondAgentId, responsibleUserId: userId },
    });
    const baseInput = {
      facts: {
        userId,
        activeUser: true,
        administrator: false,
        credential: {
          kind: 'session' as const,
          current: true,
          workspaceBound: true,
          readOnly: false,
        },
      },
      target: {
        kind: 'workspace' as const,
        workspaceId,
        active: true,
        membership: 'member' as const,
      },
      operation: 'vault.use',
      mutating: true,
    };

    const emptyDoc = validatePolicyDocument({ schemaVersion: 1, statements: [] });
    const policyBase = {
      document: emptyDoc,
      documentScope: 'server' as const,
      now: NOW_MS,
      authorCurrent: () => true,
      anchorCurrent: () => true,
    };
    expect(
      evaluatePolicyKernel({ ...baseInput, policy: { ...policyBase, subject: directSubject } })
        .effect
    ).toBe('allow');
    expect(
      evaluatePolicyKernel({ ...baseInput, policy: { ...policyBase, subject: uninitiatedSubject } })
        .effect
    ).toBe('deny');

    // Agent-scoped prohibition stops only that Agent, not the second Agent of the same human.
    const agentProhibitDoc: PolicyDocumentV1 = {
      schemaVersion: 1,
      statements: [
        {
          id: 'prohibit-first-agent-vault',
          kind: 'permission',
          state: 'active',
          effect: 'prohibit',
          grant: { kind: 'ordinary' },
          author: { kind: 'human', id: issuerId },
          authority: { kind: 'human', userId: issuerId },
          authoredAt: '2026-12-25T00:00:00.000Z',
          scope: {
            subjects: [{ kind: 'agent', id: agentId }],
            actions: ['vault.use'],
            resources: [workspaceResource],
          },
          lifetime: { anchor: workspaceContainer },
        },
      ],
    };
    expect(
      evaluatePolicyKernel({
        ...baseInput,
        policy: { ...policyBase, document: agentProhibitDoc, subject: directSubject },
      }).effect
    ).toBe('deny');
    expect(
      evaluatePolicyKernel({
        ...baseInput,
        policy: { ...policyBase, document: agentProhibitDoc, subject: secondSubject },
      }).effect
    ).toBe('allow');

    // Human-scoped Workspace prohibition stops every Agent acting for that human.
    const humanProhibitDoc: PolicyDocumentV1 = {
      schemaVersion: 1,
      statements: [
        {
          id: 'prohibit-human-vault',
          kind: 'permission',
          state: 'active',
          effect: 'prohibit',
          grant: { kind: 'ordinary' },
          author: { kind: 'human', id: issuerId },
          authority: { kind: 'human', userId: issuerId },
          authoredAt: '2026-12-25T00:00:00.000Z',
          scope: {
            subjects: [{ kind: 'human', id: userId }],
            actions: ['vault.use'],
            resources: [workspaceResource],
          },
          lifetime: { anchor: workspaceContainer },
        },
      ],
    };
    expect(
      evaluatePolicyKernel({
        ...baseInput,
        policy: { ...policyBase, document: humanProhibitDoc, subject: secondSubject },
      }).effect
    ).toBe('deny');
  });

  it('fires stored human-scoped observe bindings for both direct Tasks and Goal Tasks while excluding Token issuers', async () => {
    const humanScope = {
      subjects: [{ kind: 'human' as const, id: userId }],
      actions: ['vault.use'],
      resources: [workspaceResource],
    };
    const issuerScope = {
      subjects: [{ kind: 'human' as const, id: issuerId }],
      actions: ['vault.use'],
      resources: [workspaceResource],
    };
    const makeObserver = (id: string, scope: typeof humanScope): PolicyBindingV1 => ({
      kind: 'binding',
      id,
      author: { kind: 'human', id: userId },
      authority: { kind: 'human', userId },
      authoredAt: '2026-12-25T00:00:00.000Z',
      scope,
      lifetime: { anchor: workspaceContainer },
      state: 'active',
      operation: 'vault.binding-deliver',
      stage: 'completed',
      mode: 'observe',
      participant: {
        kind: 'deterministic',
        id: 'observer-participant',
        version: `sha256:${'3'.repeat(64)}`,
      },
      inputDisclosure: scope,
      order: 0,
      timeoutMs: 100,
      failure: 'continue',
      circuit: { failures: 2, recoveryAfterMs: 100 },
    });
    const userObserver = makeObserver('observe-responsible-human', humanScope);
    const issuerObserver = makeObserver('observe-token-issuer', issuerScope);
    const doc: PolicyDocumentV1 = { schemaVersion: 1, statements: [userObserver, issuerObserver] };

    const directProposal: PolicyProposal = {
      operation: 'vault.binding-deliver',
      workspaceId,
      capabilityCallId: null,
      resource: workspaceResource,
      inputReferences: { planId: 'plan-1', workspaceId, grantId: 'grant-1', referenceId: 'ref-1' },
      inputAttributes: {},
      subject: PolicySubjectV1Schema.parse({
        principal: { kind: 'agent', id: agentId },
        onBehalfOf: userId,
        actor: { kind: 'agent', id: agentId, responsibleUserId: userId },
        process: processRef,
        credentialKind: 'worker-package',
        responsibleHumanId: userId,
      }),
      restrictingPrincipals: [
        { kind: 'human', id: userId },
        { kind: 'human', id: issuerId },
      ],
    };
    const goalProposal: PolicyProposal = {
      ...directProposal,
      subject: { ...directProposal.subject, onBehalfOf: null },
    };

    for (const [label, proposal] of [
      ['direct Task', directProposal],
      ['Goal Task', goalProposal],
    ] as const) {
      const selected = selectPolicyBindings({
        document: doc,
        proposal,
        stage: 'completed',
        now: NOW_MS,
        authorCurrent: () => true,
        anchorCurrent: () => true,
      });
      expect(
        selected.map((b) => b.id),
        label
      ).toEqual(['observe-responsible-human']);
      expect(policyScopeIncludesProposal(userObserver.inputDisclosure, proposal, 'observe')).toBe(
        true
      );
      expect(policyScopeIncludesProposal(issuerObserver.inputDisclosure, proposal, 'observe')).toBe(
        false
      );
      expect(policyScopeIncludesProposal(issuerObserver.scope, proposal, 'gate')).toBe(true);
    }

    expect(policyDigest(directProposal.subject)).not.toBe(policyDigest(goalProposal.subject));
  });

  it('allows goal-coordinator to act under the responsible administrator credential while refusing other agents, automations, and revoked credentials', async () => {
    const dataRoot = '/virtual/goal-coordinator-admin';
    const owner = { dataRoot };
    const adminTokenId = allocateEntityId('tok');
    const sessionId = 'sess_00000000-0000-7000-8000-000000000009';
    const activeAdminToken = makeToken({
      tokenId: adminTokenId,
      scope: 'server-admin',
      workspaceIds: [],
      ownerUserId: userId,
    });
    const revokedAdminToken = makeToken({
      tokenId: adminTokenId,
      scope: 'server-admin',
      workspaceIds: [],
      ownerUserId: userId,
      status: 'revoked',
      revokedAt: '2026-12-25T14:00:00.000Z',
    });
    const makeSnapshot = (
      token: OpenKitAccessTokenRecord,
      actor: WorkspaceAuthorityCoreSnapshot['actor'],
      presentedSession?: WorkspaceAuthorityCoreSnapshot['presentedSession']
    ): WorkspaceAuthorityCoreSnapshot => ({
      dataRoot,
      mode: 'workspace',
      targetWorkspaceId: workspaceId,
      workspaces: {
        [workspaceId]: {
          workspaceId,
          ownerUserId: issuerId,
          status: 'active',
          lifecycleState: 'active',
          generation: 1,
          deleteAfter: 0,
          revision: 1,
        },
      },
      workspacesComplete: true,
      actor,
      ...(presentedSession ? { presentedSession } : {}),
      users: {
        [userId]: {
          active: true,
          kind: 'human',
          defaultServerAdminTokenId: adminTokenId,
        },
      },
      tokensById: { [adminTokenId]: token },
      queriedTokenIds: [adminTokenId],
    });
    const workspaceSnapshots = [
      { dataRoot, workspaceId, generation: 1, members: [], invitations: [] },
    ] as const;

    const coordinatorActor = {
      kind: 'agent' as const,
      id: 'goal-coordinator',
      responsibleUserId: userId,
    };
    const otherAgentActor = {
      kind: 'agent' as const,
      id: agentId,
      responsibleUserId: userId,
    };
    const automationActor = {
      kind: 'automation' as const,
      id: allocateEntityId('auto'),
      responsibleUserId: userId,
    };
    const mismatchedIntegrationActor = {
      kind: 'integration' as const,
      id: allocateEntityId('tok'),
      responsibleUserId: userId,
    };

    const runWithPolicy = <T>(snapshot: WorkspaceAuthorityCoreSnapshot, fn: () => T): Promise<T> =>
      withAuthority(
        dataRoot,
        snapshot,
        () =>
          runWithAdmittedPolicySnapshot(
            {
              dataRoot,
              admittedRevisions: new Set(),
              writes: 0,
              serverPolicy: EMPTY_COMPILED_SERVER_POLICY,
            },
            fn
          ),
        workspaceSnapshots
      );

    // 1. Administrator session + goal-coordinator succeeds; other agent / automation refused.
    const adminSessionSnapshot = makeSnapshot(
      activeAdminToken,
      { kind: 'session', userId, sessionId, adminTokenId },
      { userId, expiresAt: Date.now() + 60_000 }
    );
    const coordinatorSessionAdmission: SchedulerAdmissionAuthorityRecord = {
      workspaceId,
      threadId,
      turnId,
      triggerActor: coordinatorActor,
      serverAdminTokenId: adminTokenId,
      credentialRef: { kind: 'session', id: sessionId },
    };
    expect(
      await runWithPolicy(adminSessionSnapshot, () =>
        currentSchedulerAdmissionWorkspaceAuthority(
          owner,
          coordinatorSessionAdmission,
          'turn.run',
          true
        )
      )
    ).not.toBeNull();

    // 2. Administrator server-admin Token + goal-coordinator succeeds; revoked Token refuses.
    const adminTokenSnapshot = makeSnapshot(activeAdminToken, {
      kind: 'token',
      userId,
      tokenId: adminTokenId,
    });
    const coordinatorTokenAdmission: SchedulerAdmissionAuthorityRecord = {
      workspaceId,
      threadId,
      turnId,
      triggerActor: coordinatorActor,
      serverAdminTokenId: adminTokenId,
      credentialRef: { kind: 'token', id: adminTokenId },
    };
    expect(
      await runWithPolicy(adminTokenSnapshot, () =>
        currentSchedulerAdmissionWorkspaceAuthority(
          owner,
          coordinatorTokenAdmission,
          'turn.run',
          true
        )
      )
    ).not.toBeNull();
    const revokedTokenSnapshot = makeSnapshot(revokedAdminToken, {
      kind: 'token',
      userId,
      tokenId: adminTokenId,
    });
    expect(
      await runWithPolicy(revokedTokenSnapshot, () =>
        currentSchedulerAdmissionWorkspaceAuthority(
          owner,
          coordinatorTokenAdmission,
          'turn.run',
          true
        )
      )
    ).toBeNull();

    // 3. No other agent, automation, or mismatched integration may use a server-admin credential.
    for (const nonCoordinator of [otherAgentActor, automationActor, mismatchedIntegrationActor]) {
      expect(
        await runWithPolicy(adminTokenSnapshot, () =>
          currentSchedulerAdmissionWorkspaceAuthority(
            owner,
            { ...coordinatorTokenAdmission, triggerActor: nonCoordinator },
            'turn.run',
            true
          )
        )
      ).toBeNull();
      expect(
        await runWithPolicy(adminSessionSnapshot, () =>
          currentSchedulerAdmissionWorkspaceAuthority(
            owner,
            { ...coordinatorSessionAdmission, triggerActor: nonCoordinator },
            'turn.run',
            true
          )
        )
      ).toBeNull();
      expect(
        await runWithPolicy(adminTokenSnapshot, () =>
          currentSchedulerAdmissionWorkspaceAuthority(
            owner,
            {
              workspaceId,
              triggerActor: nonCoordinator,
              serverAdminTokenId: adminTokenId,
              credentialRef: null,
            },
            'turn.run',
            true
          )
        )
      ).toBeNull();
      expect(
        await runWithPolicy(adminTokenSnapshot, () =>
          currentWorkspaceAuthority(owner, workspaceId, nonCoordinator, 'turn.run', true, {
            kind: 'token',
            userId,
            tokenId: adminTokenId,
            tokenScope: 'server-admin',
          })
        )
      ).toBeNull();
      expect(
        await withAuthority(dataRoot, adminTokenSnapshot, () =>
          turnDecisionSubject(
            owner,
            { ...coordinatorTokenAdmission, triggerActor: nonCoordinator },
            agentId,
            { goalTask: true, isAgentCurrent: () => true, now: NOW }
          )
        )
      ).toBeNull();
    }

    // 4. Local-mode Goal Task preserves credential kind 'local'.
    const localGoalResult = await withAuthority(
      dataRoot,
      {
        dataRoot,
        mode: 'none',
        workspaces: {},
        workspacesComplete: false,
        users: { [userId]: { active: true, kind: 'local' } },
        tokensById: {},
      },
      () =>
        turnDecisionSubject(
          owner,
          {
            workspaceId,
            threadId,
            turnId,
            triggerActor: coordinatorActor,
            serverAdminTokenId: null,
            credentialRef: null,
          },
          agentId,
          { goalTask: true, isAgentCurrent: () => true, now: NOW }
        )
    );
    expect(localGoalResult?.credential).toEqual({ kind: 'local' });
  });
});
