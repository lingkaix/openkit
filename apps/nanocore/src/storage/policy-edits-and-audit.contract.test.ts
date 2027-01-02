import { randomUUID } from 'node:crypto';
import {
  allocateEntityId,
  type PolicyDocumentV1,
  type PolicyExternalActionResourceV1,
} from '@openkit/protocol';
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
  createConfigurationRevisionRegistry,
  createConfigurationRevisionService,
} from '../config/configuration-revisions.js';
import {
  type ActionAuthorityCaller,
  type ActionAuthorityTarget,
  type ActionConditionOwner,
  evaluateActionAuthority,
} from '../policy/action-conditions.js';
import { withAdmittedPolicySnapshot } from '../policy/admitted-document.js';
import { preparePolicyConfiguration } from '../policy/configuration.js';
import {
  listServerPermissionDecisionsOffMain,
  policyWritesInTx,
} from '../policy/permission-decisions.js';
import { policyRevisionKind } from '../policy/policy-revision-kind.js';
import { toStoragePolicyActor } from '../policy/policy-storage.js';
import { EMPTY_POLICY_DOCUMENT } from '../policy/statements.js';
import { publishServerPolicy } from '../test-support/conversation-policy.js';
import { controlStoreFor } from './control-store.js';
import { CORE_CALLER } from './storage-caller.js';
import {
  createStorageFixture,
  initializeFixturePolicy,
  type StorageFixture,
  seedFixtureSession,
  seedFixtureUsers,
} from './test-support/storage-fixture.js';

const NOW_ISO = '2026-12-27T12:00:00.000Z';
const NOW = new Date(NOW_ISO);
const FUTURE = '2099-01-01T00:00:00.000Z';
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
    scope: 'workspace',
    workspaceIds: [],
    status: 'active',
    issuedAt: PAST,
    expiresAt: FUTURE,
    revokedAt: null,
    predecessorTokenId: null,
    rotatedGraceExpiresAt: null,
    lastUsedAt: null,
    lastUsedEntry: null,
    lastUsedSource: null,
    ...overrides,
  };
}

const revisions = createConfigurationRevisionService(
  createConfigurationRevisionRegistry([policyRevisionKind])
);
const server = { kind: 'server' } as const;
const readHead = (dataRoot: string) =>
  revisions.readHead<PolicyDocumentV1>(dataRoot, 'policy', server, CORE_CALLER);

/** Creates the people and their first Policy, and returns the signed-in administrator. */
function initializePolicy(target: StorageFixture, adminId: string) {
  seedFixtureUsers(target);
  initializeFixturePolicy(target);
  const { actor } = seedFixtureSession(target.dataRoot, adminId, 'administrator');
  if (!('adminTokenId' in actor)) throw new Error('The session has no administrator grant.');
  return actor as typeof actor & { readonly adminTokenId: string };
}

async function publishEdit(
  dataRoot: string,
  actor: Actor,
  expectedHeadRevisionId: string,
  prepared: Awaited<ReturnType<typeof preparePolicyConfiguration>>
) {
  const { proposed, rationale, proposer } = prepared.policyProposal;
  const edit = { expectedHeadRevisionId, proposed, rationale, proposer, serverMode: true };
  const preview = await revisions.preview(dataRoot, 'policy', server, edit, CORE_CALLER);
  const recorded = await revisions.publish(
    dataRoot,
    'policy',
    server,
    {
      ...edit,
      requestId: randomUUID(),
      actor: toStoragePolicyActor(actor),
      reviewContextDigest: preview.reviewContextDigest,
      affectedWorkspaces: preview.generation.workspaces.map(({ workspaceId }) => ({ workspaceId })),
    },
    CORE_CALLER
  );
  const active = await readHead(dataRoot);
  expect(active.headRevisionId).toBe(recorded.revisionId);
  expect(active.revision.document).toEqual(proposed);
  return recorded;
}

