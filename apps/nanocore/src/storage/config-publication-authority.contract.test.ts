import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { applyControlBetterAuthInTx } from '../auth/better-auth-native.js';
import {
  insertOpenKitAccessTokenRecordInTx,
  revokeOpenKitAccessTokenRecordInTx,
} from '../auth/identity-tx.js';
import { applyUserDisableInTx } from '../auth/user-disable-native.js';
import {
  agentKindDescriptor,
  userPreferencesKindDescriptor,
  workspaceSettingsKindDescriptor,
} from '../config/config-kind-descriptors.js';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import { publishConfigRevisionInTx, readConfigHeadInTx } from '../config/config-spine-sql.js';
import {
  authorizeConfigPublicationInTx,
  type ConfigPublicationAuthorityInput,
  type ConfigPublicationMember,
} from '../policy/config-publication-authority.js';
import { ensureInitialPolicyRevisionInTx } from '../policy/policy-revision-kind.js';
import { writePublishedPolicyRevisionInTx } from '../policy/policy-revision-sql.js';
import { recordProductPermissionDecisionInTx } from '../policy/policy-storage.js';
import {
  asReadOnlyTx,
  controlStoreFor,
  type StorageReadTx,
  type StorageWriteTx,
} from './control-store.js';
import type { StorageReadContext } from './core-write-operation-table.js';
import { userDbPath } from './fs-layout.js';
import {
  readRevisionGenerationContextInTx,
  writeInstallationAuditIdInTx,
} from './installation-audit.js';
import {
  addUserDatabase,
  createStorageFixture,
  type StorageFixture,
} from './test-support/storage-fixture.js';

const fixtures: StorageFixture[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const fixture of fixtures.splice(0)) await fixture.close();
});

const key = {
  scopeKind: 'server',
  ownerId: 'server',
  kind: 'agent',
  instanceId: 'agent_used',
} as const;
function setup() {
  const userId = allocateEntityId('usr');
  const sessionId = allocateEntityId('auth');
  const adminTokenId = allocateEntityId('tok');
  const fixture = createStorageFixture([userId]);
  fixtures.push(fixture);
  const { core, workspace, workspaceId } = fixture;
  const now = new Date();
  const expires = now.getTime() + 60_000;
  core
    .prepare(
      `INSERT INTO users(id, display_name, email, status, kind, personal_workspace_id) VALUES (?, 'Admin', 'admin@example.test', 'active', 'human', ?)`
    )
    .run(userId, workspaceId);
  core
    .prepare(
      `INSERT INTO session(id, user_id, expires_at, token, created_at, updated_at) VALUES (?,?,?,?,?,?)`
    )
    .run(sessionId, userId, expires, randomUUID(), now.getTime(), now.getTime());
  const store = controlStoreFor(core);
  store.write((tx) => {
    insertOpenKitAccessTokenRecordInTx(tx, {
      tokenId: adminTokenId,
      ownerUserId: userId,
      tokenHash: 'a'.repeat(64),
      scope: 'server-admin',
      workspaceIds: [],
      issuerRef: null,
      issuedAt: now.toISOString(),
      expiresAt: new Date(expires + 60_000).toISOString(),
    });
    const auditEventId = allocateEntityId('aud');
    appendAuditEvent(
      tx,
      prepareAuditEvent({
        auditEventId,
        action: 'core.initialize',
        actor: null,
        summary: 'Initialized Core.',
        now,
        outcome: 'succeeded',
      })
    );
    writeInstallationAuditIdInTx(tx, { auditEventId, now: now.toISOString() });
    ensureInitialPolicyRevisionInTx(tx, { kind: 'server' });
  });
  controlStoreFor(workspace).write((tx) =>
    ensureInitialPolicyRevisionInTx(tx, { kind: 'workspace', workspaceId })
  );
  const input: ConfigPublicationAuthorityInput = {
    actor: { kind: 'session', userId, sessionId, adminTokenId },
    actorRef: { kind: 'user', id: userId },
    caller: { kind: 'user', userId, isDeploymentAdministrator: true },
    serverMode: true,
    operation: 'config.apply',
    scopeKind: 'server',
    ownerId: 'server',
    key,
    requestId: randomUUID(),
  };
  const { document } = agentKindDescriptor.parseDocument(
    {
      schemaVersion: 2,
      id: key.instanceId,
      displayName: 'Used Agent',
      models: { preferredLogicalModelId: 'direct-core', allowedLogicalModelIds: ['direct-core'] },
      runtime: {
        adapter: 'codex',
        kind: 'codex',
        binaries: [
          { id: 'openkit-worker-shim', path: '/usr/local/bin/openkit-worker-shim' },
          { id: 'node', path: '/usr/local/bin/node' },
        ],
        image: {
          kind: 'reference',
          ref: 'openkit/worker-runtimes:dev',
          pullPolicy: 'if-not-present',
        },
      },
      workspace: { root: '.' },
    },
    key
  );
  const member: ConfigPublicationMember = {
    key,
    action: 'create',
    expectedRevisionId: null,
    documentDigest: agentKindDescriptor.computeDocumentDigest(document),
    widening: agentKindDescriptor.diff({ key, base: null, next: document, remove: false }).widening,
    removesChannelRefusal: false,
    rollbackSourceRevisionId: null,
    targetGeneration: store.read(
      (tx) => readRevisionGenerationContextInTx(tx, []).generationDigest
    ),
    inputHash: policyDigest([input.requestId, key, document]),
    dependenciesDigest: policyDigest(document.models),
  };
  return { fixture, store, expires, input, member, document, adminTokenId, userId };
}

