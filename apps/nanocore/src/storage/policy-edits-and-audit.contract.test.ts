import {
  allocateEntityId,
  type PolicyDocumentV1,
  type PolicyExternalActionResourceV1,
} from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { afterEach, describe, expect, it } from 'vitest';
import { listServerAuditEvents } from '../audit-events.js';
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
  evaluateActionAuthority,
} from '../policy/action-conditions.js';
import { compileServerPolicy, runWithAdmittedPolicySnapshot } from '../policy/admitted-document.js';
import { preparePolicyConfiguration, recordPolicyWriteDecision } from '../policy/configuration.js';
import { policyWritesInTx } from '../policy/permission-decisions.js';
import { EMPTY_POLICY_DOCUMENT, validatePolicyDocument } from '../policy/statements.js';
import { controlStoreFor } from './control-store.js';
import { CORE_CALLER } from './storage-caller.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';

const NOW_ISO = '2026-12-27T12:00:00.000Z';
const NOW = new Date(NOW_ISO);
const FUTURE = '2027-01-01T00:00:00.000Z';
const PAST = '2026-12-01T00:00:00.000Z';

let fixture: StorageFixture | null = null;
afterEach(async () => {
  if (fixture) {
    await fixture.close();
    fixture = null;
  }
});

function externalResource(
  workspaceId: string,
  overrides: Partial<PolicyExternalActionResourceV1> = {}
): PolicyExternalActionResourceV1 {
  return {
    kind: 'external-action',
    workspaceId,
    actionOrigin: 'connector',
    connectionId: `sha256:${'c'.repeat(64)}`,
    actionId: 'contact_update',
    actionVersion: `sha256:${'a'.repeat(64)}`,
    ...overrides,
  };
}

function makeTarget(
  workspaceId: string,
  overrides: Partial<ActionAuthorityTarget> = {}
): ActionAuthorityTarget {
  return {
    workspaceId,
    origin: 'connector',
    sourceId: 'crm',
    sourceScope: 'server',
    connectionId: `sha256:${'c'.repeat(64)}`,
    connectionRevision: 1,
    actionId: 'contact_update',
    actionVersion: `sha256:${'a'.repeat(64)}`,
    effect: 'write',
    accountId: 'acct-crm-1',
    credentialVersion: 1,
    ...overrides,
  };
}

function makeToken(
  tokenId: string,
  ownerUserId: string,
  overrides: Partial<OpenKitAccessTokenRecord> = {}
): OpenKitAccessTokenRecord {
  return {
    tokenId,
    ownerUserId,
    issuerRef: { kind: 'user', id: ownerUserId },
    principalRef: null,
    runSubject: null,
    scope: 'workspace',
    workspaceIds: [],
    status: 'active',
    issuedAt: PAST,
    expiresAt: FUTURE,
    revokedAt: null,
    predecessorTokenId: null,
    rotatedGraceExpiresAt: null,
    lastUsedAt: null,
    lastUsedChannel: null,
    lastUsedSource: null,
    ...overrides,
  };
}

function makeFakeFiles(currentServerJson: { value: string }) {
  return {
    readFile: () => ({
      file: {
        id: 'server.jsonc',
        kind: 'server' as const,
        path: 'server.jsonc',
        revision: 'rev-1',
      },
      content: currentServerJson.value,
    }),
    validate: () => ({
      valid: true,
      plan: {
        warnings: [],
        requiresRestart: [],
        restartRequired: false,
        changes: [],
        effectiveConfig: {},
      },
    }),
  };
}

