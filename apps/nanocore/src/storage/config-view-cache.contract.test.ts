import type { ConfigEntityKey } from '@openkit/config-schema';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { workspaceSettingsKindDescriptor } from '../config/config-kind-descriptors.js';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import {
  ensureConfigSpineSchema,
  initializeConfigRevisionInTx,
  publishConfigRevisionInTx,
} from '../config/config-spine-sql.js';
import {
  checkCurrentRestrictionAgainstPin,
  readCachedConfigHeadInTx,
  resolveLayeredPreference,
  ScopedConfigLruCache,
  ServerConfigSnapshotCache,
} from '../config/config-view-cache.js';

function makeWorkspaceDb(): ConfigSqlHandle {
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
  ensureConfigSpineSchema(tx, 'workspace');
  return tx;
}

describe('S2 config view cache, owner isolation, and immediate vs pinned intersection', () => {
  it('installs Server snapshots strictly in commit order and fails closed after lost acknowledgement invalidation', () => {
    const cache = new ServerConfigSnapshotCache<string>();
    expect(cache.publishCommitted({ commitSeq: 2, revisionTuple: 'r2', value: 'v2' })).toBe(true);
    // Out-of-order older commit cannot overwrite newer view.
    expect(cache.publishCommitted({ commitSeq: 1, revisionTuple: 'r1', value: 'v1' })).toBe(false);
    expect(cache.current()).toBe('v2');

    // Lost acknowledgement discards cached view and forces authoritative re-read (fails closed on error).
    cache.discardForReverify();
    expect(cache.current()).toBeNull();
    expect(() =>
      cache.readVerified(() => {
        throw new Error('db unreadable');
      })
    ).toThrow(/Failed to verify committed Server configuration heads/i);

    expect(cache.readVerified(() => ({ commitSeq: 3, revisionTuple: 'r3', value: 'v3' }))).toBe(
      'v3'
    );
  });

  it('keys Workspace LRU cache by (owner, generation, revision) and never serves a superseded grant after restore', () => {
    const tx = makeWorkspaceDb();
    const key: ConfigEntityKey = {
      scopeKind: 'workspace',
      ownerId: 'ws_0195f000-0000-7000-8000-000000000001',
      kind: 'workspace.settings',
      instanceId: 'default',
    };
    const init = initializeConfigRevisionInTx(tx, workspaceSettingsKindDescriptor, {
      key,
      origin: 'shipped-defaults',
      document: {
        schemaVersion: 2,
        defaultAgentId: 'agent-1',
        agents: [],
        internalRoles: [],
        assistant: { repositoryInspection: { enabled: true, excludedPaths: [] } },
        roots: [],
      },
      auditEventId: 'aud_1',
      publishedAt: '2026-12-28T00:00:00.000Z',
      targetGeneration: 'gen_1',
    });

    const lru = new ScopedConfigLruCache(2);
    const first = readCachedConfigHeadInTx({
      tx,
      descriptor: workspaceSettingsKindDescriptor,
      key,
      generation: 'gen_1',
      cache: lru,
    });
    expect(first?.document?.defaultAgentId).toBe('agent-1');
    expect(lru.size).toBe(1);

    // Commit a new revision — cache lookup automatically misses old head and loads new revision.
    publishConfigRevisionInTx(tx, workspaceSettingsKindDescriptor, {
      key,
      expectedRevisionId: init.revisionId,
      document: {
        schemaVersion: 2,
        defaultAgentId: 'agent-2',
        channels: 'off',
        agents: [],
        internalRoles: [],
        assistant: { repositoryInspection: { enabled: true, excludedPaths: [] } },
        roots: [],
      },
      proposer: { kind: 'user', id: 'usr_a' },
      reason: 'Switch agent and refuse channels',
      decisionId: 'dec_2',
      auditEventId: 'aud_2',
      publishedAt: '2026-12-28T00:01:00.000Z',
      targetGeneration: 'gen_1',
      requestKey: 'req_2',
      inputHash: 'hash_2',
    });

    const second = readCachedConfigHeadInTx({
      tx,
      descriptor: workspaceSettingsKindDescriptor,
      key,
      generation: 'gen_1',
      cache: lru,
    });
    expect(second?.document?.defaultAgentId).toBe('agent-2');
    expect(second?.document?.channels).toBe('off');

    // Invalidate owner on restore/close clears all entries for ws_1.
    expect(lru.invalidateOwner('workspace', 'ws_0195f000-0000-7000-8000-000000000001')).toBe(2);
    expect(lru.size).toBe(0);
  });

  it('composes preference precedence separately from pre-effect restriction intersection', () => {
    expect(
      resolveLayeredPreference({
        server: 'lite',
        workspace: 'core',
        user: 'pro',
        taskOrGoal: 'flash',
      })
    ).toBe('flash');

    // Admitted Turn pin cannot override a current prohibition, revocation, or Channel refusal.
    expect(
      checkCurrentRestrictionAgainstPin({
        admittedAllowed: true,
        currentProhibited: true,
        currentMembershipActive: true,
        currentCredentialUsable: true,
        currentSupplyAvailable: true,
      })
    ).toEqual({ allowed: false, refusalReason: 'prohibited_by_current_policy' });

    expect(
      checkCurrentRestrictionAgainstPin({
        admittedAllowed: true,
        currentProhibited: false,
        currentMembershipActive: true,
        currentCredentialUsable: false,
        currentSupplyAvailable: true,
      })
    ).toEqual({ allowed: false, refusalReason: 'credential_revoked_or_stopped' });

    expect(
      checkCurrentRestrictionAgainstPin({
        admittedAllowed: true,
        currentProhibited: false,
        currentMembershipActive: true,
        currentCredentialUsable: true,
        currentSupplyAvailable: true,
        currentChannelRefused: true,
      })
    ).toEqual({ allowed: false, refusalReason: 'workspace_channels_refused' });
  });
});
