import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { allocateEntityId, type PolicyDocumentV1 } from '@openkit/protocol';

type PolicyStatementV1 = PolicyDocumentV1['statements'][number];

import { policyDigest } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { hashOpenKitAccessTokenSecret } from '../auth/access-token.js';
import type { Actor } from '../auth/identity.js';
import { acquireDataRootLock } from '../bootstrap/lock.js';
import {
  createConfigurationRevisionRegistry,
  createConfigurationRevisionService,
} from '../config/index.js';
import { applyPolicyOffline } from '../policy/policy-offline-apply.js';
import {
  ensureInitialPolicyRevisionInTx,
  policyRevisionKind,
} from '../policy/policy-revision-kind.js';
import { toStoragePolicyActor } from '../policy/policy-storage.js';
import { runStoppedPolicyUpgrade } from '../policy/policy-upgrade.js';
import { EMPTY_POLICY_DOCUMENT, validatePolicyDocument } from '../policy/statements.js';
import { controlStoreFor } from './control-store.js';
import { getCoreStorageClient, shutdownAllCoreStorageClients } from './core-write-entry.js';
import { coreDbPath, workspaceGenerationPath } from './fs-layout.js';
import { writeInstallationAuditIdInTx } from './installation-audit.js';
import { applyNativeScopeMigrations } from './migrate.js';
import type { StorageCaller } from './storage-caller.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';
import { coreTarget } from './workspace-target.js';

const PAST = '2026-12-01T00:00:00.000Z';
const FAR_FUTURE = '2099-01-01T00:00:00.000Z';

function createRevisionService() {
  return createConfigurationRevisionService(
    createConfigurationRevisionRegistry([policyRevisionKind])
  );
}

interface PolicyRevisionHarness {
  readonly fixture: StorageFixture;
  readonly dataRoot: string;
  readonly adminUserId: string;
  readonly secondAdminUserId: string;
  readonly memberUserId: string;
  readonly adminTokenId: string;
  readonly secondAdminTokenId: string;
  readonly adminSessionId: string;
  readonly memberSessionId: string;
  readonly adminActor: Actor;
  readonly secondAdminActor: Actor;
  readonly memberActor: Actor;
  readonly adminCaller: StorageCaller;
  readonly memberCaller: StorageCaller;
  readonly personalWorkspaceId: string;
  readonly sharedWorkspaceId: string;
  readonly sharedWorkspaceDbPath: string;
  readonly close: () => Promise<void>;
}

function addWorkspace(
  fixture: StorageFixture,
  ownerUserId: string,
  memberIds: readonly string[],
  kind: 'personal' | 'general' = 'general',
  skipInitialPolicy = false
): { readonly workspaceId: string; readonly dbPath: string } {
  const workspaceId = allocateEntityId('ws');
  fixture.core
    .prepare(
      `INSERT INTO workspace_registry
         (workspace_id, owner_user_id, status, lifecycle_state, active_db_generation, revision, created_at, updated_at)
       VALUES (?, ?, 'active', 'active', 1, 1, ?, ?)`
    )
    .run(workspaceId, ownerUserId, PAST, PAST);
  const dbPath = workspaceGenerationPath(
    join(fixture.dataRoot, 'workspaces', workspaceId),
    workspaceId,
    1
  );
  mkdirSync(dirname(dbPath), { recursive: true });
  const ws = new Database(dbPath);
  applyNativeScopeMigrations(ws, 'workspace');
  ws.pragma('foreign_keys = OFF');
  ws.prepare(
    `INSERT INTO control_workspaces (id, schema_version, revision, record_json) VALUES (?, 1, 1, ?)`
  ).run(workspaceId, JSON.stringify({ kind }));
  for (const userId of memberIds) {
    ws.prepare(
      `INSERT INTO workspace_members
         (workspace_id, user_id, status, joined_at, revision, created_at, updated_at)
       VALUES (?, ?, 'active', ?, 1, ?, ?)`
    ).run(workspaceId, userId, PAST, PAST, PAST);
  }
  if (!skipInitialPolicy) {
    controlStoreFor(ws).write((tx) => {
      ensureInitialPolicyRevisionInTx(tx, { kind: 'workspace', workspaceId });
    });
  }
  ws.close();
  return { workspaceId, dbPath };
}