describe('Policy edits, bidirectional Audit, non-caching pending answers, and isolated credential revocation (A-POL-23/102-104/118, ENG-SPC-RULES-1227)', () => {
  it('applies Policy edits and records Audit in both directions (adding and removing outside-write exception and read approval)', async () => {
    const adminId = allocateEntityId('usr');
    const aliceId = allocateEntityId('usr');
    const adminTokenId = allocateEntityId('tok');
    const aliceTokenId = allocateEntityId('tok');
    fixture = createStorageFixture([adminId, aliceId]);
    const { dataRoot, workspaceId } = fixture;

    for (const [id, name] of [
      [adminId, 'Admin'],
      [aliceId, 'Alice'],
    ] as const) {
      fixture.core
        .prepare('INSERT INTO users (id, display_name, email, status) VALUES (?, ?, ?, ?)')
        .run(id, name, `${id}@example.test`, 'active');
    }

    const adminActor: Actor = {
      kind: 'session',
      userId: adminId,
      sessionId: 'sess-admin',
      adminTokenId,
    };
    const aliceActor: Actor = {
      kind: 'session',
      userId: aliceId,
      sessionId: 'sess-alice',
    };
    const aliceCaller: ActionAuthorityCaller = {
      kind: 'direct',
      actor: aliceActor,
      actorRef: { kind: 'user', id: aliceId },
    };

    const adminToken = makeToken(adminTokenId, adminId, {
      issuerRef: null,
      scope: 'server-admin',
      workspaceIds: [],
    });
    const aliceToken = makeToken(aliceTokenId, aliceId, {
      scope: 'workspace',
      workspaceIds: [workspaceId],
    });

    const buildAuthority = (actor: Actor): WorkspaceAuthorityCoreSnapshot => ({
      dataRoot,
      mode: 'workspace',
      targetWorkspaceId: workspaceId,
      workspacesComplete: true,
      actor,
      presentedSession:
        actor.kind === 'session'
          ? { userId: actor.userId, expiresAt: Date.parse(FUTURE) }
          : undefined,
      users: {
        [adminId]: {
          active: true,
          kind: 'human',
          ownedServerAdminTokens: [adminToken],
          defaultServerAdminTokenId: adminTokenId,
        },
        [aliceId]: {
          active: true,
          kind: 'human',
          ownedServerAdminTokens: [],
          defaultServerAdminTokenId: null,
        },
      },
      tokensById: {
        [adminTokenId]: adminToken,
        [aliceTokenId]: aliceToken,
      },
      workspaces: {
        [workspaceId]: {
          workspaceId,
          ownerUserId: adminId,
          status: 'active',
          lifecycleState: 'active',
          generation: 1,
          deleteAfter: 0,
          revision: 1,
        },
      },
    });

    const snapshots: WorkspaceMembershipSnapshot[] = [
      {
        dataRoot,
        workspaceId,
        generation: 1,
        members: [
          {
            workspace_id: workspaceId,
            user_id: adminId,
            status: 'active',
            invitation_id: null,
            joined_at: PAST,
            removed_at: null,
            revision: 1,
            created_at: PAST,
            updated_at: PAST,
          },
          {
            workspace_id: workspaceId,
            user_id: aliceId,
            status: 'active',
            invitation_id: null,
            joined_at: PAST,
            removed_at: null,
            revision: 1,
            created_at: PAST,
            updated_at: PAST,
          },
        ],
        invitations: [],
      },
    ];

    let currentPolicy: PolicyDocumentV1 = EMPTY_POLICY_DOCUMENT;
    let policyWrites = 1;
    const serverJson = {
      value: JSON.stringify({ schemaVersion: 1, policy: { mediation: currentPolicy } }, null, 2),
    };
    const files = makeFakeFiles(serverJson);

    const makeOwner = (doc: PolicyDocumentV1): ActionConditionOwner => {
      const compiled = compileServerPolicy(doc);
      return {
        dataRoot,
        runtimeConfig: {
          current: () =>
            ({
              openKitConfig: { policy: { mediation: doc } },
              compiledServerPolicy: compiled,
            }) as ReturnType<ActionConditionOwner['runtimeConfig']['current']>,
        },
      };
    };

    const runInPolicy = <T>(actor: Actor, fn: (owner: ActionConditionOwner) => Promise<T> | T) => {
      const compiled = compileServerPolicy(currentPolicy);
      const owner = makeOwner(currentPolicy);
      return runWithWorkspaceMembershipContext(
        dataRoot,
        workspaceId,
        async () => ({ authority: buildAuthority(actor), snapshots }),
        () =>
          runWithAdmittedPolicySnapshot(
            {
              dataRoot,
              admittedRevisions: new Set([policyDigest(currentPolicy)]),
              writes: policyWrites,
              serverPolicy: compiled,
              policyWriteEffect: currentPolicy.statements.length > 0 ? 'took-effect' : 'none',
            },
            () => fn(owner)
          )
      );
    };

    const writeTarget = makeTarget(workspaceId, { effect: 'write' });
    const readTarget = makeTarget(workspaceId, {
      actionId: 'contact_read',
      effect: 'read',
    });

    const store = controlStoreFor(fixture.core);
    const originalWrites = store.read(policyWritesInTx);
    // Baseline defaults before any Policy edit: outside write asks; authorized read allows.
    expect(
      (
        await runInPolicy(aliceActor, (owner) =>
          evaluateActionAuthority(owner, {
            caller: aliceCaller,
            target: writeTarget,
            operation: 'action.execute',
            now: NOW,
          })
        )
      ).decision
    ).toBe('ask');
    expect(
      (
        await runInPolicy(aliceActor, (owner) =>
          evaluateActionAuthority(owner, {
            caller: aliceCaller,
            target: readTarget,
            operation: 'action.read',
            now: NOW,
          })
        )
      ).decision
    ).toBe('allow');

    // Direction 1 (ADD): prepare and record Policy edit adding an exact write exception + read require_approval.
    const workspaceAnchor = {
      owner: { kind: 'workspace' as const, workspaceId },
      kind: 'workspace',
      id: workspaceId,
    };
    const addedPolicy: PolicyDocumentV1 = {
      schemaVersion: 1,
      statements: [
        {
          id: 'allow-crm-update',
          kind: 'permission',
          state: 'active',
          effect: 'allow',
          grant: { kind: 'ordinary' },
          author: { kind: 'human', id: adminId },
          authority: { kind: 'human', userId: adminId },
          authoredAt: NOW_ISO,
          lifetime: { anchor: workspaceAnchor },
          scope: {
            subjects: [{ kind: 'human', id: aliceId }],
            actions: ['action.execute'],
            resources: [externalResource(workspaceId)],
          },
        },
        {
          id: 'ask-crm-read',
          kind: 'permission',
          state: 'active',
          effect: 'require_approval',
          grant: { kind: 'ordinary' },
          author: { kind: 'human', id: adminId },
          authority: { kind: 'human', userId: adminId },
          authoredAt: NOW_ISO,
          lifetime: { anchor: workspaceAnchor },
          scope: {
            subjects: [{ kind: 'human', id: aliceId }],
            actions: ['action.read', 'action.execute'],
            resources: [
              {
                kind: 'action',
                workspaceId,
                sourceKind: 'connector',
                sourceScope: 'server',
                sourceId: 'crm',
                memberName: 'contact_read',
              },
            ],
          },
        },
      ],
    };

    const addDecision = await runInPolicy(adminActor, async (owner) => {
      const prepared = await preparePolicyConfiguration({
        request: {
          targetFamily: 'policy',
          targetId: 'server',
          expectedRevision: 'rev-1',
          changes: {
            proposed: addedPolicy,
            rationale: 'Allow Alice exact CRM update and gate CRM reads',
          },
        },
        actor: adminActor,
        mode: 'server',
        coreDb: owner,
        files: files as never,
        loadedPolicy: currentPolicy,
      });
      expect(prepared.policyProposal.validation).toBe('valid');
      expect(prepared.after.statements.map((s) => s.id)).toEqual(
        expect.arrayContaining(['allow-crm-update', 'ask-crm-read'])
      );
      const recorded = await recordPolicyWriteDecision({
        coreDb: owner,
        actor: adminActor,
        candidate: {
          artifactId: allocateEntityId('ar'),
          contentDigest: policyDigest(prepared.after),
        },
        proposal: prepared.policyProposal,
        requestId: 'req-add-policy',
        threadId: allocateEntityId('th'),
        turnId: allocateEntityId('tu'),
      });
      currentPolicy = prepared.after;
      serverJson.value = prepared.content;
      policyWrites += 1;
      return recorded;
    });
    expect(addDecision.decisionId).toMatch(/^pd_/);

    // After Direction 1: exact write is allowed by exception; read now asks.
    expect(store.read(policyWritesInTx)).toBe(originalWrites + 1);
    const afterAddWrite = await runInPolicy(aliceActor, (owner) =>
      evaluateActionAuthority(owner, {
        caller: aliceCaller,
        target: writeTarget,
        operation: 'action.execute',
        now: NOW,
      })
    );
    expect(afterAddWrite.decision).toBe('allow');
    expect(afterAddWrite.reasons[0]?.code).toBe('allowed_by_write_exception');

    const afterAddRead = await runInPolicy(aliceActor, (owner) =>
      evaluateActionAuthority(owner, {
        caller: aliceCaller,
        target: readTarget,
        operation: 'action.read',
        now: NOW,
      })
    );
    expect(afterAddRead.decision).toBe('ask');
    expect(afterAddRead.reasons[0]?.code).toBe('approval_required_by_policy_condition');

    // Direction 2 (REMOVE): remove both statements and verify reverse Audit + restored defaults.
    const removeDecision = await runInPolicy(adminActor, async (owner) => {
      const prepared = await preparePolicyConfiguration({
        request: {
          targetFamily: 'policy',
          targetId: 'server',
          expectedRevision: 'rev-1',
          changes: {
            proposed: EMPTY_POLICY_DOCUMENT,
            rationale: 'Remove CRM write exception and read gate',
          },
        },
        actor: adminActor,
        mode: 'server',
        coreDb: owner,
        files: files as never,
        loadedPolicy: currentPolicy,
      });
      expect(prepared.policyProposal.validation).toBe('valid');
      expect(prepared.after.statements.map((s) => s.id)).not.toContain('allow-crm-update');
      expect(prepared.after.statements.map((s) => s.id)).not.toContain('ask-crm-read');
      const recorded = await recordPolicyWriteDecision({
        coreDb: owner,
        actor: adminActor,
        candidate: {
          artifactId: allocateEntityId('ar'),
          contentDigest: policyDigest(prepared.after),
        },
        proposal: prepared.policyProposal,
        requestId: 'req-remove-policy',
        threadId: allocateEntityId('th'),
        turnId: allocateEntityId('tu'),
      });
      currentPolicy = prepared.after;
      serverJson.value = prepared.content;
      policyWrites += 1;
      return recorded;
    });
    expect(removeDecision.decisionId).not.toBe(addDecision.decisionId);
    expect(store.read(policyWritesInTx)).toBe(originalWrites + 2);

    // After Direction 2: defaults are restored cleanly.
    expect(
      (
        await runInPolicy(aliceActor, (owner) =>
          evaluateActionAuthority(owner, {
            caller: aliceCaller,
            target: writeTarget,
            operation: 'action.execute',
            now: NOW,
          })
        )
      ).decision
    ).toBe('ask');
    expect(
      (
        await runInPolicy(aliceActor, (owner) =>
          evaluateActionAuthority(owner, {
            caller: aliceCaller,
            target: readTarget,
            operation: 'action.read',
            now: NOW,
          })
        )
      ).decision
    ).toBe('allow');

    // Both forward and reverse Policy write decisions produced distinct Server Audit events.
    const audit = await listServerAuditEvents(dataRoot, CORE_CALLER);
    const policyAudits = audit.filter(
      (event) =>
        event.action === 'permission.decision' &&
        event.resource === 'permission:workspace.configure'
    );
    expect(policyAudits.length).toBeGreaterThanOrEqual(2);
  });

  it('never caches a pending answer across queued revocation or restart, and isolates revocation of one damaged/revoked Token', async () => {
    const adminId = allocateEntityId('usr');
    const aliceId = allocateEntityId('usr');
    const tokenDamagedId = allocateEntityId('tok');
    const tokenHealthyId = allocateEntityId('tok');
    fixture = createStorageFixture([adminId, aliceId]);
    const { dataRoot, workspaceId } = fixture;

    let tokenDamagedStatus: 'active' | 'revoked' = 'active';
    let aliceMemberStatus: 'active' | 'removed' = 'active';
    let policyWrites = 10;
    const target = makeTarget(workspaceId, { effect: 'write' });

    const runFreshRestartEval = (
      caller: Extract<ActionAuthorityCaller, { readonly actor: Actor }>,
      doc: PolicyDocumentV1 = EMPTY_POLICY_DOCUMENT
    ) => {
      const validated = validatePolicyDocument(doc);
      const compiled = compileServerPolicy(validated);
      const owner: ActionConditionOwner = {
        dataRoot,
        runtimeConfig: {
          current: () =>
            ({
              openKitConfig: { policy: { mediation: validated } },
              compiledServerPolicy: compiled,
            }) as ReturnType<ActionConditionOwner['runtimeConfig']['current']>,
        },
      };
      const authority: WorkspaceAuthorityCoreSnapshot = {
        dataRoot,
        mode: 'workspace',
        targetWorkspaceId: workspaceId,
        workspacesComplete: true,
        actor: caller.actor,
        users: {
          [adminId]: {
            active: true,
            kind: 'human',
            ownedServerAdminTokens: [],
            defaultServerAdminTokenId: null,
          },
          [aliceId]: {
            active: true,
            kind: 'human',
            ownedServerAdminTokens: [],
            defaultServerAdminTokenId: null,
          },
        },
        tokensById: {
          [tokenDamagedId]: makeToken(tokenDamagedId, aliceId, {
            workspaceIds: [workspaceId],
            status: tokenDamagedStatus,
            revokedAt: tokenDamagedStatus === 'revoked' ? NOW_ISO : null,
          }),
          [tokenHealthyId]: makeToken(tokenHealthyId, aliceId, {
            workspaceIds: [workspaceId],
            status: 'active',
          }),
        },
        workspaces: {
          [workspaceId]: {
            workspaceId,
            ownerUserId: adminId,
            status: 'active',
            lifecycleState: 'active',
            generation: 1,
            deleteAfter: 0,
            revision: 1,
          },
        },
      };
      const snapshots: WorkspaceMembershipSnapshot[] = [
        {
          dataRoot,
          workspaceId,
          generation: 1,
          members: [
            {
              workspace_id: workspaceId,
              user_id: adminId,
              status: 'active',
              invitation_id: null,
              joined_at: PAST,
              removed_at: null,
              revision: 1,
              created_at: PAST,
              updated_at: PAST,
            },
            {
              workspace_id: workspaceId,
              user_id: aliceId,
              status: aliceMemberStatus,
              invitation_id: null,
              joined_at: PAST,
              removed_at: aliceMemberStatus === 'removed' ? NOW_ISO : null,
              revision: aliceMemberStatus === 'removed' ? 2 : 1,
              created_at: PAST,
              updated_at: NOW_ISO,
            },
          ],
          invitations: [],
        },
      ];
      return runWithWorkspaceMembershipContext(
        dataRoot,
        workspaceId,
        async () => ({ authority, snapshots }),
        () =>
          runWithAdmittedPolicySnapshot(
            {
              dataRoot,
              admittedRevisions: new Set([policyDigest(validated)]),
              writes: policyWrites,
              serverPolicy: compiled,
              policyWriteEffect: validated.statements.length > 0 ? 'took-effect' : 'none',
            },
            () =>
              evaluateActionAuthority(owner, {
                caller,
                target,
                operation: 'action.execute',
                now: NOW,
              })
          )
      );
    };

    const damagedCaller: Extract<ActionAuthorityCaller, { readonly actor: Actor }> = {
      kind: 'delegated',
      actor: {
        kind: 'token',
        userId: aliceId,
        tokenId: tokenDamagedId,
        tokenScope: 'workspace',
        tokenWorkspaceIds: [workspaceId],
      },
      actorRef: { kind: 'user', id: aliceId },
    };
    const healthyCaller: Extract<ActionAuthorityCaller, { readonly actor: Actor }> = {
      kind: 'delegated',
      actor: {
        kind: 'token',
        userId: aliceId,
        tokenId: tokenHealthyId,
        tokenScope: 'workspace',
        tokenWorkspaceIds: [workspaceId],
      },
      actorRef: { kind: 'user', id: aliceId },
    };

    // Capture queued pending decision at policyWrites=10.
    const queuedAsk = await runFreshRestartEval(damagedCaller);
    expect(queuedAsk.decision, JSON.stringify(queuedAsk)).toBe('ask');
    expect(queuedAsk.approvalRequirement?.policyWrites).toBe(10);
    expect(queuedAsk.invalidatingFacts.policyWrites).toBe(10);

    // Isolate revocation of one damaged Token while queued: damaged Token is denied, healthy sibling Token keeps working.
    tokenDamagedStatus = 'revoked';
    const afterSingleTokenRevoke = await runFreshRestartEval(damagedCaller);
    expect(afterSingleTokenRevoke.decision).toBe('deny');
    expect(afterSingleTokenRevoke.reasons[0]?.code).toBe('denied_ordinary_rights');

    const siblingTokenDecision = await runFreshRestartEval(healthyCaller);
    expect(siblingTokenDecision.decision).toBe('ask');
    expect(siblingTokenDecision.reasons[0]?.code).toBe('approval_required_default_outside_write');

    // Policy revision bump invalidates earlier pending answer's policyWrites binding (never cached).
    policyWrites = 11;
    const afterPolicyBump = await runFreshRestartEval(healthyCaller);
    expect(afterPolicyBump.invalidatingFacts.policyWrites).toBe(11);
    expect(afterPolicyBump.invalidatingFacts.policyWrites).not.toBe(
      queuedAsk.invalidatingFacts.policyWrites
    );

    // Simulated restart after member removal while queued: fresh re-evaluation immediately denies.
    aliceMemberStatus = 'removed';
    const afterRestartRevoke = await runFreshRestartEval(healthyCaller);
    expect(afterRestartRevoke.decision).toBe('deny');
    expect(afterRestartRevoke.reasons[0]?.code).toBe('denied_ordinary_rights');
  });
});