function context(tx: StorageWriteTx): StorageReadContext {
  return { scope: 'core', generation: undefined, dbKey: 'core', tx: asReadOnlyTx(tx) };
}

// A-EVD-7–9, S2 §4.8: inspect the persisted links, not only the IDs the writer returned.
it('binds a real Agent revision to its own decision, actor, reviewed effects and reciprocal Audit', () => {
  const { fixture, store, input, member, document } = setup();
  let beforeCommit: () => void;
  store.write(
    (tx) => {
      const ctx = context(tx);
      const grant = authorizeConfigPublicationInTx(ctx, input);
      grant.check(member);
      const now = new Date().toISOString();
      publishConfigRevisionInTx(tx, agentKindDescriptor, {
        key,
        document,
        expectedReadSet: {
          expectedRevision: null,
          targetGeneration: member.targetGeneration,
          dependencies: [],
        },
        resolvedDependencies: [],
        proposer: input.actorRef,
        reason: 'Create the selected Agent',
        publishedAt: now,
        targetGeneration: member.targetGeneration,
        requestKey: input.requestId,
        inputHash: member.inputHash,
        recordDecision: () => grant.record({ ...ctx, tx, readTx: ctx.tx, now }, member),
      });
      beforeCommit = grant.beforeCommit;
    },
    { beforeCommit: () => beforeCommit() }
  );
  const joined = fixture.core
    .prepare(`SELECT d.result,d.resource_summary_json,d.context_summary_json,a.request_id,a.authentication_json,a.action
    FROM config_revisions r JOIN permission_decisions d ON d.decision_id=r.decision_id
    JOIN audit_events a ON a.audit_event_id=r.audit_event_id AND a.permission_decision_id=d.decision_id AND d.audit_event_id=a.audit_event_id
    WHERE r.request_key=? AND d.owner_scope='server' AND r.input_hash=? AND r.document_digest=?`)
    .all(input.requestId, member.inputHash, member.documentDigest) as Record<string, string>[];
  expect(joined).toHaveLength(1);
  const row = joined[0]!;
  expect(row).toMatchObject({
    result: 'allow',
    request_id: input.requestId,
    action: input.operation,
  });
  expect(JSON.parse(row.authentication_json!)).toEqual({
    credentialKind: 'session',
    credentialId: input.actor.sessionId,
  });
  expect(JSON.parse(row.resource_summary_json!)).toMatchObject({
    key,
    action: 'create',
    documentDigest: member.documentDigest,
    widening: member.widening,
  });
  expect(JSON.parse(row.context_summary_json!)).toMatchObject({
    inputHash: member.inputHash,
    targetGeneration: member.targetGeneration,
    dependenciesDigest: member.dependenciesDigest,
  });
});

it.each(['expiry', 'revocation', 'second member'] as const)(
  'rolls back decision and Audit on %s after pre-state approval',
  (failure) => {
    const { fixture, store, input, member, expires, adminTokenId } = setup();
    vi.useFakeTimers({ toFake: ['Date'] });
    let recorded = 0;
    let beforeCommit: () => void;
    expect(() =>
      store.write(
        (tx) => {
          const ctx = context(tx);
          const grant = authorizeConfigPublicationInTx(ctx, {
            ...input,
            operation: 'config.bundle-apply',
            key: null,
          });
          const second = { ...member, key: { ...key, instanceId: 'agent_other' } };
          grant.check(member);
          grant.check(second);
          const write = { ...ctx, tx, readTx: ctx.tx, now: new Date().toISOString() };
          grant.record(write, member);
          recorded++;
          grant.record(
            write,
            failure === 'second member'
              ? { ...second, dependenciesDigest: policyDigest('changed') }
              : second
          );
          recorded++;
          expect(tx.all('SELECT decision_id FROM permission_decisions')).toHaveLength(2);
          grant.beforeCommit();
          if (failure === 'expiry') vi.setSystemTime(expires);
          if (failure === 'revocation')
            revokeOpenKitAccessTokenRecordInTx(tx, adminTokenId, new Date());
          beforeCommit = grant.beforeCommit;
        },
        { beforeCommit: () => beforeCommit() }
      )
    ).toThrow(
      expect.objectContaining({
        code: 'forbidden',
        diagnostic: expect.objectContaining({
          check:
            failure === 'expiry'
              ? 'config-publication-caller'
              : failure === 'revocation'
                ? 'config-publication-credential'
                : 'config-publication-unchecked',
        }),
      })
    );
    expect(recorded).toBe(failure === 'second member' ? 1 : 2);
    expect(fixture.core.prepare('SELECT 1 FROM permission_decisions').all()).toEqual([]);
    expect(
      fixture.core.prepare('SELECT 1 FROM audit_events WHERE request_id=?').all(input.requestId)
    ).toEqual([]);
  }
);