// Rules: A-POL-23, A-POL-102 to A-POL-104, A-POL-118 and ENG-SPC-RULES-1227.
describe('Policy edits, Audit in both directions, and decisions from current facts', () => {
  it('applies Policy edits and records Audit in both directions (adding and removing outside-write exception and read approval)', async () => {
    const adminId = allocateEntityId('usr');
    const aliceId = allocateEntityId('usr');
    const aliceTokenId = allocateEntityId('tok');
    fixture = createStorageFixture([adminId, aliceId]);
    const { dataRoot, workspaceId } = fixture;

    const adminActor = initializePolicy(fixture, adminId);
    const { adminTokenId } = adminActor;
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

    const runInPolicy = async <T>(
      actor: Actor,
      fn: (owner: ActionConditionOwner) => Promise<T> | T
    ) => {
      const owner = { dataRoot };
      return runWithWorkspaceMembershipContext(
        dataRoot,
        workspaceId,
        async () => ({ authority: buildAuthority(actor), snapshots }),
        () => withAdmittedPolicySnapshot(dataRoot, () => fn(owner))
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
      const { headRevisionId } = await readHead(dataRoot);
      const prepared = await preparePolicyConfiguration({
        request: {
          targetFamily: 'policy',
          targetId: 'server',
          expectedRevision: headRevisionId,
          changes: {
            proposed: addedPolicy,
            rationale: 'Allow Alice exact CRM update and gate CRM reads',
          },
        },
        actor: adminActor,
        mode: 'server',
        coreDb: owner,
      });
      expect(prepared.policyProposal.validation).toBe('valid');
      expect(prepared.after.statements.map((s) => s.id)).toEqual(
        expect.arrayContaining(['allow-crm-update', 'ask-crm-read'])
      );
      return publishEdit(dataRoot, adminActor, headRevisionId, prepared);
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
          expectedRevision: addDecision.revisionId,
          changes: {
            proposed: EMPTY_POLICY_DOCUMENT,
            rationale: 'Remove CRM write exception and read gate',
          },
        },
        actor: adminActor,
        mode: 'server',
        coreDb: owner,
      });
      expect(prepared.policyProposal.validation).toBe('valid');
      expect(prepared.after.statements.map((s) => s.id)).not.toContain('allow-crm-update');
      expect(prepared.after.statements.map((s) => s.id)).not.toContain('ask-crm-read');
      return publishEdit(dataRoot, adminActor, addDecision.revisionId, prepared);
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

    // A-POL-34. Each publication links its deciding permission to its own Server Audit event.
    const audit = await listServerAuditEvents(dataRoot, CORE_CALLER);
    const decisions = await listServerPermissionDecisionsOffMain(dataRoot, CORE_CALLER);
    expect(removeDecision.auditEventId).not.toBe(addDecision.auditEventId);
    for (const { auditEventId, decisionId } of [addDecision, removeDecision]) {
      expect(decisions.find((row) => row.decisionId === decisionId)).toMatchObject({
        action: 'workspace.configure',
        result: 'allow',
        auditEventId,
      });
      expect(audit.filter((event) => event.permissionDecisionId === decisionId)).toEqual([
        expect.objectContaining({
          id: auditEventId,
          action: 'policy.write',
          resource: 'policy:server',
          actor: { kind: 'user', id: adminId },
          outcome: 'succeeded',
        }),
      ]);
    }
  });

  it('decides each request again from the current Token, Policy and membership, and keeps a revoked Token apart from its sibling', async () => {
    const adminId = allocateEntityId('usr');
    const aliceId = allocateEntityId('usr');
    const tokenRevokedId = allocateEntityId('tok');
    const tokenHealthyId = allocateEntityId('tok');
    fixture = createStorageFixture([adminId, aliceId]);
    const { dataRoot, workspaceId } = fixture;

    let tokenRevokedStatus: 'active' | 'revoked' = 'active';
    let aliceMemberStatus: 'active' | 'removed' = 'active';
    initializePolicy(fixture, adminId);
    // Empty and absent groups are distinct documents with the same outside-write behavior.
    const emptyGroups = { ...EMPTY_POLICY_DOCUMENT, groups: [] };
    for (let i = 0; i < 10; i++) {
      await publishServerPolicy(
        dataRoot,
        adminId,
        i % 2 === 0 ? emptyGroups : EMPTY_POLICY_DOCUMENT
      );
    }
    const target = makeTarget(workspaceId, { effect: 'write' });

    const decide = async (caller: Extract<ActionAuthorityCaller, { readonly actor: Actor }>) => {
      const owner: ActionConditionOwner = { dataRoot };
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
          [tokenRevokedId]: makeToken(tokenRevokedId, aliceId, {
            workspaceIds: [workspaceId],
            status: tokenRevokedStatus,
            revokedAt: tokenRevokedStatus === 'revoked' ? NOW_ISO : null,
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
          withAdmittedPolicySnapshot(dataRoot, () =>
            evaluateActionAuthority(owner, {
              caller,
              target,
              operation: 'action.execute',
              now: NOW,
            })
          )
      );
    };

    const revokedCaller: Extract<ActionAuthorityCaller, { readonly actor: Actor }> = {
      kind: 'delegated',
      actor: {
        kind: 'token',
        userId: aliceId,
        tokenId: tokenRevokedId,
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

    // The first decision asks, and names the ten Policy edits that it has seen.
    const firstAsk = await decide(revokedCaller);
    expect(firstAsk.decision, JSON.stringify(firstAsk)).toBe('ask');
    expect(firstAsk.approvalRequirement?.policyWrites).toBe(10);
    expect(firstAsk.invalidatingFacts.policyWrites).toBe(10);

    // After the revocation of one Token only that Token is denied.
    tokenRevokedStatus = 'revoked';
    const afterSingleTokenRevoke = await decide(revokedCaller);
    expect(afterSingleTokenRevoke.decision).toBe('deny');
    expect(afterSingleTokenRevoke.reasons[0]?.code).toBe('denied_ordinary_rights');

    const siblingTokenDecision = await decide(healthyCaller);
    expect(siblingTokenDecision.decision).toBe('ask');
    expect(siblingTokenDecision.reasons[0]?.code).toBe('approval_required_default_outside_write');

    // A later Policy edit changes the facts that the first decision was bound to.
    await publishServerPolicy(dataRoot, adminId, emptyGroups);
    const afterPolicyBump = await decide(healthyCaller);
    expect(afterPolicyBump.invalidatingFacts.policyWrites).toBe(11);
    expect(afterPolicyBump.invalidatingFacts.policyWrites).not.toBe(
      firstAsk.invalidatingFacts.policyWrites
    );

    // A removed member is denied.
    aliceMemberStatus = 'removed';
    const afterRemoval = await decide(healthyCaller);
    expect(afterRemoval.decision).toBe('deny');
    expect(afterRemoval.reasons[0]?.code).toBe('denied_ordinary_rights');
  });
});
