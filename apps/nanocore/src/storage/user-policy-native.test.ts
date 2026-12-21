// openkit-test-platform: posix

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { describe, expect, it, onTestFinished } from 'vitest';
import { listSqliteAuditEvents, prepareAuditEvent } from '../audit-events.js';
import { recordProductPermissionDecision } from '../policy/permission-decisions.js';
import { readPermissionDecisionRowV1 } from '../policy/retained-records-v1.js';
import { FIXTURE_LOCAL_USER_ID } from '../test-support/local-user.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import { getCoreWriteTestSeams } from './core-write-test-seams.js';
import { openUserDb } from './db.js';
import { userDbPath } from './fs-layout.js';
import { applyScopedMigrations } from './migrate.js';

// A real native COMMIT hold decides User publication timing; awaiting a promise alone cannot prove it.
describe('User Policy covering FULL acknowledgement', () => {
  it.each(['before', 'after'] as const)(
    'holds the User decision tuple and participant Audit return %s their covering COMMIT',
    async (point) => {
      const root = mkdtempSync(join(tmpdir(), 'control-user-policy-full-'));
      onTestFinished(async () => {
        await shutdownControlStoreWorkerClient();
        rmSync(root, { recursive: true, force: true });
      });
      const userId = FIXTURE_LOCAL_USER_ID;
      const userDb = openUserDb(root, userId);
      try {
        applyScopedMigrations(userDb);
        userDb.sqlite.pragma('query_only = ON');
        const client = getControlStoreWorkerClient();
        const database = `user:${userDbPath(root, userId)}`;
        await client.open({
          database,
          path: userDbPath(root, userId),
          create: false,
          initialize: 'user',
        });
        // SQLite value 2 is FULL on the actual native writer connection, not this Main reader.
        await expect(
          client
            .write(database, [
              {
                mode: 'get',
                sql: 'SELECT synchronous AS synchronization FROM pragma_synchronous',
                parameters: [],
              },
            ])
            .then((outcome) => outcome.results)
        ).resolves.toMatchObject([{ mode: 'get', row: { synchronization: 2n } }]);
        const decisionId = allocateEntityId('pd');
        const digest = `sha256:${'a'.repeat(64)}`;
        const actor = { kind: 'user' as const, id: userId };
        const event = prepareAuditEvent({
          workspaceId: null,
          action: 'policy.participant',
          category: 'approval',
          outcome: 'succeeded',
          summary: 'Completed User Policy observation.',
          actor,
          policyInvocation: {
            binding: { id: 'user-observer', digest },
            operation: 'vault.binding-replace',
            stage: 'completed',
            mode: 'observe',
            policyRevision: digest,
            authorizationRevision: digest,
            proposalDigest: digest,
            subject: {
              principal: { kind: 'human', id: userId },
              onBehalfOf: null,
              actor,
              process: null,
              credentialKind: 'local',
              responsibleHumanId: userId,
            },
            participant: { id: 'test', version: digest },
            inputDigest: digest,
            outputDigest: digest,
            outcome: 'completed',
            startedAt: '2026-10-18T00:00:00Z',
            completedAt: '2026-10-18T00:00:01Z',
            capabilityCallId: null,
          },
          now: new Date('2026-10-18T00:00:01Z'),
        });
        const { action, workspaceId } = event;
        if (action !== 'policy.participant' || workspaceId !== null)
          throw new Error('Expected User participant Audit.');
        const seams = getCoreWriteTestSeams();
        const cutpoint =
          point === 'before' ? 'after-deciding-before-commit' : 'after-commit-before-reply';
        for (const kind of ['decision', 'participant'] as const) {
          const pause = seams.pauseWorkerAt(cutpoint, { databaseKey: database });
          onTestFinished(() => pause.disarm());
          let returned = false;
          const pending = Promise.resolve()
            .then(() =>
              kind === 'decision'
                ? recordProductPermissionDecision({
                    userDb,
                    decisionId,
                    ownerScope: 'user',
                    workspaceId: null,
                    policyEngineVersion: 'nanocore-policy:v1',
                    policySnapshotId: digest,
                    subjectSummary: { kind: 'human', id: userId },
                    action: 'vault.use',
                    resourceSummary: {
                      kind: 'container',
                      container: { kind: 'user', id: userId, owner: { kind: 'user', userId } },
                    },
                    contextSummary: {},
                    result: 'allow',
                    reasonCode: 'granted',
                    enforcementPoint: 'vault.binding-replace@decide',
                    auditActor: actor,
                  })
                : client.userCapability(userDb, {
                    kind: 'user-participant-audit',
                    userId,
                    event: { ...event, action, workspaceId },
                  })
            )
            .then((value) => {
              returned = true;
              return value;
            });
          try {
            await Promise.race([
              pause.reached,
              pending.then(() => {
                throw new Error('User publication returned before the real native COMMIT hold.');
              }),
            ]);
            await nextTurn();
            expect(returned).toBe(false);
            const reader = new Database(userDbPath(root, userId), {
              readonly: true,
              fileMustExist: true,
            });
            try {
              reader.pragma('query_only = ON');
              const rows = reader
                .prepare('SELECT * FROM permission_decisions')
                .all()
                .map(readPermissionDecisionRowV1);
              const events = listSqliteAuditEvents(reader);
              expect(rows).toHaveLength(kind === 'decision' && point === 'before' ? 0 : 1);
              expect(events).toHaveLength(
                (kind === 'participant' ? 1 : 0) + (point === 'after' ? 1 : 0)
              );
              if (rows.length)
                expect(events.find((value) => value.id === rows[0]!.auditEventId)).toMatchObject({
                  permissionDecisionId: decisionId,
                  workspaceId: null,
                });
              if (kind === 'participant' && point === 'after')
                expect(events.find((value) => value.id === event.id)).toEqual(event);
            } finally {
              reader.close();
            }
          } finally {
            pause.release();
            pause.disarm();
            await Promise.allSettled([pending]);
          }
          await pending;
          expect(returned).toBe(true);
        }
        const rows = userDb.sqlite
          .prepare('SELECT * FROM permission_decisions')
          .all()
          .map(readPermissionDecisionRowV1);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ decisionId, ownerScope: 'user', workspaceId: null });
        const events = listSqliteAuditEvents(userDb.sqlite);
        expect(events).toHaveLength(2);
        expect(events.find((value) => value.id === rows[0]!.auditEventId)).toMatchObject({
          permissionDecisionId: decisionId,
          outcome: 'succeeded',
          workspaceId: null,
        });
        expect(events.find((value) => value.id === event.id)).toEqual(event);
      } finally {
        if (userDb.sqlite.open) userDb.sqlite.close();
      }
    }
  );
});