it('rechecks the exact single-key Supply entry and the presented credential before a replay lookup', () => {
  const { store, input, userId, adminTokenId } = setup();
  const bearer: ConfigPublicationAuthorityInput = {
    ...input,
    actor: {
      kind: 'token',
      userId,
      tokenId: adminTokenId,
      tokenScope: 'server-admin',
      tokenWorkspaceIds: [],
    },
    actorRef: { kind: 'integration', id: adminTokenId, responsibleUserId: userId },
  };
  store.write((tx) => {
    const ctx = context(tx);
    authorizeConfigPublicationInTx(ctx, bearer);
    const supply = { ...key, kind: 'provider' as const, instanceId: 'direct' };
    expect(() => authorizeConfigPublicationInTx(ctx, { ...bearer, key: supply })).toThrow(
      expect.objectContaining({ code: 'forbidden' })
    );
    authorizeConfigPublicationInTx(ctx, { ...input, key: supply });
    revokeOpenKitAccessTokenRecordInTx(tx, adminTokenId, new Date());
    expect(() => authorizeConfigPublicationInTx(ctx, bearer)).toThrow(
      expect.objectContaining({ code: 'forbidden' })
    );
    expect(tx.get('SELECT 1 FROM permission_decisions')).toBeUndefined();
  });
});

it('refuses stale reviewed generations, mismatched actor and credential, unverified member effects and a substituted rollback', () => {
  const { store, input, member } = setup();
  store.write((tx) => {
    const ctx = context(tx);
    for (const patch of [
      { actorRef: { kind: 'user' as const, id: allocateEntityId('usr') } },
      { actor: { ...input.actor, adminTokenId: allocateEntityId('tok') } },
      { actor: { kind: 'local' as const, userId: input.actor.userId } },
      { key: null },
    ]) {
      expect(() => authorizeConfigPublicationInTx(ctx, { ...input, ...patch })).toThrow();
    }
    const grant = authorizeConfigPublicationInTx(ctx, input);
    expect(() =>
      grant.check({ ...member, targetGeneration: policyDigest('previous installation') })
    ).toThrow();
    expect(() => grant.check({ ...member, key: { ...key, instanceId: 'agent_other' } })).toThrow();
    grant.check(member);
    const write = { ...ctx, tx, readTx: ctx.tx, now: new Date().toISOString() };
    for (const change of [
      { widening: !member.widening },
      { action: 'rollback' as const, rollbackSourceRevisionId: 'other' },
      { documentDigest: policyDigest('changed') },
    ]) {
      expect(() => grant.record(write, { ...member, ...change })).toThrow();
    }
    expect(tx.get('SELECT 1 FROM permission_decisions')).toBeUndefined();
  });
});

it.each(['workspace', 'user'] as const)(
  'writes the reciprocal pair only in the selected %s database',
  (scopeKind) => {
    const { fixture, store, input, member, userId } = setup();
    const workspace = scopeKind === 'workspace';
    const ownerId = workspace ? fixture.workspaceId : userId;
    if (!workspace) addUserDatabase(fixture, userId);
    const db = workspace ? fixture.workspace : new Database(userDbPath(fixture.dataRoot, userId));
    const target = {
      scopeKind,
      ownerId,
      kind: workspace ? ('workspace.settings' as const) : ('user.preferences' as const),
      instanceId: 'default',
    };
    try {
      store.read((coreTx) =>
        controlStoreFor(db).write((tx) => {
          const ctx = {
            tx: asReadOnlyTx(tx),
            coreTx,
            scope: scopeKind,
            dbKey: `${scopeKind}:${ownerId}`,
            generation: workspace ? 1 : undefined,
          };
          const command = { ...input, scopeKind, ownerId, key: target };
          if (workspace)
            expect(() =>
              authorizeConfigPublicationInTx({ ...ctx, generation: 2 }, command)
            ).toThrow(expect.objectContaining({ code: 'forbidden' }));
          const grant = authorizeConfigPublicationInTx(ctx, command);
          const change = {
            ...member,
            key: target,
            targetGeneration: readRevisionGenerationContextInTx(coreTx, workspace ? [ownerId] : [])
              .generationDigest,
          };
          grant.check(change);
          grant.record({ ...ctx, tx, readTx: ctx.tx, now: new Date().toISOString() }, change);
          grant.beforeCommit();
        })
      );
      expect(
        db
          .prepare(
            `SELECT d.owner_scope,a.request_id FROM permission_decisions d JOIN audit_events a ON a.permission_decision_id=d.decision_id AND a.audit_event_id=d.audit_event_id`
          )
          .all()
      ).toEqual([{ owner_scope: scopeKind, request_id: input.requestId }]);
      expect(fixture.core.prepare('SELECT 1 FROM permission_decisions').all()).toEqual([]);
    } finally {
      if (!workspace) db.close();
    }
  }
);

