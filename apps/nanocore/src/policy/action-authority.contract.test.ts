import {
  allocateEntityId,
  type PolicyActionResourceV1,
  type PolicyDocumentV1,
  type PolicyExternalActionResourceV1,
  type ThreadSchema,
} from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { describe, expect, it } from 'vitest';
import type { OpenKitAccessTokenRecord } from '../auth/access-token-store.js';
import type { Actor } from '../auth/identity.js';
import {
  runWithWorkspaceMembershipContext,
  type WorkspaceAuthorityCoreSnapshot,
  type WorkspaceMembershipSnapshot,
} from '../auth/workspace-membership-context.js';
import {
  type ActionAuthorityCaller,
  type ActionAuthorityTarget,
  type ActionConditionOwner,
  actionConditionsWithDigests,
  evaluateActionAuthority,
  evaluateDisclosureAuthority,
} from './action-conditions.js';
import { compileServerPolicy, runWithAdmittedPolicySnapshot } from './admitted-document.js';
import { evaluateThreadVisibility, selectActionRestrictions } from './policy-port.js';
import {
  buildPolicyInitialSourceIdentity,
  derivePolicyInitialRevisionId,
} from './policy-revision-kind.js';
import { checkPolicyDocument, validatePolicyDocument } from './statements.js';

const dataRoot = '/tmp/m2-action-authority-test';
const adminId = allocateEntityId('usr');
const aliceId = allocateEntityId('usr');
const bobId = allocateEntityId('usr');
const outsiderId = allocateEntityId('usr');
const workspaceA = allocateEntityId('ws');
const workspaceB = allocateEntityId('ws');
const threadId = allocateEntityId('th');
const turnId = allocateEntityId('tu');
const adminTokenId = allocateEntityId('tok');
const aliceTokenId = allocateEntityId('tok');
const delegatedTokenId = allocateEntityId('tok');
const readonlyTokenId = allocateEntityId('tok');
const now = new Date('2026-12-27T12:00:00.000Z');
const future = '2027-01-01T00:00:00.000Z';
const past = '2026-12-01T00:00:00.000Z';

const workspaceAnchor = (workspaceId: string) => ({
  owner: { kind: 'workspace' as const, workspaceId },
  kind: 'workspace',
  id: workspaceId,
});

function externalResource(
  overrides: Partial<PolicyExternalActionResourceV1> = {}
): PolicyExternalActionResourceV1 {
  return {
    kind: 'external-action',
    workspaceId: workspaceA,
    actionOrigin: 'mcp',
    connectionId: `sha256:${'c'.repeat(64)}`,
    actionId: 'issues_create',
    actionVersion: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    ...overrides,
  };
}

function makeTarget(overrides: Partial<ActionAuthorityTarget> = {}): ActionAuthorityTarget {
  return {
    workspaceId: workspaceA,
    origin: 'mcp',
    sourceId: 'jira',
    sourceScope: 'server',
    connectionId: `sha256:${'c'.repeat(64)}`,
    connectionRevision: 3,
    actionId: 'issues_create',
    actionVersion: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    effect: 'write',
    accountId: 'acct-1',
    credentialVersion: 2,
    ...overrides,
  };
}

function makeWriteExceptionStatement(
  input: {
    id?: string;
    authorId?: string;
    subjects?: PolicyDocumentV1['statements'][number]['scope']['subjects'];
    resource?: PolicyExternalActionResourceV1;
    workspaceId?: string;
    notAfter?: string;
    state?: 'active' | 'inactive';
  } = {}
): PolicyDocumentV1['statements'][number] {
  const wsId = input.workspaceId ?? input.resource?.workspaceId ?? workspaceA;
  const author = input.authorId ?? adminId;
  return {
    id: input.id ?? 'allow-jira-write',
    kind: 'permission',
    state: input.state ?? 'active',
    effect: 'allow',
    grant: { kind: 'ordinary' },
    author: { kind: 'human', id: author },
    authority: { kind: 'human', userId: author },
    authoredAt: '2026-12-27T00:00:00.000Z',
    lifetime: {
      anchor: workspaceAnchor(wsId),
      ...(input.notAfter ? { notAfter: input.notAfter } : {}),
    },
    scope: {
      subjects: (input.subjects ?? [{ kind: 'human', id: aliceId }]) as Extract<
        PolicyDocumentV1['statements'][number],
        { kind: 'permission' }
      >['scope']['subjects'],
      actions: ['action.execute'],
      resources: [input.resource ?? externalResource({ workspaceId: wsId })],
    },
  };
}

function makeConditionStatement(input: {
  id: string;
  effect: 'prohibit' | 'require_approval';
  action: 'action.discover' | 'action.read' | 'action.execute';
  subjects: Extract<
    PolicyDocumentV1['statements'][number],
    { kind: 'permission' }
  >['scope']['subjects'];
  resource?:
    | PolicyActionResourceV1
    | { kind: 'container'; container: ReturnType<typeof workspaceAnchor> };
  workspaceId?: string;
}): PolicyDocumentV1['statements'][number] {
  const wsId = input.workspaceId ?? workspaceA;
  return {
    id: input.id,
    kind: 'permission',
    state: 'active',
    effect: input.effect,
    grant: { kind: 'ordinary' },
    author: { kind: 'human', id: adminId },
    authority: { kind: 'human', userId: adminId },
    authoredAt: '2026-12-27T00:00:00.000Z',
    lifetime: { anchor: workspaceAnchor(wsId) },
    scope: {
      subjects: input.subjects,
      actions:
        input.resource?.kind === 'action' ? ['action.read', 'action.execute'] : [input.action],
      resources: [input.resource ?? { kind: 'container', container: workspaceAnchor(wsId) }],
    },
  };
}

function makeToken(overrides: Partial<OpenKitAccessTokenRecord>): OpenKitAccessTokenRecord {
  return {
    tokenId: aliceTokenId,
    ownerUserId: aliceId,
    issuerRef: { kind: 'user', id: aliceId },
    principalRef: null,
    scope: 'workspace',
    workspaceIds: [workspaceA],
    status: 'active',
    issuedAt: '2026-12-27T00:00:00.000Z',
    expiresAt: future,
    revokedAt: null,
    predecessorTokenId: null,
    rotatedGraceExpiresAt: null,
    lastUsedAt: null,
    lastUsedEntry: null,
    lastUsedSource: null,
    ...overrides,
  };
}

