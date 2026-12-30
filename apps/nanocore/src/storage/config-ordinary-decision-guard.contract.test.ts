// openkit-test-platform: posix
// Contract test: Ordinary configuration publication runtime decisionId guard (359c5f1e, 9003).
// Proves publishConfigRevisionInTx refuses null, undefined, empty, and blank decisionId before any
// head, revision, or body mutation while preserving genuine initial, ordinary replay, and
// restore-only automatic narrowing null paths.
// Traces to A-POL-102, S2 §§4.6/4.8, SUP-RESTORE-DECISION-VIA-AUDIT-1228 (9003).

import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkspaceSettingsConfigV2Schema } from '@openkit/config-schema';
import { allocateEntityId, writeRetainedV1 } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { workspaceSettingsKindDescriptor } from '../config/config-kind-descriptors.js';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import {
  initializeConfigRevisionInTx,
  publishAutomaticRestoreNarrowingInTx,
  publishConfigRevisionInTx,
  readConfigHeadIdInTx,
  readConfigHeadInTx,
} from '../config/config-spine-sql.js';
import { controlStoreFor, type StorageReadTx } from './control-store.js';
import { applyNativeScopeMigrations } from './migrate.js';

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

const roots: string[] = [];

afterEach(() => {
  while (roots.length > 0) {
    rmSync(roots.pop()!, { recursive: true, force: true });
  }
});

function createWorkspaceSpineFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'openkit-ordinary-decision-guard-'));
  roots.push(dir);
  const dbPath = join(dir, 'workspace.db');
  const db = new Database(dbPath);
  applyNativeScopeMigrations(db, 'workspace');
  const workspaceId = allocateEntityId('ws');
  const adminId = allocateEntityId('usr');
  db.prepare(
    `INSERT INTO control_workspaces (id, schema_version, revision, record_json)
     VALUES (?, 1, 1, ?)`
  ).run(
    workspaceId,
    JSON.stringify(
      writeRetainedV1({
        id: workspaceId,
        kind: 'team',
        name: 'Guard Harbor',
        createdAt: '2026-12-28T13:00:00.000Z',
        updatedAt: '2026-12-28T13:00:00.000Z',
      })
    )
  );
  const key = {
    scopeKind: 'workspace' as const,
    ownerId: workspaceId,
    kind: 'workspace.settings' as const,
    instanceId: 'default',
  };
  return { db, workspaceId, adminId, key };
}