function toReadOnlyConfigSql(tx: StorageReadTx): ConfigSqlHandle {
  return {
    get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      tx.get<T>(sql, ...params),
    all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      tx.all<T>(sql, ...params),
    run: () => {
      throw new Error('Read-only config SQL handle cannot mutate.');
    },
  };
}

function setupNonAdminMember() {
  const ownerId = allocateEntityId('usr');
  const memberId = allocateEntityId('usr');
  const memberSessionId = allocateEntityId('auth');
  const memberSessionToken = randomUUID();
  const fixture = createStorageFixture([ownerId, memberId]);
  fixtures.push(fixture);
  addUserDatabase(fixture, memberId);
  const { core, workspace, workspaceId } = fixture;
  const now = new Date();
  const expires = new Date(now.getTime() + 60_000);
  const store = controlStoreFor(core);
  store.write((tx) => {
    for (const [id, name, email] of [
      [ownerId, 'Owner', 'owner@example.test'],
      [memberId, 'Member', 'member@example.test'],
    ] as const) {
      applyControlBetterAuthInTx(
        tx,
        {
          kind: 'human-create',
          requireBootstrap: false,
          record: {
            id,
            displayName: name,
            email,
            emailVerified: false,
            image: null,
            createdAt: now,
            updatedAt: now,
            kind: 'human',
            lastSeenAt: null,
            status: 'active',
            disabledAt: null,
          },
        },
        now
      );
    }
    applyControlBetterAuthInTx(
      tx,
      {
        kind: 'session-create',
        record: {
          id: memberSessionId,
          userId: memberId,
          token: memberSessionToken,
          expiresAt: expires,
          createdAt: now,
          updatedAt: now,
        },
      },
      now
    );
    const auditEventId = allocateEntityId('aud');
    appendAuditEvent(
      tx,
      prepareAuditEvent({
        auditEventId,
        action: 'core.initialize',
        actor: null,
        summary: 'Initialized Core.',
        now,
        outcome: 'succeeded',
      })
    );
    writeInstallationAuditIdInTx(tx, { auditEventId, now: now.toISOString() });
    ensureInitialPolicyRevisionInTx(tx, { kind: 'server' });
  });
  controlStoreFor(workspace).write((tx) =>
    ensureInitialPolicyRevisionInTx(tx, { kind: 'workspace', workspaceId })
  );
  return {
    fixture,
    store,
    ownerId,
    memberId,
    memberSessionId,
    memberSessionToken,
    expires: expires.getTime(),
  };
}

function publishServerProhibitionInCoreTx(
  coreTx: StorageWriteTx,
  authorId: string,
  targetUserId: string,
  action: 'workspace.configure' | 'api.call',
  container:
    | {
        readonly owner: { readonly kind: 'server' };
        readonly kind: 'server';
        readonly id: 'server';
      }
    | {
        readonly owner: { readonly kind: 'workspace'; readonly workspaceId: string };
        readonly kind: 'workspace';
        readonly id: string;
      }
): void {
  const initial = ensureInitialPolicyRevisionInTx(coreTx, { kind: 'server' });
  const nowDate = new Date();
  const publishedAt = nowDate.toISOString();
  const document = {
    schemaVersion: 1 as const,
    statements: [
      {
        id: `prohibit-${action}-${randomUUID()}`,
        kind: 'permission' as const,
        state: 'active' as const,
        effect: 'prohibit' as const,
        grant: { kind: 'ordinary' as const },
        author: { kind: 'human' as const, id: authorId },
        authority: { kind: 'human' as const, userId: authorId },
        authoredAt: publishedAt,
        scope: {
          subjects: [{ kind: 'human' as const, id: targetUserId }],
          actions: [action],
          resources: [{ kind: 'container' as const, container }],
        },
        lifetime: {
          anchor: { owner: { kind: 'server' as const }, kind: 'server' as const, id: 'server' },
        },
      },
    ],
  };
  const contentDigest = policyDigest(document);
  const revisionId = policyDigest({
    scope: { kind: 'server' },
    predecessorRevisionId: initial.revisionId,
    contentDigest,
    nonce: randomUUID(),
  });
  const auditEventId = allocateEntityId('aud');
  const decisionId = allocateEntityId('pd');
  const requestKey = randomUUID();
  appendAuditEvent(
    coreTx,
    prepareAuditEvent({
      auditEventId,
      workspaceId: null,
      category: 'approval',
      action: 'policy.write',
      actor: { kind: 'user', id: authorId },
      resource: 'policy:server',
      outcome: 'succeeded',
      severity: 'info',
      permissionDecisionId: decisionId,
      summary: 'Published server Policy prohibition before commit.',
      occurredAt: nowDate,
      now: nowDate,
    })
  );
  recordProductPermissionDecisionInTx(coreTx, {
    ownerScope: 'server',
    workspaceId: null,
    decision: {
      decisionId,
      action: 'workspace.configure',
      result: 'allow',
      reasonCode: 'granted',
      policyEngineVersion: 'nanocore-policy:v1',
      policySnapshotId: initial.revisionId,
      subjectSummary: { principal: { kind: 'human', id: authorId } },
      resourceSummary: { kind: 'policy', scope: { kind: 'server' }, policyRevision: contentDigest },
      contextSummary: { operation: 'policy.write', requestKey },
      enforcementPoint: 'policy.write@decide',
      auditEventId,
      now: publishedAt,
    },
  });
  writePublishedPolicyRevisionInTx(coreTx, { kind: 'server' }, initial.revisionId, {
    scope: { kind: 'server' },
    revisionId,
    predecessorRevisionId: initial.revisionId,
    origin: 'publication',
    contentDigest,
    documentSchemaVersion: 1,
    requiredFormatVersion: 1,
    document,
    initial: null,
    publication: {
      proposer: { kind: 'human', id: authorId },
      rationale: 'Prohibit standing config right before commit.',
      decisionId,
      decidingActor: { kind: 'user', id: authorId },
      requestKey,
      originalInputHash: contentDigest,
      targetGenerationDigest: initial.revisionId,
      candidate: null,
      approvalRequestId: null,
      rollbackSourceRevisionId: null,
    },
    auditEventId,
    publishedAt,
    extensions: null,
  });
}

