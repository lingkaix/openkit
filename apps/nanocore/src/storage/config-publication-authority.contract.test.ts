import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import {
  insertOpenKitAccessTokenRecordInTx,
  revokeOpenKitAccessTokenRecordInTx,
} from '../auth/identity-tx.js';
import { agentKindDescriptor } from '../config/config-kind-descriptors.js';
import { publishConfigRevisionInTx } from '../config/config-spine-sql.js';
import {
  authorizeConfigPublicationInTx,
  type ConfigPublicationAuthorityInput,
  type ConfigPublicationMember,
} from '../policy/config-publication-authority.js';
import { ensureInitialPolicyRevisionInTx } from '../policy/policy-revision-kind.js';
import { asReadOnlyTx, controlStoreFor, type StorageWriteTx } from './control-store.js';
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
      const links = grant.record({ ...ctx, tx, readTx: ctx.tx, now }, member);
      publishConfigRevisionInTx(tx, agentKindDescriptor, {
        key,
        document,
        expectedRevisionId: null,
        proposer: input.actorRef,
        reason: 'Create the selected Agent',
        publishedAt: now,
        targetGeneration: member.targetGeneration,
        requestKey: input.requestId,
        inputHash: member.inputHash,
        ...links,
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