describe('publishConfigRevisionInTx ordinary decisionId runtime guard (359c5f1e, 9003)', () => {
  it('refuses null, undefined, empty, and blank decisionId before any head, revision, or body change while preserving initial, replay, and restore-only null paths', () => {
    const { db, workspaceId, adminId, key } = createWorkspaceSpineFixture();
    try {
      const nowIso = '2026-12-28T13:00:00.000Z';
      const initialDoc = WorkspaceSettingsConfigV2Schema.parse({
        schemaVersion: 2,
      });
      const updatedDoc = WorkspaceSettingsConfigV2Schema.parse({
        schemaVersion: 2,
        channels: 'off',
      });

      const snapshotCounts = () => ({
        headId: controlStoreFor(db).read((tx) =>
          readConfigHeadIdInTx(toReadOnlyConfigSql(tx), key)
        ),
        revisionCount: (
          db.prepare('SELECT COUNT(*) AS c FROM config_revisions').get() as { c: number }
        ).c,
        bodyCount: (
          db.prepare('SELECT COUNT(*) AS c FROM config_workspace_settings_bodies').get() as {
            c: number;
          }
        ).c,
      });

      // 1. First-creation ordinary writes with null / undefined / empty / whitespace decisionId all refuse with zero mutations.
      const beforeFirst = snapshotCounts();
      expect(beforeFirst).toEqual({ headId: null, revisionCount: 0, bodyCount: 0 });
      for (const badDecisionId of [
        null as unknown as string,
        undefined as unknown as string,
        '',
        '   \t\n  ',
      ]) {
        expect(() =>
          controlStoreFor(db).write((tx) =>
            publishConfigRevisionInTx(tx, workspaceSettingsKindDescriptor, {
              key,
              expectedReadSet: { expectedRevision: null, targetGeneration: '1', dependencies: [] },
              resolvedDependencies: [],
              document: initialDoc,
              proposer: { kind: 'user', id: adminId },
              reason: 'Invalid ordinary write missing decisionId.',
              recordDecision: () => ({
                decisionId: badDecisionId,
                auditEventId: allocateEntityId('aud'),
              }),
              publishedAt: nowIso,
              targetGeneration: '1',
              requestKey: `req:${randomUUID()}`,
              inputHash: 'sha256:0000000000000000000000000000000000000000000000000000000000000001',
            })
          )
        ).toThrowError(/decision/i);
        expect(snapshotCounts()).toEqual(beforeFirst);
      }

      // 2. Genuine initial revision (decision_id NULL via initializeConfigRevisionInTx) stays intact.
      const initialRev = controlStoreFor(db).write((tx) =>
        initializeConfigRevisionInTx(tx, workspaceSettingsKindDescriptor, {
          key,
          document: initialDoc,
          origin: 'shipped-defaults',
          auditEventId: allocateEntityId('aud'),
          publishedAt: nowIso,
          targetGeneration: '1',
        })
      );
      expect(initialRev.decisionId).toBeNull();

      // 3. Ordinary replacement write with bad decisionId refuses before changing head, revisions, or body.
      const beforeReplace = snapshotCounts();
      expect(beforeReplace).toEqual({
        headId: initialRev.revisionId,
        revisionCount: 1,
        bodyCount: 1,
      });
      for (const badDecisionId of [null as unknown as string, '', '  ']) {
        expect(() =>
          controlStoreFor(db).write((tx) =>
            publishConfigRevisionInTx(tx, workspaceSettingsKindDescriptor, {
              key,
              expectedReadSet: {
                expectedRevision: initialRev.revisionId,
                targetGeneration: '1',
                dependencies: [],
              },
              resolvedDependencies: [],
              document: updatedDoc,
              proposer: { kind: 'user', id: adminId },
              reason: 'Invalid ordinary replacement missing decisionId.',
              recordDecision: () => ({
                decisionId: badDecisionId,
                auditEventId: allocateEntityId('aud'),
              }),
              publishedAt: nowIso,
              targetGeneration: '1',
              requestKey: `req:${randomUUID()}`,
              inputHash: 'sha256:0000000000000000000000000000000000000000000000000000000000000002',
            })
          )
        ).toThrowError(/decision/i);
        expect(snapshotCounts()).toEqual(beforeReplace);
      }

      // 4. Genuine ordinary publication with a non-empty decisionId succeeds, and its exact replay succeeds.
      const realDecisionId = allocateEntityId('pd');
      const reqKey = `req:${randomUUID()}`;
      const inputHash = 'sha256:0000000000000000000000000000000000000000000000000000000000000003';
      const firstPub = controlStoreFor(db).write((tx) =>
        publishConfigRevisionInTx(tx, workspaceSettingsKindDescriptor, {
          key,
          expectedReadSet: {
            expectedRevision: initialRev.revisionId,
            targetGeneration: '1',
            dependencies: [],
          },
          resolvedDependencies: [],
          document: initialDoc,
          proposer: { kind: 'user', id: adminId },
          reason: 'Valid ordinary publication.',
          recordDecision: () => ({
            decisionId: realDecisionId,
            auditEventId: allocateEntityId('aud'),
          }),
          publishedAt: nowIso,
          targetGeneration: '1',
          requestKey: reqKey,
          inputHash,
        })
      );
      expect(firstPub.replayed).toBe(false);
      expect(firstPub.revision.decisionId).toBe(realDecisionId);

      const replayedPub = controlStoreFor(db).write((tx) =>
        publishConfigRevisionInTx(tx, workspaceSettingsKindDescriptor, {
          key,
          expectedReadSet: {
            expectedRevision: initialRev.revisionId,
            targetGeneration: '1',
            dependencies: [],
          },
          resolvedDependencies: [],
          document: initialDoc,
          proposer: { kind: 'user', id: adminId },
          reason: 'Valid ordinary publication.',
          recordDecision: () => ({
            decisionId: realDecisionId,
            auditEventId: allocateEntityId('aud'),
          }),
          publishedAt: nowIso,
          targetGeneration: '1',
          requestKey: reqKey,
          inputHash,
        })
      );
      expect(replayedPub.replayed).toBe(true);
      expect(replayedPub.revision.revisionId).toBe(firstPub.revision.revisionId);

      // 5. Restore-only automatic narrowing (decision_id NULL + same-tx system Audit) stays intact.
      const restoreReqId = randomUUID();
      const narrowed = controlStoreFor(db).write((tx) => {
        const auditEvent = prepareAuditEvent({
          workspaceId,
          category: 'system',
          action: 'workspace.channels.keep-refusal',
          actor: { kind: 'system', id: 'openkit-restore', responsibleUserId: adminId },
          subject: { kind: 'user', id: adminId },
          requestId: restoreReqId,
          outcome: 'succeeded',
          resource: `workspace:${workspaceId}`,
          resourceRevision: 2,
          summary: 'Carry Channel refusal on restore.',
          now: new Date(nowIso),
        });
        appendAuditEvent(tx, auditEvent);
        return publishAutomaticRestoreNarrowingInTx(tx, workspaceSettingsKindDescriptor, {
          key,
          expectedReadSet: {
            expectedRevision: firstPub.revision.revisionId,
            targetGeneration: '2',
            dependencies: [],
          },
          resolvedDependencies: [],
          document: updatedDoc,
          systemActor: { kind: 'system', id: 'openkit-restore', responsibleUserId: adminId },
          restoreEffect: 'workspace-channel-refusal',
          restoreCause: 'Carry Channel refusal on restore.',
          restoreRequestId: restoreReqId,
          auditEventId: auditEvent.id,
          publishedAt: nowIso,
          targetGeneration: '2',
          requestKey: `restore:${randomUUID()}`,
          inputHash: 'sha256:0000000000000000000000000000000000000000000000000000000000000004',
          verifyNarrowing: (prev, next) => {
            if (prev.channels === 'off' || next.channels !== 'off') {
              throw new Error('Expected channels transition to off.');
            }
          },
        });
      });
      expect(narrowed.replayed).toBe(false);
      expect(narrowed.revision.decisionId).toBeNull();
      const head = controlStoreFor(db).read((tx) =>
        readConfigHeadInTx(toReadOnlyConfigSql(tx), workspaceSettingsKindDescriptor, key)
      );
      expect(head?.revisionId).toBe(narrowed.revision.revisionId);
      expect(head?.decisionId).toBeNull();
      expect(head?.document?.channels).toBe('off');
    } finally {
      db.close();
    }
  });
});