async function runInAuthority<T>(
  options: {
    policy?: PolicyDocumentV1;
    policyWrites?: number;
    admitPolicy?: boolean;
    bindPolicySnapshot?: boolean;
    bindAuthoritySnapshot?: boolean;
    adminActive?: boolean;
    aliceActive?: boolean;
    aliceMember?: boolean;
    aliceSessionExpiresAt?: number;
    tokens?: Readonly<Record<string, OpenKitAccessTokenRecord>>;
    actor?: Actor | undefined;
  },
  fn: (owner: ActionConditionOwner) => T
): Promise<T> {
  const policyDoc = options.policy
    ? validatePolicyDocument(options.policy)
    : validatePolicyDocument({ schemaVersion: 1, statements: [] });
  const compiled = compileServerPolicy(policyDoc);
  const owner: ActionConditionOwner = { dataRoot };
  const adminToken = makeToken({
    tokenId: adminTokenId,
    ownerUserId: adminId,
    issuerRef: null,
    scope: 'server-admin',
    workspaceIds: [],
    status: options.adminActive === false ? 'revoked' : 'active',
  });
  const tokensById: Record<string, OpenKitAccessTokenRecord> = {
    [adminTokenId]: adminToken,
    [aliceTokenId]: makeToken({ tokenId: aliceTokenId }),
    [delegatedTokenId]: makeToken({
      tokenId: delegatedTokenId,
      ownerUserId: aliceId,
      issuerRef: { kind: 'user', id: aliceId },
      principalRef: { kind: 'integration', id: delegatedTokenId },
      scope: 'workspace',
      workspaceIds: [workspaceA],
    }),
    [readonlyTokenId]: makeToken({
      tokenId: readonlyTokenId,
      scope: 'workspace-readonly',
      workspaceIds: [workspaceA],
    }),
    ...(options.tokens ?? {}),
  };

  const authority: WorkspaceAuthorityCoreSnapshot = {
    dataRoot,
    mode: 'workspace',
    targetWorkspaceId: workspaceA,
    workspacesComplete: true,
    actor: options.actor,
    presentedSession:
      options.actor?.kind === 'session'
        ? {
            userId: options.actor.userId,
            expiresAt: options.aliceSessionExpiresAt ?? Date.parse(future),
          }
        : undefined,
    users: {
      [adminId]: {
        active: options.adminActive !== false,
        kind: 'human',
        ownedServerAdminTokens: options.adminActive === false ? [] : [adminToken],
        defaultServerAdminTokenId: options.adminActive === false ? null : adminTokenId,
      },
      [aliceId]: {
        active: options.aliceActive !== false,
        kind: 'human',
        ownedServerAdminTokens: [],
        defaultServerAdminTokenId: null,
      },
      [bobId]: {
        active: true,
        kind: 'human',
        ownedServerAdminTokens: [],
        defaultServerAdminTokenId: null,
      },
      [outsiderId]: {
        active: true,
        kind: 'human',
        ownedServerAdminTokens: [],
        defaultServerAdminTokenId: null,
      },
    },
    tokensById,
    workspaces: {
      [workspaceA]: {
        workspaceId: workspaceA,
        ownerUserId: adminId,
        status: 'active',
        lifecycleState: 'active',
        generation: 1,
        deleteAfter: 0,
        revision: 1,
      },
      [workspaceB]: {
        workspaceId: workspaceB,
        ownerUserId: adminId,
        status: 'active',
        lifecycleState: 'active',
        generation: 1,
        deleteAfter: 0,
        revision: 1,
      },
    },
  };

  const members: WorkspaceMembershipSnapshot['members'] = [
    {
      workspace_id: workspaceA,
      user_id: adminId,
      status: 'active',
      invitation_id: null,
      joined_at: '2026-12-01T00:00:00.000Z',
      removed_at: null,
      revision: 1,
      created_at: '2026-12-01T00:00:00.000Z',
      updated_at: '2026-12-01T00:00:00.000Z',
    },
    {
      workspace_id: workspaceA,
      user_id: aliceId,
      status: options.aliceMember === false ? 'removed' : 'active',
      invitation_id: null,
      joined_at: '2026-12-01T00:00:00.000Z',
      removed_at: options.aliceMember === false ? '2026-12-27T11:00:00.000Z' : null,
      revision: options.aliceMember === false ? 2 : 1,
      created_at: '2026-12-01T00:00:00.000Z',
      updated_at: '2026-12-27T11:00:00.000Z',
    },
    {
      workspace_id: workspaceA,
      user_id: bobId,
      status: 'active',
      invitation_id: null,
      joined_at: '2026-12-01T00:00:00.000Z',
      removed_at: null,
      revision: 1,
      created_at: '2026-12-01T00:00:00.000Z',
      updated_at: '2026-12-01T00:00:00.000Z',
    },
  ];
  const snapshots: WorkspaceMembershipSnapshot[] = [
    { dataRoot, workspaceId: workspaceA, generation: 1, members, invitations: [] },
  ];

  const runWithPolicy = () => {
    if (options.bindPolicySnapshot === false) return fn(owner);
    const scope = { kind: 'server' } as const;
    const contentDigest = policyDigest(policyDoc);
    const headRevisionId =
      options.admitPolicy === false
        ? null
        : derivePolicyInitialRevisionId({
            scope,
            origin: policyDoc.statements.length > 0 ? 'admitted-import' : 'shipped-defaults',
            sourceIdentity: buildPolicyInitialSourceIdentity({
              scope,
              sourceFormat: 'action-authority-fixture',
              sourceDigest: contentDigest,
            }),
            documentSchemaVersion: 1,
            contentDigest,
            auditEventId: allocateEntityId('aud'),
          });
    const admittedRevisions = new Set<string>(
      headRevisionId === null ? [] : [contentDigest, compiled.revision]
    );
    return runWithAdmittedPolicySnapshot(
      {
        dataRoot,
        headRevisionId,
        admittedRevisions,
        writes: options.policyWrites ?? (policyDoc.statements.length > 0 ? 1 : 0),
        serverPolicy: compiled,
        policyWriteEffect: policyDoc.statements.length > 0 ? 'took-effect' : 'none',
      },
      () => fn(owner)
    );
  };

  if (options.bindAuthoritySnapshot === false) return runWithPolicy();
  return await runWithWorkspaceMembershipContext(
    dataRoot,
    workspaceA,
    async () => ({ snapshots, authority }),
    runWithPolicy
  );
}

