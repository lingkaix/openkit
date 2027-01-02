import type { ConfigEntityKey, ProviderConfigV2 } from '@openkit/config-schema';
import { type ActorRef, allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import {
  providerKindDescriptor,
  serverRuntimeKindDescriptor,
  userPreferencesKindDescriptor,
  workspaceSettingsKindDescriptor,
} from '../config/config-kind-descriptors.js';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import {
  ensureConfigSpineSchema,
  findConfigRevisionByRequestKeyInTx,
  initializeConfigRevisionInTx,
  listConfigRevisionsInTx,
  publishConfigRevisionInTx,
  readConfigHeadInTx,
  readTurnConfigRefsInTx,
  recordTurnConfigRefsInTx,
} from '../config/config-spine-sql.js';

function makeDb(scope: 'server' | 'workspace' | 'user'): ConfigSqlHandle {
  const db = new Database(':memory:');
  const tx: ConfigSqlHandle = {
    get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      db.prepare(sql).get(...params) as T | undefined,
    all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      db.prepare(sql).all(...params) as T[],
    run: (sql: string, ...params: unknown[]) => ({
      changes: db.prepare(sql).run(...params).changes,
    }),
  };
  ensureConfigSpineSchema(tx, scope);
  return tx;
}

const ADMIN: ActorRef = { kind: 'user', id: 'usr_admin' };

const PROVIDER_A: ProviderConfigV2 = {
  schemaVersion: 2,
  id: 'openai-a',
  kind: 'direct',
  vendor: 'openai',
  displayName: 'OpenAI A',
  models: ['gpt-5'],
  defaultModel: 'gpt-5',
  credentialSource: { kind: 'vault-key', secretRef: 'sec_a' },
};

const PROVIDER_B: ProviderConfigV2 = {
  schemaVersion: 2,
  id: 'anthropic-b',
  kind: 'direct',
  vendor: 'anthropic',
  displayName: 'Anthropic B',
  models: ['claude-4'],
  defaultModel: 'claude-4',
  credentialSource: { kind: 'vault-key', secretRef: 'sec_b' },
};

describe('S2 unified config_revisions / config_heads SQL spine', () => {
  it('allows independent Provider edits without contending, enforces CAS on same key, and handles remove/recreate + A->B->A', () => {
    const tx = makeDb('server');
    const keyA: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'provider',
      instanceId: 'openai-a',
    };
    const keyB: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'provider',
      instanceId: 'anthropic-b',
    };

    const revA1 = publishConfigRevisionInTx(tx, providerKindDescriptor, {
      key: keyA,
      expectedReadSet: { expectedRevision: null, targetGeneration: 'dep_1', dependencies: [] },
      resolvedDependencies: [],
      document: PROVIDER_A,
      proposer: ADMIN,
      reason: 'Create A',
      recordDecision: () => ({ decisionId: 'dec_1', auditEventId: 'aud_1' }),
      publishedAt: '2026-12-28T01:00:00.000Z',
      targetGeneration: 'dep_1',
      requestKey: 'req_a1',
      inputHash: 'hash_a1',
    });
    expect(revA1.replayed).toBe(false);

    // Independent Provider B creates cleanly without referencing A.
    const revB1 = publishConfigRevisionInTx(tx, providerKindDescriptor, {
      key: keyB,
      expectedReadSet: { expectedRevision: null, targetGeneration: 'dep_1', dependencies: [] },
      resolvedDependencies: [],
      document: PROVIDER_B,
      proposer: ADMIN,
      reason: 'Create B',
      recordDecision: () => ({ decisionId: 'dec_2', auditEventId: 'aud_2' }),
      publishedAt: '2026-12-28T01:01:00.000Z',
      targetGeneration: 'dep_1',
      requestKey: 'req_b1',
      inputHash: 'hash_b1',
    });
    expect(revB1.revision.document?.id).toBe('anthropic-b');

    // Exact replay by request_key returns original revision even after expected head moved.
    const revA2 = publishConfigRevisionInTx(tx, providerKindDescriptor, {
      key: keyA,
      expectedReadSet: {
        expectedRevision: revA1.revision.revisionId,
        targetGeneration: 'dep_1',
        dependencies: [],
      },
      resolvedDependencies: [],
      document: { ...PROVIDER_A, displayName: 'OpenAI A v2' },
      proposer: ADMIN,
      reason: 'Update A',
      recordDecision: () => ({ decisionId: 'dec_3', auditEventId: 'aud_3' }),
      publishedAt: '2026-12-28T01:02:00.000Z',
      targetGeneration: 'dep_1',
      requestKey: 'req_a2',
      inputHash: 'hash_a2',
    });

    const recordDecision = vi.fn(() => ({
      decisionId: 'dec_unexpected',
      auditEventId: 'aud_unexpected',
    }));
    const replayA1 = publishConfigRevisionInTx(tx, providerKindDescriptor, {
      key: keyA,
      expectedReadSet: { expectedRevision: null, targetGeneration: 'dep_1', dependencies: [] },
      resolvedDependencies: [],
      document: PROVIDER_A,
      proposer: ADMIN,
      reason: 'Create A',
      recordDecision,
      publishedAt: '2026-12-28T01:03:00.000Z',
      targetGeneration: 'dep_1',
      requestKey: 'req_a1',
      inputHash: 'hash_a1',
    });
    expect(replayA1.replayed).toBe(true);
    expect(replayA1.revision.revisionId).toBe(revA1.revision.revisionId);

    // Stale CAS base rejected.
    expect(() =>
      publishConfigRevisionInTx(tx, providerKindDescriptor, {
        key: keyA,
        expectedReadSet: {
          expectedRevision: revA1.revision.revisionId,
          targetGeneration: 'dep_1',
          dependencies: [],
        },
        resolvedDependencies: [],
        document: { ...PROVIDER_A, displayName: 'Stale write' },
        proposer: ADMIN,
        reason: 'Stale',
        recordDecision,
        publishedAt: '2026-12-28T01:04:00.000Z',
        targetGeneration: 'dep_1',
        requestKey: 'req_stale',
        inputHash: 'hash_stale',
      })
    ).toThrow(
      expect.objectContaining({
        name: 'StorageOperationRefusalError',
        code: 'conflict',
        status: 409,
        diagnostic: { owner: 'Entry', check: 'config-expected-revision-stale', stage: 'execute' },
      })
    );
    expect(readConfigHeadInTx(tx, providerKindDescriptor, keyA)?.revisionId).toBe(
      revA2.revision.revisionId
    );

    // A -> B -> A gets a NEW revision ID while keeping A's canonical content digest.
    const revA3 = publishConfigRevisionInTx(tx, providerKindDescriptor, {
      key: keyA,
      expectedReadSet: {
        expectedRevision: revA2.revision.revisionId,
        targetGeneration: 'dep_1',
        dependencies: [],
      },
      resolvedDependencies: [],
      document: PROVIDER_A,
      proposer: ADMIN,
      reason: 'Rollback to A1',
      recordDecision: () => ({ decisionId: 'dec_4', auditEventId: 'aud_4' }),
      publishedAt: '2026-12-28T01:05:00.000Z',
      targetGeneration: 'dep_1',
      requestKey: 'req_a3',
      inputHash: 'hash_a3',
      rollbackSourceRevisionId: revA1.revision.revisionId,
    });
    expect(revA3.revision.revisionId).not.toBe(revA1.revision.revisionId);
    expect(revA3.revision.documentDigest).toBe(revA1.revision.documentDigest);

    // Remove publishes removed = 1 tombstone; recreating with null expectedRevisionId fails; exact removal revision succeeds!
    const removedA = publishConfigRevisionInTx(tx, providerKindDescriptor, {
      key: keyA,
      expectedReadSet: {
        expectedRevision: revA3.revision.revisionId,
        targetGeneration: 'dep_1',
        dependencies: [],
      },
      resolvedDependencies: [],
      document: null,
      remove: true,
      proposer: ADMIN,
      reason: 'Remove A',
      recordDecision: () => ({ decisionId: 'dec_5', auditEventId: 'aud_5' }),
      publishedAt: '2026-12-28T01:06:00.000Z',
      targetGeneration: 'dep_1',
      requestKey: 'req_a4',
      inputHash: 'hash_a4',
    });
    expect(removedA.revision.removed).toBe(true);

    expect(() =>
      publishConfigRevisionInTx(tx, providerKindDescriptor, {
        key: keyA,
        expectedReadSet: { expectedRevision: null, targetGeneration: 'dep_1', dependencies: [] },
        resolvedDependencies: [],
        document: PROVIDER_A,
        proposer: ADMIN,
        reason: 'Stale recreate',
        recordDecision,
        publishedAt: '2026-12-28T01:07:00.000Z',
        targetGeneration: 'dep_1',
        requestKey: 'req_a5',
        inputHash: 'hash_a5',
      })
    ).toThrow(
      expect.objectContaining({
        name: 'StorageOperationRefusalError',
        code: 'conflict',
        status: 409,
        diagnostic: { owner: 'Entry', check: 'config-expected-revision-stale', stage: 'execute' },
      })
    );
    expect(readConfigHeadInTx(tx, providerKindDescriptor, keyA)?.revisionId).toBe(
      removedA.revision.revisionId
    );

    expect(recordDecision).not.toHaveBeenCalled();
    const recreatedA = publishConfigRevisionInTx(tx, providerKindDescriptor, {
      key: keyA,
      expectedReadSet: {
        expectedRevision: removedA.revision.revisionId,
        targetGeneration: 'dep_1',
        dependencies: [],
      },
      resolvedDependencies: [],
      document: PROVIDER_A,
      proposer: ADMIN,
      reason: 'Recreate A',
      recordDecision: () => ({ decisionId: 'dec_7', auditEventId: 'aud_7' }),
      publishedAt: '2026-12-28T01:08:00.000Z',
      targetGeneration: 'dep_1',
      requestKey: 'req_a6',
      inputHash: 'hash_a6',
    });
    expect(recreatedA.revision.removed).toBe(false);
    expect(listConfigRevisionsInTx(tx, providerKindDescriptor, keyA).items).toHaveLength(5);
    expect(
      findConfigRevisionByRequestKeyInTx(tx, providerKindDescriptor, keyA, 'req_a4')?.removed
    ).toBe(true);
  });

  it('replays a removal but refuses to remove its tombstone as a new edit', () => {
    const tx = makeDb('server');
    const key = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'provider',
      instanceId: PROVIDER_A.id,
    } as const;
    const initial = initializeConfigRevisionInTx(tx, providerKindDescriptor, {
      key,
      origin: 'shipped-defaults',
      document: PROVIDER_A,
      auditEventId: 'aud_init',
      publishedAt: '2026-12-28T00:00:00.000Z',
      targetGeneration: 'dep_1',
    });
    const recordDecision = vi.fn(() => ({
      decisionId: allocateEntityId('pd'),
      auditEventId: allocateEntityId('aud'),
    }));
    const removal = {
      key,
      expectedReadSet: {
        expectedRevision: initial.revisionId,
        targetGeneration: 'dep_1',
        dependencies: [],
      },
      resolvedDependencies: [],
      document: null,
      remove: true,
      proposer: ADMIN,
      reason: 'Remove provider',
      recordDecision,
      publishedAt: '2026-12-28T01:00:00.000Z',
      targetGeneration: 'dep_1',
      requestKey: 'remove',
      inputHash: 'hash_remove',
    };
    const removed = publishConfigRevisionInTx(tx, providerKindDescriptor, removal);
    expect(publishConfigRevisionInTx(tx, providerKindDescriptor, removal)).toEqual({
      ...removed,
      replayed: true,
    });
    expect(() =>
      publishConfigRevisionInTx(tx, providerKindDescriptor, {
        ...removal,
        expectedReadSet: {
          ...removal.expectedReadSet,
          expectedRevision: removed.revision.revisionId,
        },
        requestKey: 'remove_again',
        inputHash: 'hash_remove_again',
      })
    ).toThrow(expect.objectContaining({ code: 'config_revision_conflict' }));
    expect(recordDecision).toHaveBeenCalledTimes(1);
    expect(readConfigHeadInTx(tx, providerKindDescriptor, key)?.revisionId).toBe(
      removed.revision.revisionId
    );
  });

  it('refuses removal of mandatory singletons and enforces immutability triggers + Turn refs', () => {
    const serverTx = makeDb('server');
    const srKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'server.runtime',
      instanceId: 'default',
    };
    const init = initializeConfigRevisionInTx(serverTx, serverRuntimeKindDescriptor, {
      key: srKey,
      origin: 'shipped-defaults',
      document: { schemaVersion: 1 },
      auditEventId: 'aud_init',
      publishedAt: '2026-12-28T00:00:00.000Z',
      targetGeneration: 'dep_1',
    });

    expect(() =>
      publishConfigRevisionInTx(serverTx, serverRuntimeKindDescriptor, {
        key: srKey,
        expectedReadSet: {
          expectedRevision: init.revisionId,
          targetGeneration: 'dep_1',
          dependencies: [],
        },
        resolvedDependencies: [],
        document: null,
        remove: true,
        proposer: ADMIN,
        reason: 'Illegal delete',
        recordDecision: () => ({ decisionId: 'dec_bad', auditEventId: 'aud_bad' }),
        publishedAt: '2026-12-28T00:01:00.000Z',
        targetGeneration: 'dep_1',
        requestKey: 'req_bad',
        inputHash: 'hash_bad',
      })
    ).toThrow(/cannot be removed/i);

    // Immutability trigger blocks direct SQL mutation of config_revisions.
    expect(() =>
      serverTx.run(
        `UPDATE config_revisions SET reason = 'tampered' WHERE revision_id = ?`,
        init.revisionId
      )
    ).toThrow(/immutable/i);

    // Turn config refs persist and read back cleanly.
    recordTurnConfigRefsInTx(serverTx, 'trn_1', [
      { key: srKey, revisionId: init.revisionId, documentDigest: init.documentDigest },
    ]);
    expect(readTurnConfigRefsInTx(serverTx, 'trn_1')).toEqual([
      { key: srKey, revisionId: init.revisionId, documentDigest: init.documentDigest },
    ]);

    // Workspace & User scopes isolate cleanly in their own DBs.
    const wsTx = makeDb('workspace');
    const wsKey: ConfigEntityKey = {
      scopeKind: 'workspace',
      ownerId: 'ws_0195f000-0000-7000-8000-000000000001',
      kind: 'workspace.settings',
      instanceId: 'default',
    };
    const wsInit = initializeConfigRevisionInTx(wsTx, workspaceSettingsKindDescriptor, {
      key: wsKey,
      origin: 'shipped-defaults',
      document: {
        schemaVersion: 2,
        agents: [],
        internalRoles: [],
        assistant: { repositoryInspection: { enabled: true, excludedPaths: [] } },
        roots: [],
      },
      auditEventId: 'aud_ws',
      publishedAt: '2026-12-28T00:00:00.000Z',
      targetGeneration: 'gen_1',
    });
    const wsHead = readConfigHeadInTx(wsTx, workspaceSettingsKindDescriptor, wsKey);
    expect(wsHead).toBeDefined();
    expect(wsHead?.revisionId).toBe(wsInit.revisionId);
    expect(wsHead?.document?.channels).toBeUndefined();

    const userTx = makeDb('user');
    const uKey: ConfigEntityKey = {
      scopeKind: 'user',
      ownerId: 'usr_0195f000-0000-7000-8000-000000000001',
      kind: 'user.preferences',
      instanceId: 'default',
    };
    initializeConfigRevisionInTx(userTx, userPreferencesKindDescriptor, {
      key: uKey,
      origin: 'shipped-defaults',
      document: { schemaVersion: 1, workspaces: [] },
      auditEventId: 'aud_u',
      publishedAt: '2026-12-28T00:00:00.000Z',
      targetGeneration: 'usr_gen_1',
    });
    expect(
      readConfigHeadInTx(userTx, userPreferencesKindDescriptor, uKey)?.document?.workspaces
    ).toEqual([]);
  });
});