function createHarness(options?: {
  readonly adminSessionExpiresAtMs?: number;
  readonly adminTokenExpiresAtIso?: string;
  readonly skipInitialPolicy?: boolean;
}): PolicyRevisionHarness {
  const adminUserId = allocateEntityId('usr');
  const secondAdminUserId = allocateEntityId('usr');
  const memberUserId = allocateEntityId('usr');
  const fixture = createStorageFixture([adminUserId, memberUserId]);
  fixture.workspace.close();
  mkdirSync(join(fixture.dataRoot, 'server', 'runtime'), { recursive: true });

  const skipInitialPolicy = options?.skipInitialPolicy ?? false;
  const personalWorkspaceId = fixture.workspaceId;
  const personalDbPath = workspaceGenerationPath(
    join(fixture.dataRoot, 'workspaces', personalWorkspaceId),
    personalWorkspaceId,
    1
  );
  const personalDb = new Database(personalDbPath);
  personalDb
    .prepare(`UPDATE control_workspaces SET record_json = '{"kind":"personal"}' WHERE id = ?`)
    .run(personalWorkspaceId);
  if (!skipInitialPolicy) {
    controlStoreFor(personalDb).write((tx) => {
      ensureInitialPolicyRevisionInTx(tx, { kind: 'workspace', workspaceId: personalWorkspaceId });
    });
  }
  personalDb.close();

  const secondPersonal = addWorkspace(
    fixture,
    secondAdminUserId,
    [secondAdminUserId],
    'personal',
    skipInitialPolicy
  );
  const memberPersonal = addWorkspace(
    fixture,
    memberUserId,
    [memberUserId],
    'personal',
    skipInitialPolicy
  );
  const shared = addWorkspace(
    fixture,
    adminUserId,
    [adminUserId, secondAdminUserId, memberUserId],
    'general',
    skipInitialPolicy
  );

  for (const [id, name, personalWs] of [
    [adminUserId, 'Admin', personalWorkspaceId],
    [secondAdminUserId, 'SecondAdmin', secondPersonal.workspaceId],
    [memberUserId, 'Member', memberPersonal.workspaceId],
  ] as const) {
    fixture.core
      .prepare(
        `INSERT INTO users (id, display_name, email, status, kind, personal_workspace_id)
         VALUES (?, ?, ?, 'active', 'human', ?)`
      )
      .run(id, name, `${id}@example.test`, personalWs);
  }

  const adminTokenId = allocateEntityId('tok');
  const secondAdminTokenId = allocateEntityId('tok');
  const adminSessionId = allocateEntityId('auth');
  const secondAdminSessionId = allocateEntityId('auth');
  const memberSessionId = allocateEntityId('auth');

  const sessionExpiresAtMs = options?.adminSessionExpiresAtMs ?? Date.parse(FAR_FUTURE);
  const tokenExpiresAtIso = options?.adminTokenExpiresAtIso ?? FAR_FUTURE;

  for (const [sessionId, userId, expiresAt] of [
    [adminSessionId, adminUserId, sessionExpiresAtMs],
    [secondAdminSessionId, secondAdminUserId, Date.parse(FAR_FUTURE)],
    [memberSessionId, memberUserId, Date.parse(FAR_FUTURE)],
  ] as const) {
    fixture.core
      .prepare(
        `INSERT INTO session (id, expires_at, token, created_at, updated_at, user_id)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(sessionId, expiresAt, `tok_${sessionId}`, Date.parse(PAST), Date.parse(PAST), userId);
  }

  for (const [tokenId, ownerUserId, expiresAt] of [
    [adminTokenId, adminUserId, tokenExpiresAtIso],
    [secondAdminTokenId, secondAdminUserId, FAR_FUTURE],
  ] as const) {
    fixture.core
      .prepare(
        `INSERT INTO openkit_access_tokens (
           token_id, token_hash, owner_user_id, scope, schema_version,
           status, issued_at, expires_at, predecessor_token_id, issuer_ref_json,
           principal_ref_json, run_subject_json
         ) VALUES (?, ?, ?, 'server-admin', 1, 'active', ?, ?, NULL, NULL, NULL, NULL)`
      )
      .run(tokenId, hashOpenKitAccessTokenSecret(`okt_${tokenId}`), ownerUserId, PAST, expiresAt);
  }

  // Initialize Server Policy head in Core SQLite unless simulating pre-upgrade a1 root.
  if (!skipInitialPolicy) {
    controlStoreFor(fixture.core).write((tx) => {
      ensureInitialPolicyRevisionInTx(tx, { kind: 'server' });
    });
  }
  fixture.core.close();

  const adminActor: Actor = {
    kind: 'session',
    userId: adminUserId,
    sessionId: adminSessionId,
    adminTokenId,
  };
  const secondAdminActor: Actor = {
    kind: 'session',
    userId: secondAdminUserId,
    sessionId: secondAdminSessionId,
    adminTokenId: secondAdminTokenId,
  };
  const memberActor: Actor = {
    kind: 'session',
    userId: memberUserId,
    sessionId: memberSessionId,
  };

  return {
    fixture,
    dataRoot: fixture.dataRoot,
    adminUserId,
    secondAdminUserId,
    memberUserId,
    adminTokenId,
    secondAdminTokenId,
    adminSessionId,
    memberSessionId,
    adminActor,
    secondAdminActor,
    memberActor,
    adminCaller: { kind: 'user', userId: adminUserId, isDeploymentAdministrator: true },
    memberCaller: { kind: 'user', userId: memberUserId, isDeploymentAdministrator: false },
    personalWorkspaceId,
    sharedWorkspaceId: shared.workspaceId,
    sharedWorkspaceDbPath: shared.dbPath,
    close: async () => {
      await shutdownAllCoreStorageClients();
      await fixture.close();
    },
  };
}

function serverProhibition(
  id: string,
  authorUserId: string,
  targetUserId: string,
  actions: readonly string[] = ['workspace.write']
): PolicyStatementV1 {
  return {
    id,
    kind: 'permission',
    state: 'active',
    effect: 'prohibit',
    grant: { kind: 'ordinary' },
    author: { kind: 'human', id: authorUserId },
    authority: { kind: 'human', userId: authorUserId },
    authoredAt: PAST,
    scope: {
      subjects: [{ kind: 'human', id: targetUserId }],
      actions: [...actions],
      resources: [
        {
          kind: 'container',
          container: { owner: { kind: 'server' }, kind: 'server', id: 'server' },
        },
      ],
    },
    lifetime: {
      anchor: { owner: { kind: 'server' }, kind: 'server', id: 'server' },
    },
  };
}

function workspaceManagedBoundary(
  id: string,
  workspaceId: string,
  threadId: string,
  authorUserId: string
): PolicyStatementV1 {
  return {
    id,
    kind: 'managed-boundary',
    state: 'active',
    author: { kind: 'human', id: authorUserId },
    authority: { kind: 'human', userId: authorUserId },
    authoredAt: PAST,
    scope: {
      subjects: [],
      actions: [],
      resources: [
        {
          kind: 'container',
          container: {
            owner: { kind: 'workspace', workspaceId },
            kind: 'thread',
            id: threadId,
          },
        },
      ],
    },
    lifetime: {
      anchor: {
        owner: { kind: 'workspace', workspaceId },
        kind: 'workspace',
        id: workspaceId,
      },
    },
  };
}

function workspaceThreadAllow(
  id: string,
  workspaceId: string,
  threadId: string,
  authorUserId: string,
  recipientUserId: string
): PolicyStatementV1 {
  return {
    id,
    kind: 'permission',
    state: 'active',
    effect: 'allow',
    grant: { kind: 'ordinary' },
    author: { kind: 'human', id: authorUserId },
    authority: { kind: 'human', userId: authorUserId },
    authoredAt: PAST,
    scope: {
      subjects: [{ kind: 'human', id: recipientUserId }],
      actions: ['thread.read'],
      resources: [
        {
          kind: 'container',
          container: {
            owner: { kind: 'workspace', workspaceId },
            kind: 'thread',
            id: threadId,
          },
        },
      ],
    },
    lifetime: {
      anchor: {
        owner: { kind: 'workspace', workspaceId },
        kind: 'workspace',
        id: workspaceId,
      },
    },
  };
}

async function review(
  h: PolicyRevisionHarness,
  expectedHeadRevisionId: string,
  proposed: PolicyDocumentV1,
  rationale: string,
  options: { workspace?: boolean; userId?: string; rollbackSourceRevisionId?: string } = {}
) {
  const preview = await createRevisionService().preview(
    h.dataRoot,
    'policy',
    options.workspace
      ? { kind: 'workspace', workspaceId: h.sharedWorkspaceId }
      : { kind: 'server' },
    {
      expectedHeadRevisionId,
      proposed,
      rationale,
      proposer: { kind: 'human', id: options.userId ?? h.adminUserId },
      ...(options.rollbackSourceRevisionId
        ? { rollbackSourceRevisionId: options.rollbackSourceRevisionId }
        : {}),
    },
    h.adminCaller
  );
  return preview.reviewContextDigest;
}

function insertApprovedWorkspaceGate(
  dbPath: string,
  workspaceId: string,
  threadId: string,
  responsibleUserId: string,
  decidingActor: Actor,
  expectedRevision: string,
  replacement: PolicyDocumentV1,
  reviewContextDigest: string
): string {
  const requestId = allocateEntityId('ar');
  const db = new Database(dbPath);
  try {
    db.prepare(
      `INSERT INTO pending_requests (
         request_id, workspace_id, thread_id, raising_turn_id, request_item_id,
         kind, requester_kind, responsible_user_id, state, resolution,
         deciding_actor_kind, deciding_actor_id, decided_at, claim, delivery,
         created_at, updated_at, schema_version, governed_intent_json, deciding_actor_context_json
       ) VALUES (?, ?, ?, ?, ?, 'approval', 'person', ?, 'resolved', 'granted', 'user', ?, ?, 'claimed', 'undelivered', ?, ?, 1, ?, ?)`
    ).run(
      requestId,
      workspaceId,
      threadId,
      allocateEntityId('tu'),
      allocateEntityId('it'),
      responsibleUserId,
      decidingActor.userId,
      PAST,
      PAST,
      PAST,
      JSON.stringify({
        operation: 'workspace.resource-access-change',
        origin: { kind: 'public', actor: { kind: 'local', userId: responsibleUserId } },
        change: { resource: { family: 'thread', id: threadId }, expectedRevision, replacement },
        reviewContextDigest,
      }),
      JSON.stringify(toStoragePolicyActor(decidingActor))
    );
  } finally {
    db.close();
  }
  return requestId;
}

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const close = cleanups.pop()!;
    await close();
  }
});

describe('Scoped Policy revisions contract (A-POL-33, A-POL-34)', () => {
  it('keeps the original finite Git-read assignment after an invalid edit, then allows disable and removal', async () => {
    const h = createHarness();
    cleanups.push(h.close);
    const service = createRevisionService();
    const scope = { kind: 'server' } as const;
    const proposer = { kind: 'human', id: h.adminUserId } as const;
    const read = () =>
      service.readHead<PolicyDocumentV1>(h.dataRoot, 'policy', scope, h.adminCaller);
    async function publish(
      expectedHeadRevisionId: string,
      statements: PolicyStatementV1[],
      rationale: string
    ) {
      const proposed: PolicyDocumentV1 = { schemaVersion: 1, statements };
      const result = await service.publish(
        h.dataRoot,
        'policy',
        scope,
        {
          requestId: randomUUID(),
          expectedHeadRevisionId,
          proposed,
          rationale,
          proposer,
          actor: toStoragePolicyActor(h.adminActor),
          serverMode: true,
          reviewContextDigest: await review(h, expectedHeadRevisionId, proposed, rationale),
        },
        h.adminCaller
      );
      expect(result.outcome).toBe('active');
      expect(result.predecessorRevisionId).toBe(expectedHeadRevisionId);
      const selected = await read();
      expect(selected.headRevisionId).toBe(result.revisionId);
      expect(selected.headRevisionId).not.toBe(expectedHeadRevisionId);
      expect(selected.revision.document.statements).toEqual(statements);
      return selected;
    }

    const container = { owner: { kind: 'server' }, kind: 'agent', id: 'agent_worker' } as const;
    const now = Date.now();
    const assignment = {
      kind: 'permission',
      id: 'finite-git-read',
      state: 'active',
      author: proposer,
      authority: { kind: 'human', userId: h.adminUserId },
      authoredAt: new Date(now).toISOString(),
      scope: {
        subjects: [proposer],
        actions: ['administration.configuration.apply'],
        resources: [{ kind: 'container', container }],
      },
      lifetime: { anchor: container, notAfter: new Date(now + 3_600_000).toISOString() },
      effect: 'allow',
      grant: {
        kind: 'worker-git-read-maintenance',
        networkGrantId: 'repository-read',
        host: 'git.example.test',
        port: 443,
        protocol: 'rest',
        repositoryPaths: ['/team/project.git'],
        binaries: ['/usr/bin/git'],
        validFrom: new Date(now - 3_600_000).toISOString(),
      },
    } satisfies PolicyStatementV1;
    const initial = await read();
    expect(initial.revision.document.statements).toEqual([]);
    const active = await publish(initial.headRevisionId, [assignment], 'Allow one finite Git read');
    const disabled = { ...assignment, state: 'inactive' as const };
    // The invalid edit must neither disable the assignment nor extend its original window.
    const invalid = {
      ...disabled,
      lifetime: { ...assignment.lifetime, notAfter: FAR_FUTURE },
      grant: { ...assignment.grant, protocol: 'ftp' },
    };
    await expect(
      service.preview(
        h.dataRoot,
        'policy',
        scope,
        {
          expectedHeadRevisionId: active.headRevisionId,
          proposed: JSON.stringify({ schemaVersion: 1, statements: [invalid] }),
          rationale: 'Review a change to the finite Git read',
          proposer,
          serverMode: true,
        },
        h.adminCaller
      )
    ).rejects.toMatchObject({ code: 'invalid_request', status: 400 });
    const unchanged = await read();
    expect(unchanged.headRevisionId).toBe(active.headRevisionId);
    expect(unchanged.revision.document).toEqual(active.revision.document);
    expect(unchanged.revision.document.statements).toEqual([assignment]);

    const inactive = await publish(
      active.headRevisionId,
      [disabled],
      'Disable the finite Git read'
    );
    await publish(inactive.headRevisionId, [], 'Remove the disabled assignment');
  });

  it('reads, previews without side effects, publishes in Server and Workspace scopes, compares any two revisions, exports JSONC, and preserves distinct revision IDs on A -> B -> A rollback', async () => {
    const h = createHarness();
    cleanups.push(h.close);
    const service = createRevisionService();

    // 1. Server scope: read initial shipped-defaults head.
    const head0 = await service.readHead<PolicyDocumentV1>(
      h.dataRoot,
      'policy',
      { kind: 'server' },
      h.adminCaller
    );
    expect(head0.revision.origin).toBe('shipped-defaults');
    expect(head0.revision.document.statements).toEqual([]);

    // Verify policy_heads table has ONLY the 3 columns (scope_kind, scope_id, revision_id) — no updated_at.
    const coreInspect = new Database(coreDbPath(h.dataRoot), { readonly: true });
    try {
      const cols = (
        coreInspect.prepare('PRAGMA table_info(policy_heads)').all() as { name: string }[]
      ).map((c) => c.name);
      expect(cols).toEqual(['scope_kind', 'scope_id', 'revision_id']);
    } finally {
      coreInspect.close();
    }

    // 2. Dry-run preview has zero side effects.
    const docA: PolicyDocumentV1 = {
      schemaVersion: 1,
      groups: [{ id: 'ops', members: [h.memberUserId] }],
      statements: [serverProhibition('ban-member-ws-create', h.adminUserId, h.memberUserId)],
    };
    const previewA = await service.preview<PolicyDocumentV1, Record<string, unknown>>(
      h.dataRoot,
      'policy',
      { kind: 'server' },
      {
        expectedHeadRevisionId: head0.headRevisionId,
        proposed: docA,
        rationale: 'Restrict member workspace creation',
        proposer: { kind: 'human', id: h.adminUserId },
        serverMode: true,
      },
      h.adminCaller
    );
    expect(previewA.valid).toBe(true);
    expect(previewA.reviewContextDigest).toMatch(/^sha256:[0-9a-f]{64}$/u);

    const headAfterPreview = await service.readHead<PolicyDocumentV1>(
      h.dataRoot,
      'policy',
      { kind: 'server' },
      h.adminCaller
    );
    expect(headAfterPreview.headRevisionId).toBe(head0.headRevisionId);

    // 3. Publish A, then B, then rollback to A (A -> B -> A).
    const pubA1 = await service.publish(
      h.dataRoot,
      'policy',
      { kind: 'server' },
      {
        requestId: randomUUID(),
        expectedHeadRevisionId: head0.headRevisionId,
        proposed: docA,
        rationale: 'Restrict member workspace creation',
        proposer: { kind: 'human', id: h.adminUserId },
        actor: toStoragePolicyActor(h.adminActor),
        serverMode: true,
        reviewContextDigest: previewA.reviewContextDigest,
      },
      h.adminCaller
    );
    expect(pubA1.outcome).toBe('active');
    expect(pubA1.replayed).toBe(false);

    const docB: PolicyDocumentV1 = {
      schemaVersion: 1,
      groups: [{ id: 'ops', members: [h.memberUserId] }],
      statements: [
        serverProhibition('ban-member-ws-create', h.adminUserId, h.memberUserId, [
          'workspace.write',
          'thread.read',
        ]),
      ],
    };
    const pubB = await service.publish(
      h.dataRoot,
      'policy',
      { kind: 'server' },
      {
        requestId: randomUUID(),
        expectedHeadRevisionId: pubA1.revisionId,
        proposed: docB,
        rationale: 'Also restrict thread creation',
        reviewContextDigest: await review(
          h,
          pubA1.revisionId,
          docB,
          'Also restrict thread creation'
        ),
        proposer: { kind: 'human', id: h.adminUserId },
        actor: toStoragePolicyActor(h.adminActor),
        serverMode: true,
      },
      h.adminCaller
    );
    expect(pubB.outcome).toBe('active');
    expect(pubB.revisionId).not.toBe(pubA1.revisionId);

    // Rollback to A: must create a 3rd distinct revisionId with the SAME contentDigest as A1!
    const pubA2 = await service.publish(
      h.dataRoot,
      'policy',
      { kind: 'server' },
      {
        requestId: randomUUID(),
        expectedHeadRevisionId: pubB.revisionId,
        proposed: docA,
        rationale: 'Rollback to revision A',
        reviewContextDigest: await review(h, pubB.revisionId, docA, 'Rollback to revision A', {
          rollbackSourceRevisionId: pubA1.revisionId,
        }),
        proposer: { kind: 'human', id: h.adminUserId },
        actor: toStoragePolicyActor(h.adminActor),
        serverMode: true,
        rollbackSourceRevisionId: pubA1.revisionId,
      },
      h.adminCaller
    );
    expect(pubA2.outcome).toBe('active');
    expect(new Set([pubA1.revisionId, pubB.revisionId, pubA2.revisionId]).size).toBe(3);
    expect(pubA2.contentDigest).toBe(pubA1.contentDigest);
    expect(pubA2.contentDigest).not.toBe(pubB.contentDigest);

    // 4. History pagination & compare any two revisions & export JSONC.
    const history = await service.listHistory<PolicyDocumentV1>(
      h.dataRoot,
      'policy',
      { kind: 'server' },
      h.adminCaller,
      { limit: 10 }
    );
    expect(history.headRevisionId).toBe(pubA2.revisionId);
    expect(history.revisions.map((r) => r.revisionId)).toContain(pubA1.revisionId);
    expect(history.revisions.map((r) => r.revisionId)).toContain(pubB.revisionId);
    expect(history.revisions.map((r) => r.revisionId)).toContain(pubA2.revisionId);

    const compared = await service.compareRevisions<PolicyDocumentV1, { classification: string }>(
      h.dataRoot,
      'policy',
      { kind: 'server' },
      { baseRevisionId: pubA1.revisionId, targetRevisionId: pubB.revisionId },
      h.adminCaller
    );
    expect(compared.base.revisionId).toBe(pubA1.revisionId);
    expect(compared.target.revisionId).toBe(pubB.revisionId);
    expect(compared.diff.classification).not.toBe('unchanged');

    const exported = await service.exportRevision(
      h.dataRoot,
      'policy',
      { kind: 'server' },
      pubA1.revisionId,
      h.adminCaller
    );
    expect(exported.revisionId).toBe(pubA1.revisionId);
    expect(exported.contentDigest).toBe(pubA1.contentDigest);
    expect(JSON.parse(exported.text)).toEqual(
      (
        await service.readRevision<PolicyDocumentV1>(
          h.dataRoot,
          'policy',
          { kind: 'server' },
          pubA1.revisionId,
          h.adminCaller
        )
      ).revision?.document
    );

    // Non-administrator (redacted-only) caller MUST be refused full Server Policy export!
    await expect(
      service.exportRevision(
        h.dataRoot,
        'policy',
        { kind: 'server' },
        pubA1.revisionId,
        h.memberCaller
      )
    ).rejects.toMatchObject({ code: 'forbidden' });

    // 5. Workspace scope: requires approved Pending Request + distinct human confirmation + both humans current (A-POL-33).
    const threadId = allocateEntityId('th');
    const wsHead0 = await service.readHead<PolicyDocumentV1>(
      h.dataRoot,
      'policy',
      { kind: 'workspace', workspaceId: h.sharedWorkspaceId },
      h.adminCaller
    );
    const wsDoc: PolicyDocumentV1 = {
      schemaVersion: 1,
      statements: [
        workspaceManagedBoundary('mb-1', h.sharedWorkspaceId, threadId, h.adminUserId),
        workspaceThreadAllow(
          'allow-1',
          h.sharedWorkspaceId,
          threadId,
          h.adminUserId,
          h.memberUserId
        ),
      ],
    };

    // Missing approval/confirmation refuses.
    await expect(
      service.publish(
        h.dataRoot,
        'policy',
        { kind: 'workspace', workspaceId: h.sharedWorkspaceId },
        {
          requestId: randomUUID(),
          expectedHeadRevisionId: wsHead0.headRevisionId,
          proposed: wsDoc,
          rationale: 'Restrict thread without approval',
          reviewContextDigest: await review(
            h,
            wsHead0.headRevisionId,
            wsDoc,
            'Restrict thread without approval',
            { workspace: true }
          ),
          proposer: { kind: 'human', id: h.adminUserId },
          actor: toStoragePolicyActor(h.adminActor),
          serverMode: true,
        },
        h.adminCaller
      )
    ).rejects.toMatchObject({ code: 'forbidden' });

    // With approvalRequestId + humanConfirmation + valid decidingActor, publishes atomically in Workspace SQLite!
    const workspaceReview = await review(
      h,
      wsHead0.headRevisionId,
      wsDoc,
      'Restrict thread to named member',
      { workspace: true }
    );
    await shutdownAllCoreStorageClients();
    const approvedGateId = insertApprovedWorkspaceGate(
      h.sharedWorkspaceDbPath,
      h.sharedWorkspaceId,
      threadId,
      h.adminUserId,
      h.secondAdminActor,
      wsHead0.headRevisionId,
      wsDoc,
      workspaceReview
    );
    const refusedGrant = {
      requestId: randomUUID(),
      expectedHeadRevisionId: wsHead0.headRevisionId,
      proposed: wsDoc,
      rationale: 'Restrict thread to named member',
      proposer: { kind: 'human', id: h.adminUserId },
      actor: toStoragePolicyActor(h.adminActor),
      serverMode: true,
      approvalRequestId: approvedGateId,
      reviewContextDigest: workspaceReview,
      humanConfirmation: 'APPLY WORKSPACE RESOURCE POLICY',
    };
    const wsScope = { kind: 'workspace' as const, workspaceId: h.sharedWorkspaceId };
    await expect(
      service.publish(
        h.dataRoot,
        'policy',
        wsScope,
        {
          ...refusedGrant,
          decidingActor: toStoragePolicyActor(h.adminActor),
        },
        h.adminCaller
      )
    ).rejects.toMatchObject({ code: 'forbidden' });
    // Even a current administrator token of the same person is not the recorded session.
    await expect(
      service.publish(
        h.dataRoot,
        'policy',
        wsScope,
        {
          ...refusedGrant,
          decidingActor: {
            kind: 'token',
            userId: h.secondAdminUserId,
            tokenId: h.secondAdminTokenId,
            tokenScope: 'server-admin',
          },
        },
        h.adminCaller
      )
    ).rejects.toMatchObject({ code: 'forbidden' });
    const otherEdit = { ...wsDoc, statements: wsDoc.statements.slice(0, 1) };
    await expect(
      service.publish(
        h.dataRoot,
        'policy',
        wsScope,
        {
          ...refusedGrant,
          proposed: otherEdit,
          decidingActor: toStoragePolicyActor(h.secondAdminActor),
          reviewContextDigest: await review(
            h,
            wsHead0.headRevisionId,
            otherEdit,
            refusedGrant.rationale,
            { workspace: true }
          ),
        },
        h.adminCaller
      )
    ).rejects.toMatchObject({ code: 'forbidden' });
    const wsPub = await service.publish(
      h.dataRoot,
      'policy',
      { kind: 'workspace', workspaceId: h.sharedWorkspaceId },
      {
        requestId: randomUUID(),
        expectedHeadRevisionId: wsHead0.headRevisionId,
        proposed: wsDoc,
        rationale: 'Restrict thread to named member',
        proposer: { kind: 'human', id: h.adminUserId },
        actor: toStoragePolicyActor(h.adminActor),
        decidingActor: toStoragePolicyActor(h.secondAdminActor),
        serverMode: true,
        approvalRequestId: approvedGateId,
        reviewContextDigest: workspaceReview,
        humanConfirmation: 'APPLY WORKSPACE RESOURCE POLICY',
      },
      h.adminCaller
    );
    expect(wsPub.outcome).toBe('active');
    const wsHead1 = await service.readHead<PolicyDocumentV1>(
      h.dataRoot,
      'policy',
      { kind: 'workspace', workspaceId: h.sharedWorkspaceId },
      h.adminCaller
    );
    expect(wsHead1.headRevisionId).toBe(wsPub.revisionId);
    expect(wsHead1.revision.document.statements.map((s) => s.id)).toEqual(['mb-1', 'allow-1']);
  });

  it('refuses stale head, competing publishers, stale reviewContextDigest, self-widening, admin lockout, and expired credentials at commit', async () => {
    const h = createHarness();
    cleanups.push(h.close);
    const service = createRevisionService();

    const head0 = await service.readHead<PolicyDocumentV1>(
      h.dataRoot,
      'policy',
      { kind: 'server' },
      h.adminCaller
    );

    const doc1: PolicyDocumentV1 = {
      schemaVersion: 1,
      statements: [serverProhibition('ban-1', h.adminUserId, h.memberUserId)],
    };
    const doc2: PolicyDocumentV1 = {
      schemaVersion: 1,
      statements: [serverProhibition('ban-2', h.adminUserId, h.memberUserId)],
    };

    await expect(
      service.publish(
        h.dataRoot,
        'policy',
        { kind: 'server' },
        {
          requestId: randomUUID(),
          expectedHeadRevisionId: head0.headRevisionId,
          proposed: doc1,
          rationale: 'Publisher 1',
          proposer: { kind: 'human', id: h.adminUserId },
          actor: toStoragePolicyActor(h.adminActor),
          serverMode: true,
        },
        h.adminCaller
      )
    ).rejects.toMatchObject({ code: 'conflict' });
    const [review1, review2] = await Promise.all([
      review(h, head0.headRevisionId, doc1, 'Publisher 1'),
      review(h, head0.headRevisionId, doc2, 'Publisher 2'),
    ]);
    // Competing publishers against the same base head: exactly one wins, second fails with conflict/stale!
    const [r1, r2] = await Promise.allSettled([
      service.publish(
        h.dataRoot,
        'policy',
        { kind: 'server' },
        {
          requestId: randomUUID(),
          expectedHeadRevisionId: head0.headRevisionId,
          proposed: doc1,
          rationale: 'Publisher 1',
          reviewContextDigest: review1,
          proposer: { kind: 'human', id: h.adminUserId },
          actor: toStoragePolicyActor(h.adminActor),
          serverMode: true,
        },
        h.adminCaller
      ),
      service.publish(
        h.dataRoot,
        'policy',
        { kind: 'server' },
        {
          requestId: randomUUID(),
          expectedHeadRevisionId: head0.headRevisionId,
          proposed: doc2,
          rationale: 'Publisher 2',
          reviewContextDigest: review2,
          proposer: { kind: 'human', id: h.adminUserId },
          actor: toStoragePolicyActor(h.adminActor),
          serverMode: true,
        },
        h.adminCaller
      ),
    ]);
    const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled');
    const rejected = [r1, r2].filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    const currentHead = await service.readHead<PolicyDocumentV1>(
      h.dataRoot,
      'policy',
      { kind: 'server' },
      h.adminCaller
    );

    // Stale reviewContextDigest refused.
    await expect(
      service.publish(
        h.dataRoot,
        'policy',
        { kind: 'server' },
        {
          requestId: randomUUID(),
          expectedHeadRevisionId: currentHead.headRevisionId,
          proposed: doc2,
          rationale: 'Wrong review digest',
          proposer: { kind: 'human', id: h.adminUserId },
          actor: toStoragePolicyActor(h.adminActor),
          serverMode: true,
          reviewContextDigest: `sha256:${'a'.repeat(64)}`,
        },
        h.adminCaller
      )
    ).rejects.toMatchObject({ code: 'conflict' });

    // Admin lockout: prohibiting ALL usable deployment admins from workspace.configure refuses!
    const lockoutDoc: PolicyDocumentV1 = {
      schemaVersion: 1,
      statements: [
        serverProhibition('lockout-admin-1', h.adminUserId, h.adminUserId, ['workspace.configure']),
        serverProhibition('lockout-admin-2', h.adminUserId, h.secondAdminUserId, [
          'workspace.configure',
        ]),
      ],
    };
    await expect(
      service.publish(
        h.dataRoot,
        'policy',
        { kind: 'server' },
        {
          requestId: randomUUID(),
          expectedHeadRevisionId: currentHead.headRevisionId,
          proposed: lockoutDoc,
          rationale: 'Attempt to lock out all admins',
          reviewContextDigest: await review(
            h,
            currentHead.headRevisionId,
            lockoutDoc,
            'Attempt to lock out all admins'
          ),
          proposer: { kind: 'human', id: h.adminUserId },
          actor: toStoragePolicyActor(h.adminActor),
          serverMode: true,
        },
        h.adminCaller
      )
    ).rejects.toMatchObject({ code: 'policy_no_administrator_left' });

    // Self-widening: secondAdmin prohibits adminUserId from thread.create, then adminUserId cannot remove it!
    const restrictAdminDoc: PolicyDocumentV1 = {
      schemaVersion: 1,
      statements: [
        serverProhibition('restrict-admin1', h.secondAdminUserId, h.adminUserId, ['thread.create']),
      ],
    };
    const restricted = await service.publish(
      h.dataRoot,
      'policy',
      { kind: 'server' },
      {
        requestId: randomUUID(),
        expectedHeadRevisionId: currentHead.headRevisionId,
        proposed: restrictAdminDoc,
        rationale: 'Restrict admin1 thread.create',
        reviewContextDigest: await review(
          h,
          currentHead.headRevisionId,
          restrictAdminDoc,
          'Restrict admin1 thread.create',
          { userId: h.secondAdminUserId }
        ),
        proposer: { kind: 'human', id: h.secondAdminUserId },
        actor: toStoragePolicyActor(h.secondAdminActor),
        serverMode: true,
      },
      h.adminCaller
    );
    await expect(
      service.publish(
        h.dataRoot,
        'policy',
        { kind: 'server' },
        {
          requestId: randomUUID(),
          expectedHeadRevisionId: restricted.revisionId,
          proposed: EMPTY_POLICY_DOCUMENT,
          rationale: 'Self-widen by removing own restriction',
          reviewContextDigest: await review(
            h,
            restricted.revisionId,
            EMPTY_POLICY_DOCUMENT,
            'Self-widen by removing own restriction'
          ),
          proposer: { kind: 'human', id: h.adminUserId },
          actor: toStoragePolicyActor(h.adminActor),
          serverMode: true,
        },
        h.adminCaller
      )
    ).rejects.toMatchObject({ code: 'forbidden' });

    const afterExpiry: PolicyDocumentV1 = {
      schemaVersion: 1,
      statements: [
        ...restrictAdminDoc.statements,
        serverProhibition('after-expiry', h.adminUserId, h.memberUserId),
      ],
    };
    const expiryReview = await review(
      h,
      restricted.revisionId,
      afterExpiry,
      'Publish with expired session'
    );
    // Expired session credential refuses before commit.
    await shutdownAllCoreStorageClients();
    const expiredDb = new Database(coreDbPath(h.dataRoot));
    expiredDb
      .prepare('UPDATE session SET expires_at = ? WHERE id = ?')
      .run(Date.parse(PAST), h.adminSessionId);
    expiredDb.close();
    await expect(
      service.publish(
        h.dataRoot,
        'policy',
        { kind: 'server' },
        {
          requestId: randomUUID(),
          expectedHeadRevisionId: restricted.revisionId,
          proposed: afterExpiry,
          reviewContextDigest: expiryReview,
          rationale: 'Publish with expired session',
          proposer: { kind: 'human', id: h.adminUserId },
          actor: toStoragePolicyActor(h.adminActor),
          serverMode: true,
        },
        h.adminCaller
      )
    ).rejects.toMatchObject({ code: 'session_invalid' });
  });

  it('A-POL-34: an expired unrelated allowance cannot prevent removal of an ended restriction', async () => {
    const h = createHarness();
    cleanups.push(h.close);
    const service = createRevisionService();
    const scope = { kind: 'server' } as const;
    const { headRevisionId } = await service.readHead(h.dataRoot, 'policy', scope, h.adminCaller);
    const restriction = serverProhibition('ended', h.secondAdminUserId, h.adminUserId, [
      'thread.create',
    ]);
    const grant = serverProhibition('unrelated', h.secondAdminUserId, h.memberUserId);
    if (grant.kind !== 'permission') throw new Error('Expected a permission fixture.');
    const allowance = {
      ...grant,
      effect: 'allow' as const,
      lifetime: { ...grant.lifetime, notAfter: PAST },
    };
    const before: PolicyDocumentV1 = {
      schemaVersion: 1,
      statements: [
        { ...restriction, lifetime: { ...restriction.lifetime, notAfter: PAST } },
        allowance,
      ],
    };
    const initial = await service.publish(
      h.dataRoot,
      'policy',
      scope,
      {
        requestId: randomUUID(),
        expectedHeadRevisionId: headRevisionId,
        proposed: before,
        rationale: 'Record ended rules',
        actor: toStoragePolicyActor(h.secondAdminActor),
        proposer: { kind: 'human', id: h.secondAdminUserId },
        serverMode: true,
        reviewContextDigest: await review(h, headRevisionId, before, 'Record ended rules', {
          userId: h.secondAdminUserId,
        }),
      },
      h.adminCaller
    );
    const after: PolicyDocumentV1 = { schemaVersion: 1, statements: [allowance] };
    const removal = await service.publish(
      h.dataRoot,
      'policy',
      scope,
      {
        requestId: randomUUID(),
        expectedHeadRevisionId: initial.revisionId,
        proposed: after,
        rationale: 'Remove ended restriction',
        actor: toStoragePolicyActor(h.adminActor),
        proposer: { kind: 'human', id: h.adminUserId },
        serverMode: true,
        reviewContextDigest: await review(h, initial.revisionId, after, 'Remove ended restriction'),
      },
      h.adminCaller
    );
    expect(removal).toMatchObject({ outcome: 'active', contentDigest: policyDigest(after) });
  });

  it.each(['deleted', 'live offline'] as const)(
    'A-POL-34: removes the final Server reference to a %s Workspace',
    async (state) => {
      const h = createHarness();
      cleanups.push(h.close);
      const service = createRevisionService();
      const scope = { kind: 'server' } as const;
      const { headRevisionId } = await service.readHead(h.dataRoot, 'policy', scope, h.adminCaller);
      const rule = serverProhibition('workspace-ban', h.adminUserId, h.memberUserId);
      if (rule.kind !== 'permission') throw new Error('Expected a permission fixture.');
      const workspaceId = h.sharedWorkspaceId;
      const targeted: PolicyDocumentV1 = {
        schemaVersion: 1,
        statements: [
          {
            ...rule,
            scope: {
              ...rule.scope,
              resources: [
                {
                  kind: 'container',
                  container: {
                    kind: 'workspace',
                    id: workspaceId,
                    owner: { kind: 'workspace', workspaceId },
                  },
                },
              ],
            },
          },
        ],
      };
      const actor = toStoragePolicyActor(h.adminActor);
      const proposer = { kind: 'human', id: h.adminUserId } as const;
      const first = await service.publish(
        h.dataRoot,
        'policy',
        scope,
        {
          requestId: randomUUID(),
          expectedHeadRevisionId: headRevisionId,
          proposed: targeted,
          rationale: 'Bind Workspace',
          proposer,
          actor,
          serverMode: true,
          reviewContextDigest: await review(h, headRevisionId, targeted, 'Bind Workspace'),
        },
        h.adminCaller
      );
      const rationale = 'Remove Workspace reference';
      const removal = {
        requestId: randomUUID(),
        expectedHeadRevisionId: first.revisionId,
        proposed: EMPTY_POLICY_DOCUMENT,
        rationale,
        actor,
      };
      const liveReview = await review(h, first.revisionId, removal.proposed, rationale);
      if (state === 'live offline') {
        // Omitting the predecessor view at the Worker boundary is not evidence of deletion.
        await expect(
          getCoreStorageClient(h.dataRoot).write(
            coreTarget(h.dataRoot),
            policyRevisionKind.storage.ops.serverPublishWrite,
            {
              scope,
              caller: h.adminCaller,
              input: { ...removal, proposer, serverMode: true, reviewContextDigest: liveReview },
            }
          )
        ).rejects.toMatchObject({
          code: 'conflict',
          storageCheck: 'policy-affected-workspace-view',
        });
      }
      await shutdownAllCoreStorageClients();
      if (state === 'live offline') {
        mkdirSync(join(h.dataRoot, 'config'), { recursive: true });
        writeFileSync(
          join(h.dataRoot, 'config', 'server.jsonc'),
          JSON.stringify({ schemaVersion: 1, mode: 'server' })
        );
        const result = await applyPolicyOffline({
          ...removal,
          dataRoot: h.dataRoot,
          scope,
          reviewContextDigest: liveReview,
          confirmation: {
            scope,
            baseRevisionId: first.revisionId,
            proposedContentDigest: policyDigest(removal.proposed),
            reason: rationale,
          },
        });
        expect(result.outcome).toBe('active');
      } else {
        const db = new Database(coreDbPath(h.dataRoot));
        db.prepare(
          `UPDATE workspace_registry SET status='deleted', lifecycle_state='deleted',active_db_generation=NULL, revision=revision+1 WHERE workspace_id=?`
        ).run(workspaceId);
        db.close();
        await expect(
          review(h, first.revisionId, targeted, 'Keep deleted Workspace')
        ).rejects.toMatchObject({ code: 'conflict' });
        await expect(
          service.publish(
            h.dataRoot,
            'policy',
            scope,
            { ...removal, proposer, serverMode: true, reviewContextDigest: liveReview },
            h.adminCaller
          )
        ).rejects.toMatchObject({ code: 'conflict' });
        const fresh = await review(h, first.revisionId, removal.proposed, rationale);
        expect(fresh).not.toBe(liveReview);
        const result = await service.publish(
          h.dataRoot,
          'policy',
          scope,
          { ...removal, proposer, serverMode: true, reviewContextDigest: fresh },
          h.adminCaller
        );
        expect(result.outcome).toBe('active');
      }
      const final = await service.readHead(h.dataRoot, 'policy', scope, h.adminCaller);
      expect(final.revision.document).toEqual(EMPTY_POLICY_DOCUMENT);
      if (state === 'deleted') {
        await expect(
          review(h, final.headRevisionId, targeted, 'Reintroduce deleted Workspace')
        ).rejects.toMatchObject({
          code: 'conflict',
          storageCheck: 'revision-generation-workspace-unavailable',
        });
      }
    }
  );

  it('invalidates pending reviews across repeated whole restores (I -> J -> K) and isolated Workspace generation advances', async () => {
    const h = createHarness();
    cleanups.push(h.close);
    const service = createRevisionService();

    // Installation I: capture preview of edit against head A.
    const headA = await service.readHead<PolicyDocumentV1>(
      h.dataRoot,
      'policy',
      { kind: 'server' },
      h.adminCaller
    );
    const proposed: PolicyDocumentV1 = {
      schemaVersion: 1,
      statements: [serverProhibition('pending-edit', h.adminUserId, h.memberUserId)],
    };
    const previewI = await service.preview<PolicyDocumentV1, unknown>(
      h.dataRoot,
      'policy',
      { kind: 'server' },
      {
        expectedHeadRevisionId: headA.headRevisionId,
        proposed,
        rationale: 'Reviewed under installation I',
        proposer: { kind: 'human', id: h.adminUserId },
        serverMode: true,
      },
      h.adminCaller
    );

    // Simulate restore 1 (I -> J): record backup.restore Audit event and advance storage.installation-audit-id while keeping head A.
    const advanceRestoreAuditId = (dbPath: string, backupId: string) => {
      const db = new Database(dbPath);
      const now = new Date();
      controlStoreFor(db).write((tx) => {
        const event = prepareAuditEvent({
          workspaceId: null,
          action: 'backup.restore',
          actor: { id: 'openkit-restore', kind: 'system', responsibleUserId: null },
          category: 'system',
          occurredAt: now,
          now,
          outcome: 'succeeded',
          resource: `backup:${backupId}`,
          severity: 'info',
          summary: `Simulated restore ${backupId}`,
        });
        appendAuditEvent(tx, event);
        writeInstallationAuditIdInTx(tx, {
          auditEventId: event.id,
          now: now.toISOString(),
          allowReplace: true,
        });
      });
      db.close();
    };
    await shutdownAllCoreStorageClients();
    advanceRestoreAuditId(coreDbPath(h.dataRoot), 'drb_restore_j');

    // Pending edit reviewed under I MUST be refused on J even though head is still A!
    await expect(
      service.publish(
        h.dataRoot,
        'policy',
        { kind: 'server' },
        {
          requestId: randomUUID(),
          expectedHeadRevisionId: headA.headRevisionId,
          proposed,
          rationale: 'Reviewed under installation I',
          proposer: { kind: 'human', id: h.adminUserId },
          actor: toStoragePolicyActor(h.adminActor),
          serverMode: true,
          reviewContextDigest: previewI.reviewContextDigest,
        },
        h.adminCaller
      )
    ).rejects.toMatchObject({ code: 'conflict' });

    // Capture review on J.
    const previewJ = await service.preview<PolicyDocumentV1, unknown>(
      h.dataRoot,
      'policy',
      { kind: 'server' },
      {
        expectedHeadRevisionId: headA.headRevisionId,
        proposed,
        rationale: 'Reviewed under installation J',
        proposer: { kind: 'human', id: h.adminUserId },
        serverMode: true,
      },
      h.adminCaller
    );
    expect(previewJ.reviewContextDigest).not.toBe(previewI.reviewContextDigest);

    // Simulate restore 2 (J -> K): advance storage.installation-audit-id again.
    await shutdownAllCoreStorageClients();
    advanceRestoreAuditId(coreDbPath(h.dataRoot), 'drb_restore_k');

    // Neither I's nor J's review is valid on K!
    for (const staleDigest of [previewI.reviewContextDigest, previewJ.reviewContextDigest]) {
      await expect(
        service.publish(
          h.dataRoot,
          'policy',
          { kind: 'server' },
          {
            requestId: randomUUID(),
            expectedHeadRevisionId: headA.headRevisionId,
            proposed,
            rationale: 'Stale review on K',
            proposer: { kind: 'human', id: h.adminUserId },
            actor: toStoragePolicyActor(h.adminActor),
            serverMode: true,
            reviewContextDigest: staleDigest,
          },
          h.adminCaller
        )
      ).rejects.toMatchObject({ code: 'conflict' });
    }

    // Fresh review on K publishes cleanly.
    const previewK = await service.preview<PolicyDocumentV1, unknown>(
      h.dataRoot,
      'policy',
      { kind: 'server' },
      {
        expectedHeadRevisionId: headA.headRevisionId,
        proposed,
        rationale: 'Fresh review on K',
        proposer: { kind: 'human', id: h.adminUserId },
        serverMode: true,
      },
      h.adminCaller
    );
    const publishedK = await service.publish(
      h.dataRoot,
      'policy',
      { kind: 'server' },
      {
        requestId: randomUUID(),
        expectedHeadRevisionId: headA.headRevisionId,
        proposed,
        rationale: 'Fresh review on K',
        proposer: { kind: 'human', id: h.adminUserId },
        actor: toStoragePolicyActor(h.adminActor),
        serverMode: true,
        reviewContextDigest: previewK.reviewContextDigest,
      },
      h.adminCaller
    );
    expect(publishedK.outcome).toBe('active');

    // Isolated Workspace restore advancing active_db_generation invalidates pending Workspace review!
    const wsHead = await service.readHead<PolicyDocumentV1>(
      h.dataRoot,
      'policy',
      { kind: 'workspace', workspaceId: h.sharedWorkspaceId },
      h.adminCaller
    );
    const threadId = allocateEntityId('th');
    const wsProposed: PolicyDocumentV1 = {
      schemaVersion: 1,
      statements: [
        workspaceManagedBoundary('mb-gen', h.sharedWorkspaceId, threadId, h.adminUserId),
      ],
    };
    const wsPreviewGen1 = await service.preview<PolicyDocumentV1, unknown>(
      h.dataRoot,
      'policy',
      { kind: 'workspace', workspaceId: h.sharedWorkspaceId },
      {
        expectedHeadRevisionId: wsHead.headRevisionId,
        proposed: wsProposed,
        rationale: 'Workspace review gen 1',
        proposer: { kind: 'human', id: h.adminUserId },
        serverMode: true,
      },
      h.adminCaller
    );

    // Advance Workspace DB generation 1 -> 2.
    await shutdownAllCoreStorageClients();
    const wsGen2Path = workspaceGenerationPath(
      join(h.dataRoot, 'workspaces', h.sharedWorkspaceId),
      h.sharedWorkspaceId,
      2
    );
    const srcBytes = readFileSync(h.sharedWorkspaceDbPath);
    writeFileSync(wsGen2Path, srcBytes);
    const coreGen = new Database(coreDbPath(h.dataRoot));
    coreGen
      .prepare('UPDATE workspace_registry SET active_db_generation = 2 WHERE workspace_id = ?')
      .run(h.sharedWorkspaceId);
    coreGen.close();
    const gen2ApprovalId = insertApprovedWorkspaceGate(
      wsGen2Path,
      h.sharedWorkspaceId,
      threadId,
      h.adminUserId,
      h.secondAdminActor,
      wsHead.headRevisionId,
      wsProposed,
      wsPreviewGen1.reviewContextDigest
    );

    await expect(
      service.publish(
        h.dataRoot,
        'policy',
        { kind: 'workspace', workspaceId: h.sharedWorkspaceId },
        {
          requestId: randomUUID(),
          expectedHeadRevisionId: wsHead.headRevisionId,
          proposed: wsProposed,
          rationale: 'Workspace review gen 1',
          proposer: { kind: 'human', id: h.adminUserId },
          actor: toStoragePolicyActor(h.adminActor),
          decidingActor: toStoragePolicyActor(h.secondAdminActor),
          serverMode: true,
          approvalRequestId: gen2ApprovalId,
          humanConfirmation: 'APPLY WORKSPACE RESOURCE POLICY',
          reviewContextDigest: wsPreviewGen1.reviewContextDigest,
        },
        h.adminCaller
      )
    ).rejects.toMatchObject({ code: 'conflict' });
  });

  it('handles lost reply / post-receipt-expiry replay, conflict on changed input, and recovery_required on damaged evidence', async () => {
    const h = createHarness();
    cleanups.push(h.close);
    const service = createRevisionService();

    const head0 = await service.readHead<PolicyDocumentV1>(
      h.dataRoot,
      'policy',
      { kind: 'server' },
      h.adminCaller
    );
    const requestId = randomUUID();
    const docA: PolicyDocumentV1 = {
      schemaVersion: 1,
      statements: [serverProhibition('replay-ban', h.adminUserId, h.memberUserId)],
    };
    const docDifferent: PolicyDocumentV1 = {
      schemaVersion: 1,
      statements: [serverProhibition('different-ban', h.adminUserId, h.memberUserId)],
    };

    const originalReview = await review(h, head0.headRevisionId, docA, 'Original request');
    const first = await service.publish(
      h.dataRoot,
      'policy',
      { kind: 'server' },
      {
        requestId,
        reviewContextDigest: originalReview,
        expectedHeadRevisionId: head0.headRevisionId,
        proposed: docA,
        rationale: 'Original request',
        proposer: { kind: 'human', id: h.adminUserId },
        actor: toStoragePolicyActor(h.adminActor),
        serverMode: true,
      },
      h.adminCaller
    );
    expect(first.outcome).toBe('active');
    expect(first.replayed).toBe(false);

    const live = await service.publish(
      h.dataRoot,
      'policy',
      { kind: 'server' },
      {
        requestId,
        expectedHeadRevisionId: head0.headRevisionId,
        proposed: docA,
        rationale: 'Original request',
        proposer: { kind: 'human', id: h.adminUserId },
        actor: toStoragePolicyActor(h.adminActor),
        serverMode: true,
        reviewContextDigest: originalReview,
      },
      h.adminCaller
    );
    expect(live).toEqual({ ...first, replayed: true });
    const freshCredential = () =>
      service.publish(
        h.dataRoot,
        'policy',
        { kind: 'server' },
        {
          requestId,
          expectedHeadRevisionId: head0.headRevisionId,
          proposed: docA,
          rationale: 'Original request',
          proposer: { kind: 'human', id: h.adminUserId },
          actor: {
            kind: 'token',
            userId: h.adminUserId,
            tokenId: h.adminTokenId,
            tokenScope: 'server-admin',
          },
          serverMode: true,
          reviewContextDigest: originalReview,
        },
        h.adminCaller
      );
    expect(await freshCredential()).toEqual(live);
    const substitutedApproval = () =>
      service.publish(
        h.dataRoot,
        'policy',
        { kind: 'server' },
        {
          requestId,
          expectedHeadRevisionId: head0.headRevisionId,
          proposed: docA,
          rationale: 'Original request',
          proposer: { kind: 'human', id: h.adminUserId },
          actor: toStoragePolicyActor(h.adminActor),
          serverMode: true,
          reviewContextDigest: originalReview,
          approvalRequestId: allocateEntityId('ar'),
        },
        h.adminCaller
      );
    await expect(substitutedApproval()).rejects.toMatchObject({ code: 'idempotency_key_conflict' });

    // Prune idempotency_requests to simulate normal receipt expiry!
    await shutdownAllCoreStorageClients();
    const pruneDb = new Database(coreDbPath(h.dataRoot));
    pruneDb.prepare('DELETE FROM idempotency_requests').run();
    pruneDb.close();

    // 1. Inspect / retry with identical semantic input after receipt expiry replays cleanly!
    const replayed = await service.publish(
      h.dataRoot,
      'policy',
      { kind: 'server' },
      {
        requestId,
        reviewContextDigest: originalReview,
        expectedHeadRevisionId: head0.headRevisionId,
        proposed: docA,
        rationale: 'Original request',
        proposer: { kind: 'human', id: h.adminUserId },
        actor: toStoragePolicyActor(h.adminActor),
        serverMode: true,
      },
      h.adminCaller
    );
    expect(replayed.outcome).toBe('active');
    expect(replayed.replayed).toBe(true);
    expect(replayed.revisionId).toBe(first.revisionId);
    expect(await freshCredential()).toEqual(live);
    await expect(substitutedApproval()).rejects.toMatchObject({ code: 'idempotency_key_conflict' });

    // 2. Same requestId with changed semantic input returns idempotency_key_conflict!
    await expect(
      service.publish(
        h.dataRoot,
        'policy',
        { kind: 'server' },
        {
          requestId,
          expectedHeadRevisionId: head0.headRevisionId,
          proposed: docDifferent,
          rationale: 'Changed request',
          reviewContextDigest: originalReview,
          proposer: { kind: 'human', id: h.adminUserId },
          actor: toStoragePolicyActor(h.adminActor),
          serverMode: true,
        },
        h.adminCaller
      )
    ).rejects.toMatchObject({ code: 'idempotency_key_conflict' });

    // 3. Incomplete/damaged evidence returns recovery_required BEFORE mismatch!
    await shutdownAllCoreStorageClients();
    const damageDb = new Database(coreDbPath(h.dataRoot));
    damageDb.pragma('foreign_keys = OFF');
    damageDb.prepare('DELETE FROM audit_events WHERE audit_event_id = ?').run(first.auditEventId);
    damageDb.close();

    await expect(
      service.publish(
        h.dataRoot,
        'policy',
        { kind: 'server' },
        {
          requestId,
          expectedHeadRevisionId: head0.headRevisionId,
          proposed: docDifferent,
          rationale: 'Changed request over damaged evidence',
          reviewContextDigest: originalReview,
          proposer: { kind: 'human', id: h.adminUserId },
          actor: toStoragePolicyActor(h.adminActor),
          serverMode: true,
        },
        h.adminCaller
      )
    ).rejects.toMatchObject({ code: 'recovery_required' });
  });

  it('A-POL-33/34: stopped Workspace publication claims one unused approval and answers its original retry', async () => {
    const h = createHarness();
    cleanups.push(h.close);
    const scope = { kind: 'workspace', workspaceId: h.sharedWorkspaceId } as const;
    const { headRevisionId } = await createRevisionService().readHead(
      h.dataRoot,
      'policy',
      scope,
      h.adminCaller
    );
    const threadId = allocateEntityId('th');
    const proposed: PolicyDocumentV1 = {
      schemaVersion: 1,
      statements: [
        workspaceManagedBoundary('offline-boundary', h.sharedWorkspaceId, threadId, h.adminUserId),
      ],
    };
    const rationale = 'Emergency Workspace restriction';
    const reviewContextDigest = await review(h, headRevisionId, proposed, rationale, {
      workspace: true,
    });
    await shutdownAllCoreStorageClients();
    mkdirSync(join(h.dataRoot, 'config'), { recursive: true });
    writeFileSync(
      join(h.dataRoot, 'config', 'server.jsonc'),
      JSON.stringify({ schemaVersion: 1, mode: 'server' })
    );
    const approvalRequestId = insertApprovedWorkspaceGate(
      h.sharedWorkspaceDbPath,
      h.sharedWorkspaceId,
      threadId,
      h.adminUserId,
      h.secondAdminActor,
      headRevisionId,
      proposed,
      reviewContextDigest
    );
    const db = new Database(h.sharedWorkspaceDbPath);
    try {
      db.prepare(
        `INSERT INTO control_threads (id, workspace_id, status, schema_version, revision, record_json) VALUES (?, ?, 'active', 1, 1, '{}')`
      ).run(threadId, h.sharedWorkspaceId);
      db.prepare(`UPDATE pending_requests SET claim='unclaimed' WHERE request_id=?`).run(
        approvalRequestId
      );
    } finally {
      db.close();
    }
    const request = {
      dataRoot: h.dataRoot,
      scope,
      requestId: randomUUID(),
      expectedHeadRevisionId: headRevisionId,
      proposed,
      rationale,
      actor: toStoragePolicyActor(h.adminActor),
      decidingActor: toStoragePolicyActor(h.secondAdminActor),
      approvalRequestId,
      humanConfirmation: 'APPLY WORKSPACE RESOURCE POLICY',
      reviewContextDigest,
      confirmation: {
        scope,
        baseRevisionId: headRevisionId,
        proposedContentDigest: policyDigest(proposed),
        reason: rationale,
      },
    };
    const wrongCredential = {
      ...request,
      actor: {
        kind: 'token' as const,
        userId: h.adminUserId,
        tokenScope: 'server-admin' as const,
        tokenId: allocateEntityId('tok'),
      },
    };
    const published = await applyPolicyOffline(request);
    expect(published.outcome).toBe('active');
    await expect(applyPolicyOffline(wrongCredential)).rejects.toMatchObject({ status: 403 });
    expect(await applyPolicyOffline(request)).toEqual({ ...published, replayed: true });
    const check = new Database(h.sharedWorkspaceDbPath, { readonly: true });
    try {
      expect(
        check
          .prepare('SELECT claim, disposition FROM pending_requests WHERE request_id=?')
          .get(approvalRequestId)
      ).toEqual({ claim: 'finished', disposition: 'approved-executed' });
      expect(
        check
          .prepare('SELECT COUNT(*) FROM policy_revisions WHERE approval_request_id=?')
          .pluck()
          .get(approvalRequestId)
      ).toBe(1);
    } finally {
      check.close();
    }
  });

  it('runs offline break-glass apply only when Core is stopped with exclusive lock, exact confirmation, and eligible admin authority', async () => {
    const h = createHarness();
    cleanups.push(h.close);
    const service = createRevisionService();

    const head0 = await service.readHead<PolicyDocumentV1>(
      h.dataRoot,
      'policy',
      { kind: 'server' },
      h.adminCaller
    );
    await shutdownAllCoreStorageClients();

    const docRecovery: PolicyDocumentV1 = {
      schemaVersion: 1,
      statements: [serverProhibition('offline-ban', h.adminUserId, h.memberUserId)],
    };
    const proposedDigest = policyDigest(docRecovery);
    mkdirSync(join(h.dataRoot, 'config'), { recursive: true });
    writeFileSync(
      join(h.dataRoot, 'config', 'server.jsonc'),
      JSON.stringify({ schemaVersion: 1, mode: 'server' })
    );
    const recoveryReview = await review(
      h,
      head0.headRevisionId,
      docRecovery,
      'Audited offline break-glass recovery'
    );
    const memberReview = await review(
      h,
      head0.headRevisionId,
      docRecovery,
      'Non-admin offline attempt',
      { userId: h.memberUserId }
    );
    await shutdownAllCoreStorageClients();

    // 1. Refuses when Core / Data Root lock is already held!
    const lock = acquireDataRootLock(h.dataRoot, { bootId: `test-lock-${randomUUID()}` });
    try {
      await expect(
        applyPolicyOffline({
          dataRoot: h.dataRoot,
          scope: { kind: 'server' },
          requestId: randomUUID(),
          expectedHeadRevisionId: head0.headRevisionId,
          proposed: docRecovery,
          rationale: 'Offline recovery',
          actor: toStoragePolicyActor(h.adminActor),
          reviewContextDigest: recoveryReview,
          confirmation: {
            scope: { kind: 'server' },
            baseRevisionId: head0.headRevisionId,
            proposedContentDigest: proposedDigest,
            reason: 'Emergency offline recovery',
          },
        })
      ).rejects.toMatchObject({ code: 'data_root_locked' });
    } finally {
      lock.release();
    }

    // 2. Refuses mismatched confirmation digest!
    await expect(
      applyPolicyOffline({
        dataRoot: h.dataRoot,
        scope: { kind: 'server' },
        requestId: randomUUID(),
        expectedHeadRevisionId: head0.headRevisionId,
        proposed: docRecovery,
        rationale: 'Offline recovery',
        actor: toStoragePolicyActor(h.adminActor),
        reviewContextDigest: recoveryReview,
        confirmation: {
          scope: { kind: 'server' },
          baseRevisionId: head0.headRevisionId,
          proposedContentDigest: `sha256:${'0'.repeat(64)}`,
          reason: 'Mismatched digest',
        },
      })
    ).rejects.toMatchObject({ code: 'invalid_request' });

    await expect(
      applyPolicyOffline({
        dataRoot: h.dataRoot,
        scope: { kind: 'server' },
        requestId: randomUUID(),
        expectedHeadRevisionId: head0.headRevisionId,
        proposed: docRecovery,
        rationale: 'Non-admin offline attempt',
        actor: { kind: 'local', userId: h.memberUserId },
        reviewContextDigest: memberReview,
        confirmation: {
          scope: { kind: 'server' },
          baseRevisionId: head0.headRevisionId,
          proposedContentDigest: proposedDigest,
          reason: 'Non-admin offline attempt',
        },
      })
    ).rejects.toMatchObject({ code: 'deployment_admin_required' });

    // 3. Refuses non-admin actor even with Data Root lock!
    await expect(
      applyPolicyOffline({
        dataRoot: h.dataRoot,
        scope: { kind: 'server' },
        requestId: randomUUID(),
        expectedHeadRevisionId: head0.headRevisionId,
        proposed: docRecovery,
        rationale: 'Non-admin offline attempt',
        actor: toStoragePolicyActor(h.memberActor),
        reviewContextDigest: memberReview,
        confirmation: {
          scope: { kind: 'server' },
          baseRevisionId: head0.headRevisionId,
          proposedContentDigest: proposedDigest,
          reason: 'Unauthorized',
        },
      })
    ).rejects.toMatchObject({ code: 'deployment_admin_required' });

    // 4. Succeeds when stopped with eligible admin and exact confirmation, leaving active revision in Core SQLite!
    const applied = await applyPolicyOffline({
      dataRoot: h.dataRoot,
      scope: { kind: 'server' },
      requestId: randomUUID(),
      expectedHeadRevisionId: head0.headRevisionId,
      proposed: docRecovery,
      rationale: 'Audited offline break-glass recovery',
      actor: toStoragePolicyActor(h.adminActor),
      reviewContextDigest: recoveryReview,
      confirmation: {
        scope: { kind: 'server' },
        baseRevisionId: head0.headRevisionId,
        proposedContentDigest: proposedDigest,
        reason: 'Audited offline break-glass recovery',
      },
    });
    expect(applied.outcome).toBe('active');

    const headAfter = await service.readHead<PolicyDocumentV1>(
      h.dataRoot,
      'policy',
      { kind: 'server' },
      h.adminCaller
    );
    expect(headAfter.headRevisionId).toBe(applied.revisionId);
    expect(headAfter.revision.document.statements.map((s) => s.id)).toEqual(['offline-ban']);
  });

  it('A-POL-33/91: refuses even an inactive Goal delegation on standing import without dropping the source', async () => {
    const h = createHarness({ skipInitialPolicy: true });
    cleanups.push(h.close);
    const workspaceId = h.sharedWorkspaceId;
    const delegation: PolicyDocumentV1['statements'][number] = {
      id: 'goal-domain',
      kind: 'delegation',
      state: 'inactive',
      purpose: 'goal-domain',
      author: { kind: 'human', id: h.adminUserId },
      authority: { kind: 'human', userId: h.adminUserId },
      authoredAt: PAST,
      delegate: { kind: 'agent', id: 'goal-coordinator' },
      source: {
        workspaceId,
        goalId: 'goal',
        intentRevision: 2,
        commandRequestId: randomUUID(),
        rootCardId: null,
      },
      scope: {
        subjects: [{ kind: 'agent', id: 'design-worker' }],
        actions: ['turn.run'],
        resources: [{ kind: 'mcp-tool', workspaceId, serverId: 'issues', toolName: 'read' }],
      },
      lifetime: { anchor: { owner: { kind: 'workspace', workspaceId }, kind: 'goal', id: 'goal' } },
    };
    const document = { schemaVersion: 1 as const, statements: [delegation] };
    expect(validatePolicyDocument(document)).toEqual(document);
    const source = JSON.stringify({ schemaVersion: 1, policy: { mediation: document } });
    mkdirSync(join(h.dataRoot, 'config'), { recursive: true });
    const path = join(h.dataRoot, 'config', 'server.jsonc');
    writeFileSync(path, source);
    await expect(
      runStoppedPolicyUpgrade(h.dataRoot, { verifiedBackupId: 'drb_goal_document' })
    ).rejects.toMatchObject({
      code: 'recovery_required',
      message: 'Legacy Server Policy mediation document is invalid; refusing conversion.',
    });
    expect(readFileSync(path, 'utf8')).toBe(source);
    const db = new Database(coreDbPath(h.dataRoot), { readonly: true });
    try {
      expect(db.prepare('SELECT COUNT(*) FROM policy_revisions').pluck().get()).toBe(0);
      expect(
        db
          .prepare('SELECT COUNT(*) FROM sqlite_schema WHERE name=?')
          .pluck()
          .get('policy_revision_delegations')
      ).toBe(0);
    } finally {
      db.close();
    }
  });

  it('converts a1 roots offline distinguishing untouched shipped-defaults from explicit empty admitted-import, refuses damaged/unadmitted sources, verifies interrupted restart, and retires legacy policy.mediation', async () => {
    // Case A: untouched root -> origin = 'shipped-defaults'
    const hUntouched = createHarness({ skipInitialPolicy: true });
    cleanups.push(hUntouched.close);
    await shutdownAllCoreStorageClients();

    mkdirSync(join(hUntouched.dataRoot, 'config'), { recursive: true });
    writeFileSync(
      join(hUntouched.dataRoot, 'config', 'server.jsonc'),
      JSON.stringify(
        { schemaVersion: 1, server: { bind: { host: '127.0.0.1', port: 4317 } } },
        null,
        2
      )
    );
    const coreListUntouched = new Database(coreDbPath(hUntouched.dataRoot), { readonly: true });
    const allUntouchedWsIds = (
      coreListUntouched.prepare('SELECT workspace_id FROM workspace_registry').all() as {
        workspace_id: string;
      }[]
    ).map((r) => r.workspace_id);
    coreListUntouched.close();
    for (const wsId of allUntouchedWsIds) {
      mkdirSync(join(hUntouched.dataRoot, 'workspaces', wsId, 'config'), { recursive: true });
      writeFileSync(
        join(hUntouched.dataRoot, 'workspaces', wsId, 'config', 'workspace.jsonc'),
        JSON.stringify({ schemaVersion: 1, workspace: { name: `WS-${wsId}` } }, null, 2)
      );
    }

    const untouchedReport = await runStoppedPolicyUpgrade(hUntouched.dataRoot, {
      verifiedBackupId: 'drb_test_untouched',
      retireLegacySections: true,
    });
    expect(untouchedReport.server.origin).toBe('shipped-defaults');
    expect(untouchedReport.server.alreadyCommitted).toBe(false);

    // Restarting upgrade verifies already-converted scopes idempotently!
    const restartedReport = await runStoppedPolicyUpgrade(hUntouched.dataRoot, {
      verifiedBackupId: 'drb_test_untouched',
      retireLegacySections: true,
    });
    expect(restartedReport.server.alreadyCommitted).toBe(true);

    // Case B: explicitly emptied admitted Server Policy -> origin = 'admitted-import' (NOT shipped-defaults!)
    // AND Workspace with legacy policy.mediation -> converted and legacy mediation retired while preserving workspace.name!
    const hExplicitEmpty = createHarness({ skipInitialPolicy: true });
    cleanups.push(hExplicitEmpty.close);
    await shutdownAllCoreStorageClients();

    // Seed an admitted policy.write decision for EMPTY_POLICY_DOCUMENT in Core DB.
    const coreExplicit = new Database(coreDbPath(hExplicitEmpty.dataRoot));
    const allExplicitWsIds = (
      coreExplicit.prepare('SELECT workspace_id FROM workspace_registry').all() as {
        workspace_id: string;
      }[]
    ).map((r) => r.workspace_id);
    const decisionId = allocateEntityId('pd');
    coreExplicit
      .prepare(
        `INSERT INTO permission_decisions (
           decision_id, schema_version, owner_scope, workspace_id,
           policy_engine_version, policy_snapshot_id, subject_summary_json,
           action, resource_summary_json, context_summary_json, result,
           reason_code, enforcement_point, mediation_json, evaluated_rules_json,
           required_approval_kind, approval_id, audit_event_id, created_at
         ) VALUES (?, 1, 'server', NULL, 'nanocore-policy:v1', ?, ?, 'workspace.configure', ?, ?, 'allow', 'granted', 'policy.write@decide', NULL, NULL, NULL, NULL, NULL, ?)`
      )
      .run(
        decisionId,
        policyDigest(EMPTY_POLICY_DOCUMENT),
        JSON.stringify({
          principal: { kind: 'human', id: hExplicitEmpty.adminUserId },
          responsibleHumanId: hExplicitEmpty.adminUserId,
        }),
        JSON.stringify({
          kind: 'policy',
          policyRevision: policyDigest(EMPTY_POLICY_DOCUMENT),
        }),
        JSON.stringify({ operation: 'policy.write', requestId: randomUUID() }),
        PAST
      );
    coreExplicit.close();

    mkdirSync(join(hExplicitEmpty.dataRoot, 'config'), { recursive: true });
    writeFileSync(
      join(hExplicitEmpty.dataRoot, 'config', 'server.jsonc'),
      JSON.stringify(
        {
          schemaVersion: 1,
          server: { bind: { host: '127.0.0.1', port: 4317 } },
          policy: { mediation: EMPTY_POLICY_DOCUMENT },
        },
        null,
        2
      )
    );
    const threadId = allocateEntityId('th');
    for (const wsId of allExplicitWsIds) {
      mkdirSync(join(hExplicitEmpty.dataRoot, 'workspaces', wsId, 'config'), { recursive: true });
      if (wsId === hExplicitEmpty.sharedWorkspaceId) {
        writeFileSync(
          join(hExplicitEmpty.dataRoot, 'workspaces', wsId, 'config', 'workspace.jsonc'),
          JSON.stringify(
            {
              schemaVersion: 1,
              requiredFeatures: ['openkit.workspace-resource-policy.v1'],
              workspace: {
                name: 'Preserved Workspace',
                policy: {
                  mediation: {
                    schemaVersion: 1,
                    statements: [
                      workspaceManagedBoundary(
                        'legacy-mb',
                        hExplicitEmpty.sharedWorkspaceId,
                        threadId,
                        hExplicitEmpty.adminUserId
                      ),
                    ],
                  },
                },
              },
            },
            null,
            2
          )
        );
      } else {
        writeFileSync(
          join(hExplicitEmpty.dataRoot, 'workspaces', wsId, 'config', 'workspace.jsonc'),
          JSON.stringify({ schemaVersion: 1, workspace: { name: `WS-${wsId}` } }, null, 2)
        );
      }
    }

    // A deferred constraint fails at COMMIT, after all revision and Audit inserts have run.
    const serverSource = join(hExplicitEmpty.dataRoot, 'config', 'server.jsonc');
    const original = readFileSync(serverSource, 'utf8');
    const interrupted = new Database(coreDbPath(hExplicitEmpty.dataRoot));
    try {
      interrupted.exec(`CREATE TABLE fail_commit (id TEXT REFERENCES users(id) DEFERRABLE INITIALLY DEFERRED);
        CREATE TRIGGER interrupt_conversion AFTER INSERT ON policy_heads BEGIN
          INSERT INTO fail_commit VALUES ('missing');
        END;`);
    } finally {
      interrupted.close();
    }
    await expect(
      runStoppedPolicyUpgrade(hExplicitEmpty.dataRoot, { verifiedBackupId: 'drb_test_explicit' })
    ).rejects.toThrow(/FOREIGN KEY constraint failed/i);
    expect(readFileSync(serverSource, 'utf8')).toBe(original);
    const resumed = new Database(coreDbPath(hExplicitEmpty.dataRoot));
    try {
      expect(resumed.prepare('SELECT count(*) FROM policy_heads').pluck().get()).toBe(0);
      resumed.exec('DROP TRIGGER interrupt_conversion; DROP TABLE fail_commit;');
    } finally {
      resumed.close();
    }
    const explicitReport = await runStoppedPolicyUpgrade(hExplicitEmpty.dataRoot, {
      verifiedBackupId: 'drb_test_explicit',
      retireLegacySections: true,
    });
    expect(explicitReport.server.origin).toBe('admitted-import');
    expect(explicitReport.server.alreadyCommitted).toBe(false);

    // Verify typed import provenance columns (no source_evidence_json) and retired legacy policy.mediation!
    const coreCheck = new Database(coreDbPath(hExplicitEmpty.dataRoot), { readonly: true });
    try {
      const revRow = coreCheck
        .prepare(
          `SELECT origin, source_identity, source_format, source_digest, source_decision_id
           FROM policy_revisions WHERE revision_id = ?`
        )
        .get(explicitReport.server.revisionId) as Record<string, string | null>;
      expect(revRow.origin).toBe('admitted-import');
      expect(revRow.source_format).toBe('legacy-server-jsonc-v1');
      expect(revRow.source_decision_id).toBe(decisionId);
    } finally {
      coreCheck.close();
    }

    const retiredServer = JSON.parse(
      readFileSync(join(hExplicitEmpty.dataRoot, 'config', 'server.jsonc'), 'utf8')
    ) as Record<string, unknown>;
    expect(retiredServer.server).toEqual({ bind: { host: '127.0.0.1', port: 4317 } });
    expect(
      (retiredServer.policy as Record<string, unknown> | undefined)?.mediation
    ).toBeUndefined();

    const retiredWs = JSON.parse(
      readFileSync(
        join(
          hExplicitEmpty.dataRoot,
          'workspaces',
          hExplicitEmpty.sharedWorkspaceId,
          'config',
          'workspace.jsonc'
        ),
        'utf8'
      )
    ) as { workspace: Record<string, unknown> };
    expect(retiredWs.workspace.name).toBe('Preserved Workspace');
    expect(
      (retiredWs.workspace.policy as Record<string, unknown> | undefined)?.mediation
    ).toBeUndefined();

    // Case C: unadmitted non-empty Server Policy in server.jsonc MUST refuse conversion (never invent defaults)!
    const hUnadmitted = createHarness({ skipInitialPolicy: true });
    cleanups.push(hUnadmitted.close);
    await shutdownAllCoreStorageClients();
    mkdirSync(join(hUnadmitted.dataRoot, 'config'), { recursive: true });
    writeFileSync(
      join(hUnadmitted.dataRoot, 'config', 'server.jsonc'),
      JSON.stringify(
        {
          schemaVersion: 1,
          policy: {
            mediation: {
              schemaVersion: 1,
              statements: [
                serverProhibition(
                  'unadmitted-ban',
                  hUnadmitted.adminUserId,
                  hUnadmitted.memberUserId
                ),
              ],
            },
          },
        },
        null,
        2
      )
    );
    await expect(
      runStoppedPolicyUpgrade(hUnadmitted.dataRoot, { verifiedBackupId: 'drb_test_unadmitted' })
    ).rejects.toThrow(/unadmitted|admitted/iu);
  });
});