describe('One authority decision at use across direct, Worker, delegated, scheduled and nonmember callers (A-POL-23/102-104/118, ENG-SPC-RULES-1227)', () => {
  const directSession: ActionAuthorityCaller = {
    kind: 'direct',
    actor: { kind: 'session', userId: aliceId, sessionId: 'sess-1' },
    actorRef: { kind: 'user', id: aliceId },
  };
  const delegatedCaller: ActionAuthorityCaller = {
    kind: 'delegated',
    actor: {
      kind: 'token',
      userId: aliceId,
      tokenId: delegatedTokenId,
      tokenScope: 'workspace',
      tokenWorkspaceIds: [workspaceA],
    },
    actorRef: { kind: 'integration', id: delegatedTokenId, responsibleUserId: aliceId },
  };
  const workerCaller: ActionAuthorityCaller = {
    kind: 'worker',
    actorRef: { kind: 'agent', id: 'worker-analyst', responsibleUserId: aliceId },
    starterUserId: aliceId,
    agentId: 'worker-analyst',
    processId: `proc:${turnId}`,
    workerGrantAllowed: true,
  };
  const scheduledCaller: ActionAuthorityCaller = {
    kind: 'scheduled',
    actorRef: { kind: 'automation', id: allocateEntityId('auto'), responsibleUserId: aliceId },
    starterUserId: aliceId,
    agentId: 'worker-analyst',
    occurrenceId: 'occ-1',
    workerGrantAllowed: true,
  };
  const nonmemberCaller: ActionAuthorityCaller = {
    kind: 'nonmember',
    actorRef: { kind: 'user', id: outsiderId },
    shareId: 'share-1',
    audienceKind: 'named-user',
  };

  it('gives the exact same decision across direct, Worker, delegated and scheduled callers, distinguishes subject evidence, and denies nonmembers', async () => {
    const readTarget = makeTarget({ effect: 'read', actionId: 'issues.list' });
    const writeTarget = makeTarget({ effect: 'write' });
    const exceptionDoc: PolicyDocumentV1 = {
      schemaVersion: 1,
      statements: [makeWriteExceptionStatement()],
    };

    for (const caller of [directSession, delegatedCaller, workerCaller, scheduledCaller]) {
      const actorOpt =
        caller.kind === 'direct' || caller.kind === 'delegated' ? caller.actor : undefined;
      // 1. Authorized reads default to allow (run).
      const readRes = await runInAuthority({ actor: actorOpt }, (owner) =>
        evaluateActionAuthority(owner, {
          caller,
          target: readTarget,
          operation: 'action.read',
          now,
        })
      );
      expect(readRes.decision, `${caller.kind} default read`).toBe('allow');
      expect(readRes.reasons[0]?.code).toBe('allowed_by_policy');
      expect(readRes.decisionEvidence.subject.callerKind).toBe(caller.kind);
      expect(readRes.decisionEvidence.subject.originalPersonId).toBe(aliceId);
      expect(readRes.decisionEvidence.subject.isNonmemberAudience).toBe(false);
      expect(readRes.decisionEvidence.subject.isWorker).toBe(
        caller.kind === 'worker' || caller.kind === 'scheduled'
      );

      // 2. Outside writes default to ask.
      const defaultWrite = await runInAuthority({ actor: actorOpt }, (owner) =>
        evaluateActionAuthority(owner, {
          caller,
          target: writeTarget,
          operation: 'action.execute',
          now,
        })
      );
      expect(defaultWrite.decision, `${caller.kind} default outside write`).toBe('ask');
      expect(defaultWrite.reasons[0]?.code).toBe('approval_required_default_outside_write');
      expect(defaultWrite.requiredApprover).toEqual({
        kind: 'responsible-person-or-admin',
        responsibleUserId: aliceId,
      });
      expect(defaultWrite.approvalRequirement?.defaultOutsideWrite).toBe(true);

      // 3. Exact Policy write exception turns outside write into allow across all four caller kinds.
      const allowedWrite = await runInAuthority(
        { actor: actorOpt, policy: exceptionDoc },
        (owner) =>
          evaluateActionAuthority(owner, {
            caller,
            target: writeTarget,
            operation: 'action.execute',
            now,
          })
      );
      expect(allowedWrite.decision, `${caller.kind} exact exception`).toBe('allow');
      expect(allowedWrite.reasons[0]?.code).toBe('allowed_by_write_exception');
      expect(allowedWrite.decisionEvidence.matchedExceptionStatementId).toBe('allow-jira-write');
      expect(allowedWrite.decisionEvidence.evaluatedRules?.entries).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ statementId: 'allow-jira-write', role: 'decided' }),
        ])
      );
    }

    // 4. Nonmember audience is always denied and distinguished in subject evidence.
    const nonmemberRes = await runInAuthority({}, (owner) =>
      evaluateActionAuthority(owner, {
        caller: nonmemberCaller,
        target: readTarget,
        operation: 'action.read',
        now,
      })
    );
    expect(nonmemberRes.decision).toBe('deny');
    expect(nonmemberRes.reasons[0]?.code).toBe('denied_nonmember_audience');
    expect(nonmemberRes.decisionEvidence.subject.isNonmemberAudience).toBe(true);
  });

  it('checks the actual principal, retained issuers and Worker grant again at use and disclosure (A-POL-23/104)', async () => {
    const read = makeTarget({ effect: 'read' });
    const removedIssuer = { ...workerCaller, issuerUserIds: [aliceId, outsiderId] };
    const mismatchedStarter = { ...workerCaller, starterUserId: bobId };
    const mismatchedActor = {
      ...delegatedCaller,
      actorRef: { kind: 'user' as const, id: aliceId },
    };
    const revokedWorker = { ...workerCaller, workerGrantAllowed: false };
    for (const caller of [removedIssuer, mismatchedStarter, mismatchedActor, revokedWorker]) {
      await runInAuthority({ actor: 'actor' in caller ? caller.actor : undefined }, (owner) => {
        const use = evaluateActionAuthority(owner, {
          caller,
          target: read,
          operation: 'action.read',
          now,
        });
        expect.soft(use.decision).toBe('deny');
        const disclosure = evaluateDisclosureAuthority(owner, {
          caller,
          workspaceId: workspaceA,
          now,
        });
        expect.soft(disclosure.decision).toBe('deny');
      });
    }
  });

  it('returns unknown instead of guessing the authority of an unavailable exception author (A-POL-93)', async () => {
    const policy: PolicyDocumentV1 = {
      schemaVersion: 1,
      statements: [makeWriteExceptionStatement({ authorId: allocateEntityId('usr') })],
    };
    const result = await runInAuthority({ actor: directSession.actor, policy }, (owner) =>
      evaluateActionAuthority(owner, {
        caller: directSession,
        target: makeTarget(),
        operation: 'action.execute',
        now,
      })
    );
    expect(result.decision).toBe('unknown');
    expect(result.unknownReason).toBe('authority_snapshot_unavailable');
    expect(result.approvalRequirement).toBeNull();
  });

  it('allows reads to require approval via action.read require_approval Policy statement', async () => {
    const readApprovalPolicy: PolicyDocumentV1 = {
      schemaVersion: 1,
      statements: [
        makeConditionStatement({
          id: 'approve-reads',
          effect: 'require_approval',
          action: 'action.read',
          subjects: [{ kind: 'human', id: aliceId }],
          resource: {
            kind: 'action',
            sourceId: 'jira',
            sourceKind: 'mcp',
            sourceScope: 'server',
            workspaceId: workspaceA,
            memberName: 'issues.list',
          },
        }),
      ],
    };
    const readTarget = makeTarget({ effect: 'read', actionId: 'issues.list' });
    const res = await runInAuthority(
      { actor: directSession.actor, policy: readApprovalPolicy },
      (owner) =>
        evaluateActionAuthority(owner, {
          caller: directSession,
          target: readTarget,
          operation: 'action.read',
          now,
        })
    );
    expect(res.decision).toBe('ask');
    expect(res.reasons[0]?.code).toBe('approval_required_by_policy_condition');
    expect(res.reasons[0]?.statementId).toBe('approve-reads');
    expect(res.approvalRequirement?.defaultOutsideWrite).toBe(false);
    expect(res.approvalRequirement?.conditions).toHaveLength(1);
  });

  it('requires the original live session at approval use and disclosure (A-IDN-22)', async () => {
    for (const [sessionId, expiresAt, expected] of [
      ['', Date.parse(future), 'deny'],
      ['different', Date.parse(future), 'unknown'],
      ['sess-1', now.getTime(), 'deny'],
    ] as const) {
      const caller: ActionAuthorityCaller = {
        ...directSession,
        actor: { kind: 'session', userId: aliceId, sessionId },
      };
      await runInAuthority(
        { actor: directSession.actor, aliceSessionExpiresAt: expiresAt },
        (owner) => {
          const action = evaluateActionAuthority(owner, {
            caller,
            operation: 'action.execute',
            target: makeTarget(),
            now,
          });
          expect(action.decision).toBe(expected);
          expect(
            evaluateDisclosureAuthority(owner, { caller, workspaceId: workspaceA, now }).decision
          ).toBe(expected);
        }
      );
    }
  });

  it('keeps stable member restrictions across rebinding, version, class, discovery and author loss (A-POL-93/104)', async () => {
    const resource = {
      kind: 'action',
      workspaceId: workspaceA,
      sourceKind: 'mcp',
      sourceScope: 'server',
      sourceId: 'jira',
      memberName: 'issues_create',
    } as const;
    const statement = makeConditionStatement({
      id: 'stable',
      effect: 'prohibit',
      action: 'action.execute',
      subjects: [{ kind: 'group', id: 'operators' }],
      resource,
    });
    const policy: PolicyDocumentV1 = {
      schemaVersion: 1,
      groups: [{ id: 'operators', members: [aliceId] }],
      statements: [statement],
    };
    const evaluate = (
      overrides: Partial<ActionAuthorityTarget>,
      operation:
        | 'action.discover'
        | 'action.describe'
        | 'action.read'
        | 'action.execute' = 'action.read',
      caller: ActionAuthorityCaller = directSession
    ) =>
      runInAuthority({ actor: directSession.actor, policy, adminActive: false }, (owner) =>
        evaluateActionAuthority(owner, {
          caller,
          target: makeTarget({
            effect: operation === 'action.execute' ? 'write' : 'read',
            ...overrides,
          }),
          operation,
          now,
        })
      );
    for (const operation of [
      'action.execute',
      'action.read',
      'action.discover',
      'action.describe',
    ] as const) {
      const result = await evaluate(
        {
          connectionId: `sha256:${'d'.repeat(64)}`,
          connectionRevision: 4,
          actionVersion: `sha256:${'e'.repeat(64)}`,
        },
        operation
      );
      expect(result.decision).toBe('deny');
      expect(result.decisionEvidence.matchedConditionIds).toContain('stable');
    }
    for (const other of [
      { actionId: 'issues_list' },
      { sourceScope: 'workspace' },
      { sourceId: 'other' },
      { origin: 'connector' },
    ] as const) {
      expect((await evaluate(other)).decision).toBe('allow');
    }
    for (const broken of [
      { sourceId: '' },
      { sourceScope: undefined },
      { actionVersion: 'old' },
      { connectionId: 'local-name' },
    ]) {
      expect((await evaluate(broken)).decision).toBe('unknown');
    }
    expect(selectActionRestrictions(validatePolicyDocument(policy), now.getTime())).toEqual([
      {
        statementId: 'stable',
        effect: 'prohibit',
        workspaceId: workspaceA,
        resourceKind: 'action',
        sourceKind: 'mcp',
        sourceId: 'jira',
        sourceScope: { kind: 'server' },
        memberName: 'issues_create',
      },
    ]);
    policy.statements = [
      makeConditionStatement({
        id: 'whole',
        effect: 'require_approval',
        action: 'action.read',
        subjects: [{ kind: 'agent', id: 'worker-analyst' }],
        resource: { ...resource, memberName: null },
      }),
    ];
    expect((await evaluate({ actionId: 'future' })).decision).toBe('allow');
    for (const caller of [workerCaller, scheduledCaller])
      expect((await evaluate({ actionId: 'future' }, 'action.read', caller)).decision).toBe('ask');
    expect(selectActionRestrictions(validatePolicyDocument(policy), now.getTime())).toMatchObject([
      { resourceKind: 'source', memberName: null },
    ]);
  });

  it('selects exact App restrictions for the admitted agent, starter and issuer at each check (A-POL-39/118/119)', async () => {
    const app = { appId: 'jira', actionId: 'issues_create', workerAgentId: 'worker-analyst' };
    const worker = {
      kind: 'worker',
      actor: { kind: 'user', id: aliceId },
      lineage: {
        workspaceId: workspaceA,
        threadId,
        turnId,
        launchId: 'launch',
        packageSnapshotId: 'snapshot',
      },
      requestId: 'review',
      bindings: { workspaceId: workspaceA, threadId, turnId, requestId: 'review' },
    } as const;
    const principal = (
      id: string,
      kind: 'agent' | 'human',
      subject: string,
      memberName: string | null
    ) =>
      makeConditionStatement({
        id,
        effect: id === 'issuer' ? 'require_approval' : 'prohibit',
        action: 'action.read',
        subjects: [{ kind, id: subject }],
        resource: {
          kind: 'action',
          workspaceId: workspaceA,
          sourceKind: 'app',
          sourceId: app.appId,
          memberName,
        },
      });
    const policy: PolicyDocumentV1 = {
      schemaVersion: 1,
      statements: [
        principal('agent', 'agent', app.workerAgentId, app.actionId),
        principal('starter', 'human', aliceId, app.actionId),
        principal('issuer', 'human', bobId, null),
      ],
    };
    await runInAuthority({ policy, actor: directSession.actor }, (owner) => {
      const people = [aliceId, bobId];
      for (const action of ['action.read', 'action.execute'] as const) {
        const select = (target: typeof app, represented = people) =>
          actionConditionsWithDigests(owner, worker, workspaceA, action, represented, target)
            .map((x) => x.condition.id)
            .sort();
        expect.soft(select(app)).toEqual(['agent', 'issuer', 'starter']);
        expect.soft(select({ ...app, actionId: 'issues_list' })).toEqual(['issuer']);
        expect.soft(select({ ...app, appId: 'other' })).toEqual([]);
        expect.soft(select({ ...app, workerAgentId: 'another' }, [aliceId])).toEqual(['starter']);
        expect.soft(select(app, [aliceId])).toEqual(['agent', 'starter']);
        expect.soft(() => select(app, [])).toThrow();
        expect.soft(() => select({ ...app, workerAgentId: '' })).toThrow();
        const human = actionConditionsWithDigests(
          owner,
          { kind: 'public', actor: directSession.actor },
          workspaceA,
          action,
          undefined,
          app
        );
        expect.soft(human.map((x) => x.condition.id)).toEqual(['starter']);
      }
    });
    await runInAuthority({ policy: { schemaVersion: 1, statements: [] } }, (owner) => {
      expect(
        actionConditionsWithDigests(
          owner,
          worker,
          workspaceA,
          'action.execute',
          [aliceId, bobId],
          app
        )
      ).toEqual([]);
    });
  });

  it('preserves unscoped MCP restrictions, exact App names and Workspace switch facts (A-POL-23/104)', async () => {
    const rule = makeConditionStatement({
      id: 'tool',
      effect: 'prohibit',
      action: 'action.read',
      subjects: [{ kind: 'human', id: aliceId }],
    });
    if (rule.kind !== 'permission') throw new Error('Expected permission fixture.');
    const tool = {
      ...rule,
      scope: {
        ...rule.scope,
        actions: ['tool.use'],
        resources: [
          {
            kind: 'mcp-tool' as const,
            workspaceId: workspaceA,
            serverId: 'jira',
            toolName: 'issues.*',
          },
        ],
      },
    };
    const policy: PolicyDocumentV1 = {
      schemaVersion: 1,
      statements: [
        tool,
        makeConditionStatement({
          id: 'app',
          effect: 'prohibit',
          action: 'action.read',
          subjects: rule.scope.subjects,
          resource: {
            kind: 'action',
            workspaceId: workspaceA,
            sourceKind: 'app',
            sourceId: 'jira',
            memberName: 'issues_create',
          },
        }),
      ],
    };
    const check = (target: Partial<ActionAuthorityTarget>) =>
      runInAuthority({ actor: directSession.actor, policy }, (owner) =>
        evaluateActionAuthority(owner, {
          caller: directSession,
          target: makeTarget({ effect: 'read', ...target }),
          operation: 'action.read',
          now,
        })
      );
    for (const sourceScope of ['server', 'workspace'] as const) {
      expect((await check({ sourceScope, actionId: 'issues.*' })).decision).toBe('deny');
      expect((await check({ sourceScope, actionId: 'issues.list' })).decision).toBe('allow');
    }
    expect((await check({ origin: 'light-app', sourceScope: undefined })).decision).toBe('deny');
    expect(
      (await check({ origin: 'light-app', sourceScope: undefined, sourceId: 'other' })).decision
    ).toBe('allow');
    expect((await check({ origin: 'light-app' })).decision).toBe('unknown');
    const facts = selectActionRestrictions(
      validatePolicyDocument({
        ...policy,
        statements: [...policy.statements, { ...rule, id: 'workspace' }],
      }),
      now.getTime()
    );
    expect(facts.filter((f) => f.statementId === 'tool').map((f) => f.sourceScope)).toEqual([
      { kind: 'server' },
      { kind: 'workspace', workspaceId: workspaceA },
    ]);
    expect(facts).toContainEqual(
      expect.objectContaining({ resourceKind: 'workspace', workspaceOperation: 'action.read' })
    );
  });

  it('rejects partial use, mixed resources, unstable prohibitions and broad allowances (A-POL-23)', () => {
    const resource: PolicyActionResourceV1 = {
      kind: 'action',
      workspaceId: workspaceA,
      sourceKind: 'connector',
      sourceScope: 'workspace',
      sourceId: 'crm',
      memberName: null,
    };
    const rule = makeConditionStatement({
      id: 'restriction',
      effect: 'prohibit',
      action: 'action.execute',
      subjects: [{ kind: 'human', id: aliceId }],
      resource,
    });
    if (rule.kind !== 'permission') throw new Error('Expected permission fixture.');
    const check = (statement: typeof rule) =>
      checkPolicyDocument({ schemaVersion: 1, statements: [statement] });
    expect(check(rule)).not.toBeInstanceOf(Error);
    for (const actions of [
      ['action.read'],
      ['action.execute'],
      ['action.read', 'action.read'],
      ['action.execute', 'action.read', 'tool.use'],
    ]) {
      expect(check({ ...rule, scope: { ...rule.scope, actions } })).toBeInstanceOf(Error);
    }
    expect(check({ ...rule, effect: 'allow' })).toBeInstanceOf(Error);
    expect(
      check({ ...rule, scope: { ...rule.scope, resources: [externalResource()] } })
    ).toBeInstanceOf(Error);
    expect(
      check({
        ...rule,
        scope: {
          ...rule.scope,
          resources: [resource, { kind: 'container', container: workspaceAnchor(workspaceA) }],
        },
      })
    ).toBeInstanceOf(Error);
    expect(
      check({
        ...rule,
        scope: { ...rule.scope, resources: [{ ...resource, workspaceId: workspaceB }] },
      })
    ).toBeInstanceOf(Error);
  });

  it('varies every exception dimension independently and proves only exact match skips the default write question', async () => {
    const exactPolicy: PolicyDocumentV1 = {
      schemaVersion: 1,
      statements: [makeWriteExceptionStatement()],
    };
    const evalWrite = async (
      target: ActionAuthorityTarget,
      opts: Parameters<typeof runInAuthority>[0] = {},
      caller: ActionAuthorityCaller = directSession
    ) =>
      await runInAuthority(
        {
          actor: caller.kind === 'direct' || caller.kind === 'delegated' ? caller.actor : undefined,
          policy: exactPolicy,
          ...opts,
        },
        (owner) =>
          evaluateActionAuthority(owner, { caller, target, operation: 'action.execute', now })
      );

    // Control: exact match allows.
    expect((await evalWrite(makeTarget())).decision).toBe('allow');

    // Vary 1: different person (Bob is an active member, not named by exception) -> ask.
    const bobCaller: ActionAuthorityCaller = {
      kind: 'direct',
      actor: { kind: 'session', userId: bobId, sessionId: 'sess-bob' },
      actorRef: { kind: 'user', id: bobId },
    };
    expect((await evalWrite(makeTarget(), {}, bobCaller)).decision).toBe('ask');

    // Two people stand behind one call: the exception must name both of them.
    const bothCaller: ActionAuthorityCaller = {
      kind: 'worker',
      actorRef: { kind: 'agent', id: 'worker-analyst', responsibleUserId: aliceId },
      starterUserId: aliceId,
      issuerUserIds: [aliceId, bobId],
      agentId: 'worker-analyst',
      processId: 'proc:two-people',
      workerGrantAllowed: true,
    };
    const named = (...ids: string[]): PolicyDocumentV1 => ({
      schemaVersion: 1,
      statements: [
        makeWriteExceptionStatement({ subjects: ids.map((id) => ({ kind: 'human', id })) }),
      ],
    });
    for (const [policy, decision] of [
      [named(aliceId), 'ask'],
      [named(bobId), 'ask'],
      [named(aliceId, bobId), 'allow'],
    ] as const)
      expect((await evalWrite(makeTarget(), { policy }, bothCaller)).decision).toBe(decision);

    // Vary 2: different Action origin (mcp vs connector) -> ask.
    expect((await evalWrite(makeTarget({ origin: 'connector' }))).decision).toBe('ask');

    // Vary 3: different Connection -> ask.
    expect(
      (await evalWrite(makeTarget({ connectionId: `sha256:${'d'.repeat(64)}` }))).decision
    ).toBe('ask');

    // Vary 4: different Action ID -> ask.
    expect((await evalWrite(makeTarget({ actionId: 'issues.delete' }))).decision).toBe('ask');

    // Vary 5: different Action version -> ask.
    expect(
      (
        await evalWrite(
          makeTarget({
            actionVersion:
              'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          })
        )
      ).decision
    ).toBe('ask');

    // Vary 6: expired exception notAfter -> ask.
    expect(
      (
        await evalWrite(makeTarget(), {
          policy: {
            schemaVersion: 1,
            statements: [makeWriteExceptionStatement({ notAfter: past })],
          },
        })
      ).decision
    ).toBe('ask');

    // Vary 7: statement author lost Server admin authority (A-POL-93) -> ask.
    expect((await evalWrite(makeTarget(), { adminActive: false })).decision).toBe('ask');

    // Vary 8: invalid exception shapes (group subject, wildcard, Workspace container, action.read allow) are refused at validation.
    expect(
      checkPolicyDocument({
        schemaVersion: 1,
        groups: [{ id: 'devs', members: [aliceId] }],
        statements: [makeWriteExceptionStatement({ subjects: [{ kind: 'group', id: 'devs' }] })],
      })
    ).toBeInstanceOf(Error);
    expect(
      checkPolicyDocument({
        schemaVersion: 1,
        statements: [
          makeWriteExceptionStatement({ resource: externalResource({ actionVersion: '*' }) }),
        ],
      })
    ).toBeInstanceOf(Error);
    expect(
      checkPolicyDocument({
        schemaVersion: 1,
        statements: [
          {
            ...makeWriteExceptionStatement(),
            scope: {
              subjects: [{ kind: 'human', id: aliceId }],
              actions: ['action.execute'],
              resources: [{ kind: 'container', container: workspaceAnchor(workspaceA) }],
            },
          },
        ],
      })
    ).toBeInstanceOf(Error);
  });

  it('keeps stronger restrictions, ordinary rights, loss of access, Worker grant, and disclosure checks strictly independent of any write exception', async () => {
    const exception = makeWriteExceptionStatement();

    // 1. Explicit require_approval beats write exception -> ask.
    const withApproval = await runInAuthority(
      {
        actor: directSession.actor,
        policy: {
          schemaVersion: 1,
          statements: [
            exception,
            makeConditionStatement({
              id: 'still-require-approval',
              effect: 'require_approval',
              action: 'action.execute',
              subjects: [{ kind: 'human', id: aliceId }],
            }),
          ],
        },
      },
      (owner) =>
        evaluateActionAuthority(owner, {
          caller: directSession,
          target: makeTarget(),
          operation: 'action.execute',
          now,
        })
    );
    expect(withApproval.decision).toBe('ask');
    expect(withApproval.reasons[0]?.code).toBe('approval_required_by_policy_condition');

    // 2. Explicit prohibition beats BOTH write exception and require_approval -> deny.
    const withProhibit = await runInAuthority(
      {
        actor: directSession.actor,
        policy: {
          schemaVersion: 1,
          statements: [
            exception,
            makeConditionStatement({
              id: 'hard-prohibit',
              effect: 'prohibit',
              action: 'action.execute',
              subjects: [{ kind: 'human', id: aliceId }],
              resource: {
                kind: 'action',
                sourceId: 'jira',
                sourceKind: 'mcp',
                sourceScope: 'server',
                workspaceId: workspaceA,
                memberName: 'issues_create',
              },
            }),
          ],
        },
      },
      (owner) =>
        evaluateActionAuthority(owner, {
          caller: directSession,
          target: makeTarget(),
          operation: 'action.execute',
          now,
        })
    );
    expect(withProhibit.decision).toBe('deny');
    expect(withProhibit.reasons[0]?.code).toBe('denied_by_policy_prohibition');

    // 3. Member removed between selection and contact -> deny even with write exception.
    const removedMember = await runInAuthority(
      {
        actor: directSession.actor,
        policy: { schemaVersion: 1, statements: [exception] },
        aliceMember: false,
      },
      (owner) =>
        evaluateActionAuthority(owner, {
          caller: directSession,
          target: makeTarget(),
          operation: 'action.execute',
          now,
        })
    );
    expect(removedMember.decision).toBe('deny');
    expect(removedMember.reasons[0]?.code).toBe('denied_ordinary_rights');

    // 4. Read-only token cannot write even with write exception -> deny.
    const readonlyCaller: ActionAuthorityCaller = {
      kind: 'direct',
      actor: {
        kind: 'token',
        userId: aliceId,
        tokenId: readonlyTokenId,
        tokenScope: 'workspace-readonly',
        tokenWorkspaceIds: [workspaceA],
      },
      actorRef: { kind: 'user', id: aliceId },
    };
    const readonlyRes = await runInAuthority(
      { actor: readonlyCaller.actor, policy: { schemaVersion: 1, statements: [exception] } },
      (owner) =>
        evaluateActionAuthority(owner, {
          caller: readonlyCaller,
          target: makeTarget(),
          operation: 'action.execute',
          now,
        })
    );
    expect(readonlyRes.decision).toBe('deny');

    // 5. Missing Worker grant denies Worker even when starter has an active write exception -> deny.
    const noWorkerGrant = await runInAuthority(
      { policy: { schemaVersion: 1, statements: [exception] } },
      (owner) =>
        evaluateActionAuthority(owner, {
          caller: { ...workerCaller, workerGrantAllowed: false },
          target: makeTarget(),
          operation: 'action.execute',
          now,
        })
    );
    expect(noWorkerGrant.decision).toBe('deny');
    expect(noWorkerGrant.reasons[0]?.code).toBe('denied_worker_grant');

    // 6. Revocation before disclosure denies disclosure even after an effect already settled.
    const thread: import('zod').infer<typeof ThreadSchema> = {
      id: threadId,
      owner: { kind: 'workspace', workspaceId: workspaceA },
      name: 'Team',
      preview: 'Team thread',
      status: 'active',
      entryPath: 'conversation',
      visibility: 'workspace',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };
    const emptyWorkspacePolicy: PolicyDocumentV1 = { schemaVersion: 1, statements: [] };
    const disclosedBefore = await runInAuthority({ actor: directSession.actor }, (owner) =>
      evaluateDisclosureAuthority(owner, {
        caller: directSession,
        workspaceId: workspaceA,
        thread,
        workspacePolicy: emptyWorkspacePolicy,
        now,
      })
    );
    expect(disclosedBefore.decision).toBe('allow');
    const disclosedAfterRevoke = await runInAuthority(
      { actor: directSession.actor, aliceMember: false },
      (owner) =>
        evaluateDisclosureAuthority(owner, {
          caller: directSession,
          workspaceId: workspaceA,
          thread,
          workspacePolicy: emptyWorkspacePolicy,
          now,
        })
    );
    expect(disclosedAfterRevoke.decision).toBe('deny');
    expect(disclosedAfterRevoke.reason).toBe('workspace_disclosure_denied');

    // 7. Missing authority or unadmitted Policy snapshot fails closed as typed unknown.
    const missingPolicy = await runInAuthority(
      {
        actor: directSession.actor,
        bindPolicySnapshot: false,
        policy: { schemaVersion: 1, statements: [exception] },
      },
      (owner) =>
        evaluateActionAuthority(owner, {
          caller: directSession,
          target: makeTarget(),
          operation: 'action.execute',
          now,
        })
    );
    expect(missingPolicy.decision).toBe('unknown');
    expect(missingPolicy.unknownReason).toBe('policy_admission_unavailable');

    const missingAuthority = await runInAuthority(
      { actor: directSession.actor, bindAuthoritySnapshot: false },
      (owner) =>
        evaluateActionAuthority(owner, {
          caller: directSession,
          target: makeTarget(),
          operation: 'action.execute',
          now,
        })
    );
    expect(missingAuthority.decision).toBe('unknown');
    expect(missingAuthority.unknownReason).toBe('authority_snapshot_unavailable');
  });

  it('enforces A-POL-75 per-side Thread disclosure: denies an administrator outside named restricted members, handles different sides, ancestor boundaries, unreadable side Policy, and mid-request revocation', async () => {
    const restrictedThreadId = allocateEntityId('th');
    const childThreadId = allocateEntityId('th');
    const wsOwner = { kind: 'workspace' as const, workspaceId: workspaceA };
    const threadRecord: ReturnType<typeof ThreadSchema.parse> = {
      id: restrictedThreadId,
      owner: wsOwner,
      name: 'Confidential Board Thread',
      preview: 'Board summary',
      status: 'active',
      entryPath: 'conversation',
      visibility: 'workspace',
      createdAt: past,
      updatedAt: past,
    };
    const childRecord: ReturnType<typeof ThreadSchema.parse> = {
      ...threadRecord,
      id: childThreadId,
      name: 'Child of Restricted Thread',
      parentThreadId: restrictedThreadId,
    };
    const getThread = (_wsId: string, id: string) =>
      id === restrictedThreadId ? threadRecord : childRecord;

    const unrestrictedPolicy: PolicyDocumentV1 = { schemaVersion: 1, statements: [] };
    const restrictedToAlicePolicy: PolicyDocumentV1 = {
      schemaVersion: 1,
      statements: [
        {
          id: 'mb-board',
          kind: 'managed-boundary',
          state: 'active',
          author: { kind: 'human', id: adminId },
          authority: { kind: 'human', userId: adminId },
          authoredAt: past,
          lifetime: { anchor: workspaceAnchor(workspaceA) },
          scope: {
            subjects: [],
            actions: [],
            resources: [
              {
                kind: 'container',
                container: { owner: wsOwner, kind: 'thread', id: restrictedThreadId },
              },
            ],
          },
        },
        {
          id: 'allow-alice-board',
          kind: 'permission',
          state: 'active',
          effect: 'allow',
          grant: { kind: 'ordinary' },
          author: { kind: 'human', id: adminId },
          authority: { kind: 'human', userId: adminId },
          authoredAt: past,
          lifetime: { anchor: workspaceAnchor(workspaceA) },
          scope: {
            subjects: [{ kind: 'human', id: aliceId }],
            actions: ['thread.read'],
            resources: [
              {
                kind: 'container',
                container: { owner: wsOwner, kind: 'thread', id: restrictedThreadId },
              },
            ],
          },
        },
      ],
    };

    const adminSessionCaller: ActionAuthorityCaller = {
      kind: 'direct',
      actor: { kind: 'session', userId: adminId, sessionId: 'sess-admin', adminTokenId },
      actorRef: { kind: 'user', id: adminId },
    };

    // 1. Worker-safe predicate: administrator outside named members is denied on visibility:'workspace' restricted Thread (A-POL-75).
    expect(
      evaluateThreadVisibility({
        thread: threadRecord,
        workspaceId: workspaceA,
        userId: adminId,
        administratorEligible: true,
        policy: restrictedToAlicePolicy,
        operation: 'thread.read',
        getThread,
      })
    ).toBe(false);

    // Ancestor restriction also denies the administrator on child Thread.
    expect(
      evaluateThreadVisibility({
        thread: childRecord,
        workspaceId: workspaceA,
        userId: adminId,
        administratorEligible: true,
        policy: restrictedToAlicePolicy,
        operation: 'thread.read',
        getThread,
      })
    ).toBe(false);

    // Named member Alice is permitted on the restricted Thread and its child.
    expect(
      evaluateThreadVisibility({
        thread: threadRecord,
        workspaceId: workspaceA,
        userId: aliceId,
        administratorEligible: false,
        policy: restrictedToAlicePolicy,
        operation: 'thread.read',
        getThread,
      })
    ).toBe(true);

    // 2. Per-side difference: backup side unrestricted -> admin allowed; live side restricted -> admin denied.
    const backupSideDecision = await runInAuthority({ actor: adminSessionCaller.actor }, (owner) =>
      evaluateDisclosureAuthority(owner, {
        caller: adminSessionCaller,
        workspaceId: workspaceA,
        thread: threadRecord,
        workspacePolicy: unrestrictedPolicy,
        workspacePolicyReadable: true,
        getThread,
        now,
      })
    );
    expect(backupSideDecision).toEqual({ decision: 'allow', reason: 'disclosure_allowed' });

    const liveSideDecision = await runInAuthority({ actor: adminSessionCaller.actor }, (owner) =>
      evaluateDisclosureAuthority(owner, {
        caller: adminSessionCaller,
        workspaceId: workspaceA,
        thread: threadRecord,
        workspacePolicy: restrictedToAlicePolicy,
        workspacePolicyReadable: true,
        getThread,
        now,
      })
    );
    expect(liveSideDecision).toEqual({ decision: 'deny', reason: 'thread_audience_denied' });

    // Named member Alice is allowed on the restricted live side.
    const aliceLiveDecision = await runInAuthority({ actor: directSession.actor }, (owner) =>
      evaluateDisclosureAuthority(owner, {
        caller: directSession,
        workspaceId: workspaceA,
        thread: threadRecord,
        workspacePolicy: restrictedToAlicePolicy,
        workspacePolicyReadable: true,
        getThread,
        now,
      })
    );
    expect(aliceLiveDecision).toEqual({ decision: 'allow', reason: 'disclosure_allowed' });

    // 3. Confirmed absence of Workspace Policy (`{ schemaVersion: 1, statements: [] }` with
    //    readable=true) allows an unrestricted workspace Thread; both omitted (`undefined`) Policy
    //    and explicit unreadable Policy (`readable=false`, even with an empty fallback document)
    //    fail closed and withhold Thread identity/title.
    expect(
      evaluateThreadVisibility({
        thread: threadRecord,
        workspaceId: workspaceA,
        userId: adminId,
        administratorEligible: true,
        policy: unrestrictedPolicy,
        policyReadable: true,
        operation: 'thread.read',
        getThread,
      })
    ).toBe(true);

    const confirmedAbsentPolicyDecision = await runInAuthority(
      { actor: adminSessionCaller.actor },
      (owner) =>
        evaluateDisclosureAuthority(owner, {
          caller: adminSessionCaller,
          workspaceId: workspaceA,
          thread: threadRecord,
          workspacePolicy: unrestrictedPolicy,
          workspacePolicyReadable: true,
          getThread,
          now,
        })
    );
    expect(confirmedAbsentPolicyDecision).toEqual({
      decision: 'allow',
      reason: 'disclosure_allowed',
    });

    // Omitted Policy (`undefined`) fails closed even when policyReadable is not explicitly set false.
    expect(
      evaluateThreadVisibility({
        thread: threadRecord,
        workspaceId: workspaceA,
        userId: adminId,
        administratorEligible: true,
        policy: undefined,
        operation: 'thread.read',
        getThread,
      })
    ).toBe(false);

    // Explicit unreadable flag fails closed even if caller passes an empty fallback document.
    expect(
      evaluateThreadVisibility({
        thread: threadRecord,
        workspaceId: workspaceA,
        userId: adminId,
        administratorEligible: true,
        policy: unrestrictedPolicy,
        policyReadable: false,
        operation: 'thread.read',
        getThread,
      })
    ).toBe(false);

    const unreadableSideDecision = await runInAuthority(
      { actor: adminSessionCaller.actor },
      (owner) =>
        evaluateDisclosureAuthority(owner, {
          caller: adminSessionCaller,
          workspaceId: workspaceA,
          thread: threadRecord,
          workspacePolicy: unrestrictedPolicy,
          workspacePolicyReadable: false,
          getThread,
          now,
        })
    );
    expect(unreadableSideDecision).toEqual({
      decision: 'deny',
      reason: 'thread_policy_unreadable',
    });

    // 4. Revocation of administrator credential mid-request (before final return) yields denial even on unrestricted backup side.
    const revokedAdminDecision = await runInAuthority(
      { actor: adminSessionCaller.actor, adminActive: false },
      (owner) =>
        evaluateDisclosureAuthority(owner, {
          caller: adminSessionCaller,
          workspaceId: workspaceA,
          thread: threadRecord,
          workspacePolicy: unrestrictedPolicy,
          workspacePolicyReadable: true,
          getThread,
          now,
        })
    );
    expect(revokedAdminDecision).toEqual({
      decision: 'deny',
      reason: 'workspace_disclosure_denied',
    });
  });
});