it('commits workspace.settings/default for a non-admin member with workspace.configure and rolls back revision, decision, and Audit when authority is lost before commit', () => {
  // Allowed control: non-admin member with workspace.configure commits cleanly with reciprocal decision + Audit.
  const allowed = setupNonAdminMember();
  const allowedWsKey = {
    scopeKind: 'workspace' as const,
    ownerId: allowed.fixture.workspaceId,
    kind: 'workspace.settings' as const,
    instanceId: 'default',
  };
  const { document: wsDoc } = workspaceSettingsKindDescriptor.parseDocument(
    { schemaVersion: 2, channels: 'off' },
    allowedWsKey
  );
  const allowedReqId = randomUUID();
  const allowedInput: ConfigPublicationAuthorityInput = {
    actor: { kind: 'session', userId: allowed.memberId, sessionId: allowed.memberSessionId },
    actorRef: { kind: 'user', id: allowed.memberId },
    caller: { kind: 'user', userId: allowed.memberId, isDeploymentAdministrator: false },
    serverMode: true,
    operation: 'config.apply',
    scopeKind: 'workspace',
    ownerId: allowed.fixture.workspaceId,
    key: allowedWsKey,
    requestId: allowedReqId,
  };
  let allowedBeforeCommit: () => void;
  allowed.store.read((coreTx) =>
    controlStoreFor(allowed.fixture.workspace).write(
      (tx) => {
        const ctx: StorageReadContext = {
          tx: asReadOnlyTx(tx),
          coreTx,
          scope: 'workspace',
          dbKey: `workspace:${allowed.fixture.workspaceId}`,
          generation: 1,
        };
        const grant = authorizeConfigPublicationInTx(ctx, allowedInput);
        const memberChange: ConfigPublicationMember = {
          key: allowedWsKey,
          action: 'create',
          expectedRevisionId: null,
          documentDigest: workspaceSettingsKindDescriptor.computeDocumentDigest(wsDoc),
          widening: workspaceSettingsKindDescriptor.diff({
            key: allowedWsKey,
            base: null,
            next: wsDoc,
            remove: false,
          }).widening,
          removesChannelRefusal: false,
          rollbackSourceRevisionId: null,
          targetGeneration: readRevisionGenerationContextInTx(coreTx, [allowed.fixture.workspaceId])
            .generationDigest,
          inputHash: policyDigest([allowedReqId, allowedWsKey, wsDoc]),
          dependenciesDigest: policyDigest('workspace-settings-deps'),
        };
        grant.check(memberChange);
        const nowIso = new Date().toISOString();
        publishConfigRevisionInTx(tx, workspaceSettingsKindDescriptor, {
          key: allowedWsKey,
          document: wsDoc,
          expectedReadSet: {
            expectedRevision: null,
            targetGeneration: memberChange.targetGeneration,
            dependencies: [],
          },
          resolvedDependencies: [],
          proposer: allowedInput.actorRef,
          reason: 'Member saves Workspace settings.',
          publishedAt: nowIso,
          targetGeneration: memberChange.targetGeneration,
          requestKey: allowedReqId,
          inputHash: memberChange.inputHash,
          recordDecision: () =>
            grant.record({ ...ctx, tx, readTx: ctx.tx, now: nowIso }, memberChange),
        });
        allowedBeforeCommit = grant.beforeCommit;
      },
      { beforeCommit: () => allowedBeforeCommit() }
    )
  );
  const committedHead = controlStoreFor(allowed.fixture.workspace).read((tx) =>
    readConfigHeadInTx(toReadOnlyConfigSql(tx), workspaceSettingsKindDescriptor, allowedWsKey)
  );
  expect(committedHead?.document?.channels).toBe('off');
  expect(
    allowed.fixture.workspace
      .prepare(
        `SELECT d.owner_scope, d.action, d.result, a.request_id, a.action AS audit_action
         FROM permission_decisions d
         JOIN audit_events a ON a.permission_decision_id = d.decision_id AND d.audit_event_id = a.audit_event_id
         WHERE a.request_id = ?`
      )
      .all(allowedReqId)
  ).toEqual([
    {
      owner_scope: 'workspace',
      action: 'workspace.configure',
      result: 'allow',
      request_id: allowedReqId,
      audit_action: 'config.apply',
    },
  ]);

  // Pre-commit authority loss: valid grant earlier in the tx refuses at beforeCommit and rolls back completely.
  for (const loss of ['session revoked', 'workspace.configure prohibited'] as const) {
    const lost = setupNonAdminMember();
    const wsKey = {
      scopeKind: 'workspace' as const,
      ownerId: lost.fixture.workspaceId,
      kind: 'workspace.settings' as const,
      instanceId: 'default',
    };
    const lostReqId = randomUUID();
    const lostInput: ConfigPublicationAuthorityInput = {
      actor: { kind: 'session', userId: lost.memberId, sessionId: lost.memberSessionId },
      actorRef: { kind: 'user', id: lost.memberId },
      caller: { kind: 'user', userId: lost.memberId, isDeploymentAdministrator: false },
      serverMode: true,
      operation: 'config.apply',
      scopeKind: 'workspace',
      ownerId: lost.fixture.workspaceId,
      key: wsKey,
      requestId: lostReqId,
    };
    let beforeCommit: () => void;
    expect(() =>
      lost.store.write((coreTx) =>
        controlStoreFor(lost.fixture.workspace).write(
          (tx) => {
            const ctx: StorageReadContext = {
              tx: asReadOnlyTx(tx),
              coreTx: asReadOnlyTx(coreTx),
              scope: 'workspace',
              dbKey: `workspace:${lost.fixture.workspaceId}`,
              generation: 1,
            };
            const grant = authorizeConfigPublicationInTx(ctx, lostInput);
            const memberChange: ConfigPublicationMember = {
              key: wsKey,
              action: 'create',
              expectedRevisionId: null,
              documentDigest: workspaceSettingsKindDescriptor.computeDocumentDigest(wsDoc),
              widening: workspaceSettingsKindDescriptor.diff({
                key: wsKey,
                base: null,
                next: wsDoc,
                remove: false,
              }).widening,
              removesChannelRefusal: false,
              rollbackSourceRevisionId: null,
              targetGeneration: readRevisionGenerationContextInTx(asReadOnlyTx(coreTx), [
                lost.fixture.workspaceId,
              ]).generationDigest,
              inputHash: policyDigest([lostReqId, wsKey, wsDoc]),
              dependenciesDigest: policyDigest('workspace-settings-deps'),
            };
            grant.check(memberChange);
            const nowIso = new Date().toISOString();
            publishConfigRevisionInTx(tx, workspaceSettingsKindDescriptor, {
              key: wsKey,
              document: wsDoc,
              expectedReadSet: {
                expectedRevision: null,
                targetGeneration: memberChange.targetGeneration,
                dependencies: [],
              },
              resolvedDependencies: [],
              proposer: lostInput.actorRef,
              reason: 'Must roll back when authority is lost before commit.',
              publishedAt: nowIso,
              targetGeneration: memberChange.targetGeneration,
              requestKey: lostReqId,
              inputHash: memberChange.inputHash,
              recordDecision: () =>
                grant.record({ ...ctx, tx, readTx: ctx.tx, now: nowIso }, memberChange),
            });
            expect(tx.all('SELECT decision_id FROM permission_decisions')).toHaveLength(1);
            grant.beforeCommit();
            if (loss === 'session revoked') {
              applyControlBetterAuthInTx(
                coreTx,
                {
                  kind: 'session-delete',
                  token: lost.memberSessionToken,
                },
                new Date()
              );
            } else {
              publishServerProhibitionInCoreTx(
                coreTx,
                lost.ownerId,
                lost.memberId,
                'workspace.configure',
                {
                  owner: { kind: 'workspace', workspaceId: lost.fixture.workspaceId },
                  kind: 'workspace',
                  id: lost.fixture.workspaceId,
                }
              );
            }
            beforeCommit = grant.beforeCommit;
          },
          { beforeCommit: () => beforeCommit() }
        )
      )
    ).toThrow(
      expect.objectContaining({
        code: 'forbidden',
        diagnostic: expect.objectContaining({
          check:
            loss === 'session revoked'
              ? 'config-publication-caller'
              : 'config-publication-authority',
        }),
      })
    );
    expect(
      controlStoreFor(lost.fixture.workspace).read((tx) =>
        readConfigHeadInTx(toReadOnlyConfigSql(tx), workspaceSettingsKindDescriptor, wsKey)
      )
    ).toBeNull();
    expect(lost.fixture.workspace.prepare('SELECT 1 FROM permission_decisions').all()).toEqual([]);
    expect(
      lost.fixture.workspace
        .prepare('SELECT 1 FROM audit_events WHERE request_id = ?')
        .all(lostReqId)
    ).toEqual([]);
  }
});

it('commits own user.preferences/default for a non-admin User and rolls back revision, decision, and Audit when authority is lost before commit', () => {
  // Allowed control: non-admin User commits own preferences with reciprocal decision + Audit.
  const allowed = setupNonAdminMember();
  const allowedUserKey = {
    scopeKind: 'user' as const,
    ownerId: allowed.memberId,
    kind: 'user.preferences' as const,
    instanceId: 'default',
  };
  const { document: userDoc } = userPreferencesKindDescriptor.parseDocument(
    { schemaVersion: 1, workspaces: [] },
    allowedUserKey
  );
  const allowedUserDb = new Database(userDbPath(allowed.fixture.dataRoot, allowed.memberId));
  try {
    const allowedReqId = randomUUID();
    const allowedInput: ConfigPublicationAuthorityInput = {
      actor: { kind: 'session', userId: allowed.memberId, sessionId: allowed.memberSessionId },
      actorRef: { kind: 'user', id: allowed.memberId },
      caller: { kind: 'user', userId: allowed.memberId, isDeploymentAdministrator: false },
      serverMode: true,
      operation: 'config.apply',
      scopeKind: 'user',
      ownerId: allowed.memberId,
      key: allowedUserKey,
      requestId: allowedReqId,
    };
    let allowedBeforeCommit: () => void;
    allowed.store.read((coreTx) =>
      controlStoreFor(allowedUserDb).write(
        (tx) => {
          const ctx: StorageReadContext = {
            tx: asReadOnlyTx(tx),
            coreTx,
            scope: 'user',
            dbKey: `user:${allowed.memberId}`,
            generation: undefined,
          };
          const grant = authorizeConfigPublicationInTx(ctx, allowedInput);
          const memberChange: ConfigPublicationMember = {
            key: allowedUserKey,
            action: 'create',
            expectedRevisionId: null,
            documentDigest: userPreferencesKindDescriptor.computeDocumentDigest(userDoc),
            widening: userPreferencesKindDescriptor.diff({
              key: allowedUserKey,
              base: null,
              next: userDoc,
              remove: false,
            }).widening,
            removesChannelRefusal: false,
            rollbackSourceRevisionId: null,
            targetGeneration: readRevisionGenerationContextInTx(coreTx, []).generationDigest,
            inputHash: policyDigest([allowedReqId, allowedUserKey, userDoc]),
            dependenciesDigest: policyDigest('user-prefs-deps'),
          };
          grant.check(memberChange);
          const nowIso = new Date().toISOString();
          publishConfigRevisionInTx(tx, userPreferencesKindDescriptor, {
            key: allowedUserKey,
            document: userDoc,
            expectedReadSet: {
              expectedRevision: null,
              targetGeneration: memberChange.targetGeneration,
              dependencies: [],
            },
            resolvedDependencies: [],
            proposer: allowedInput.actorRef,
            reason: 'User saves own preferences.',
            publishedAt: nowIso,
            targetGeneration: memberChange.targetGeneration,
            requestKey: allowedReqId,
            inputHash: memberChange.inputHash,
            recordDecision: () =>
              grant.record({ ...ctx, tx, readTx: ctx.tx, now: nowIso }, memberChange),
          });
          allowedBeforeCommit = grant.beforeCommit;
        },
        { beforeCommit: () => allowedBeforeCommit() }
      )
    );
    const committedHead = controlStoreFor(allowedUserDb).read((tx) =>
      readConfigHeadInTx(toReadOnlyConfigSql(tx), userPreferencesKindDescriptor, allowedUserKey)
    );
    expect(committedHead?.document?.schemaVersion).toBe(1);
    expect(
      allowedUserDb
        .prepare(
          `SELECT d.owner_scope, d.action, d.result, a.request_id, a.action AS audit_action
           FROM permission_decisions d
           JOIN audit_events a ON a.permission_decision_id = d.decision_id AND d.audit_event_id = a.audit_event_id
           WHERE a.request_id = ?`
        )
        .all(allowedReqId)
    ).toEqual([
      {
        owner_scope: 'user',
        action: 'api.call',
        result: 'allow',
        request_id: allowedReqId,
        audit_action: 'config.apply',
      },
    ]);
  } finally {
    allowedUserDb.close();
  }

  // Pre-commit authority loss: valid grant earlier in the tx refuses at beforeCommit and rolls back completely.
  for (const loss of ['session expiry', 'user disabled', 'api.call prohibited'] as const) {
    vi.useRealTimers();
    const lost = setupNonAdminMember();
    if (loss === 'session expiry') vi.useFakeTimers({ toFake: ['Date'] });
    const userKey = {
      scopeKind: 'user' as const,
      ownerId: lost.memberId,
      kind: 'user.preferences' as const,
      instanceId: 'default',
    };
    const userDb = new Database(userDbPath(lost.fixture.dataRoot, lost.memberId));
    try {
      const lostReqId = randomUUID();
      const lostInput: ConfigPublicationAuthorityInput = {
        actor: { kind: 'session', userId: lost.memberId, sessionId: lost.memberSessionId },
        actorRef: { kind: 'user', id: lost.memberId },
        caller: { kind: 'user', userId: lost.memberId, isDeploymentAdministrator: false },
        serverMode: true,
        operation: 'config.apply',
        scopeKind: 'user',
        ownerId: lost.memberId,
        key: userKey,
        requestId: lostReqId,
      };
      let beforeCommit: () => void;
      expect(() =>
        lost.store.write((coreTx) =>
          controlStoreFor(userDb).write(
            (tx) => {
              const ctx: StorageReadContext = {
                tx: asReadOnlyTx(tx),
                coreTx: asReadOnlyTx(coreTx),
                scope: 'user',
                dbKey: `user:${lost.memberId}`,
                generation: undefined,
              };
              const grant = authorizeConfigPublicationInTx(ctx, lostInput);
              const memberChange: ConfigPublicationMember = {
                key: userKey,
                action: 'create',
                expectedRevisionId: null,
                documentDigest: userPreferencesKindDescriptor.computeDocumentDigest(userDoc),
                widening: userPreferencesKindDescriptor.diff({
                  key: userKey,
                  base: null,
                  next: userDoc,
                  remove: false,
                }).widening,
                removesChannelRefusal: false,
                rollbackSourceRevisionId: null,
                targetGeneration: readRevisionGenerationContextInTx(asReadOnlyTx(coreTx), [])
                  .generationDigest,
                inputHash: policyDigest([lostReqId, userKey, userDoc]),
                dependenciesDigest: policyDigest('user-prefs-deps'),
              };
              grant.check(memberChange);
              const nowIso = new Date().toISOString();
              publishConfigRevisionInTx(tx, userPreferencesKindDescriptor, {
                key: userKey,
                document: userDoc,
                expectedReadSet: {
                  expectedRevision: null,
                  targetGeneration: memberChange.targetGeneration,
                  dependencies: [],
                },
                resolvedDependencies: [],
                proposer: lostInput.actorRef,
                reason: 'Must roll back when User authority is lost before commit.',
                publishedAt: nowIso,
                targetGeneration: memberChange.targetGeneration,
                requestKey: lostReqId,
                inputHash: memberChange.inputHash,
                recordDecision: () =>
                  grant.record({ ...ctx, tx, readTx: ctx.tx, now: nowIso }, memberChange),
              });
              expect(tx.all('SELECT decision_id FROM permission_decisions')).toHaveLength(1);
              grant.beforeCommit();
              if (loss === 'session expiry') {
                vi.setSystemTime(lost.expires);
              } else if (loss === 'user disabled') {
                applyUserDisableInTx(coreTx, {
                  actorId: lost.ownerId,
                  requestId: randomUUID(),
                  targetUserId: lost.memberId,
                });
              } else {
                publishServerProhibitionInCoreTx(coreTx, lost.ownerId, lost.memberId, 'api.call', {
                  owner: { kind: 'server' },
                  kind: 'server',
                  id: 'server',
                });
              }
              beforeCommit = grant.beforeCommit;
            },
            { beforeCommit: () => beforeCommit() }
          )
        )
      ).toThrow(
        expect.objectContaining({
          code: 'forbidden',
          diagnostic: expect.objectContaining({
            check:
              loss === 'api.call prohibited'
                ? 'config-publication-authority'
                : 'config-publication-caller',
          }),
        })
      );
      expect(
        controlStoreFor(userDb).read((tx) =>
          readConfigHeadInTx(toReadOnlyConfigSql(tx), userPreferencesKindDescriptor, userKey)
        )
      ).toBeNull();
      expect(userDb.prepare('SELECT 1 FROM permission_decisions').all()).toEqual([]);
      expect(
        userDb.prepare('SELECT 1 FROM audit_events WHERE request_id = ?').all(lostReqId)
      ).toEqual([]);
    } finally {
      userDb.close();
      vi.useRealTimers();
    }
  }
});
