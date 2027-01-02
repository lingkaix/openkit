// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { PolicyConfigurationCandidateSchema } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { resolveSessionDeploymentAdminTokenIdOffMain } from '../auth/identity-storage.js';
import {
  createConfigurationRevisionRegistry,
  createConfigurationRevisionService,
} from '../config/configuration-revisions.js';
import { readArtifactVersionRecord } from '../history/artifact-version-records.js';
import { policyRevisionKind } from '../policy/policy-revision-kind.js';
import { restrictionOf } from '../test-support/conversation-policy.js';
import { copyRoot, disposeCores, seedTeam, startCore } from '../test-support/core-process.js';
import {
  configureModelProvider,
  proposePolicy,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import { getCoreStorageClient, shutdownCoreStorageClient } from './core-write-entry.js';
import { workspaceGenerationPath } from './fs-layout.js';
import { CORE_CALLER } from './storage-caller.js';
import { coreTarget, workspaceTarget } from './workspace-target.js';

const revisions = createConfigurationRevisionService(
  createConfigurationRevisionRegistry([policyRevisionKind])
);
const scope = { kind: 'server' } as const;
let team: Awaited<ReturnType<typeof seedTeam>>;
let candidate: { artifactId: string; artifactVersion: 1; contentDigest: string };

beforeAll(async () => {
  team = await seedTeam();
  const { dataRoot, administrator, member, workspaceId } = team;
  const provider = await startModelProvider();
  try {
    const core = await startCore({ dataRoot, mode: 'server' });
    try {
      await configureModelProvider(core, administrator.session, provider);
      const rule = restrictionOf(member.userId, ['workspace.write']);
      const result = await proposePolicy(core, provider, administrator, (document) => ({
        ...document,
        statements: [
          {
            ...rule,
            kind: 'permission',
            state: 'active',
            grant: { kind: 'ordinary' },
            author: { kind: 'human', id: administrator.userId },
            authority: { kind: 'human', userId: administrator.userId },
            authoredAt: '2026-12-26T00:00:00.000Z',
            scope: {
              ...rule.scope,
              resources: [
                {
                  kind: 'container',
                  container: {
                    kind: 'workspace',
                    owner: { kind: 'workspace', workspaceId },
                    id: workspaceId,
                  },
                },
              ],
            },
          },
        ],
      }));
      candidate = result.candidate as typeof candidate;
    } finally {
      await core.stop();
    }
  } finally {
    await provider.close();
  }
});
afterAll(disposeCores);

it.each(['release', 'cancel', 'expiry', 'generation', 'proof'] as const)(
  'Server Policy waits for a competing Workspace hold and checks the original review on release: %s',
  async (scenario) => {
    const dataRoot = await copyRoot(team.dataRoot);
    const userId = team.administrator.userId;
    const db = new Database(coreTarget(dataRoot).dbPath, { fileMustExist: true });
    const client = getCoreStorageClient(dataRoot);
    const writes = vi.spyOn(client, 'write');
    try {
      const historyWorkspaceId = db
        .prepare<[string], string>('SELECT personal_workspace_id FROM users WHERE id=?')
        .pluck()
        .get(userId);
      const sessionId = db
        .prepare<[string], string>('SELECT id FROM session WHERE user_id=?')
        .pluck()
        .get(userId);
      const adminTokenId = await resolveSessionDeploymentAdminTokenIdOffMain(dataRoot, userId);
      if (!historyWorkspaceId || !sessionId || !adminTokenId)
        throw new Error('Missing administrator facts');
      const { artifact } = readArtifactVersionRecord(
        join(dataRoot, 'workspaces', historyWorkspaceId),
        candidate.artifactId,
        1
      );
      if (artifact.origin.kind !== 'turn-output' || artifact.content.format !== 'json')
        throw new Error('Missing proposal');
      const body = PolicyConfigurationCandidateSchema.parse(JSON.parse(artifact.content.body));
      const input = {
        requestId: randomUUID(),
        expectedHeadRevisionId: body.expectedRevision,
        ...body.changes,
        proposer: body.policyProposal.proposer,
        actor: { kind: 'session', userId, sessionId, adminTokenId },
        serverMode: true,
        candidate,
        threadId: artifact.origin.threadId,
        turnId: artifact.origin.turnId,
        historyWorkspaceId,
        reviewContextDigest: body.reviewContextDigest,
      };
      const caller = { kind: 'user', userId, isDeploymentAdministrator: true } as const;
      const effects = () =>
        db
          .prepare(`SELECT (SELECT revision_id FROM policy_heads WHERE scope_kind='server') AS head,
        (SELECT count(*) FROM policy_revisions) AS revisions,
        (SELECT count(*) FROM audit_events) AS audits,
        (SELECT count(*) FROM idempotency_requests) AS receipts`)
          .get() as { head: string; revisions: number; audits: number; receipts: number };
      const before = effects();
      expect(before.head).toBe(body.expectedRevision);
      const held = scenario === 'proof' ? historyWorkspaceId : team.workspaceId;
      const target = await workspaceTarget(dataRoot, held);
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const freeze = client.withWorkspaceFreeze(held, async () => {
        entered.resolve();
        await release.promise;
      });
      const controller = new AbortController();
      const publish = () =>
        revisions.publish(dataRoot, 'policy', scope, input, caller, { signal: controller.signal });
      let result: ReturnType<typeof publish>;
      try {
        await Promise.race([entered.promise, freeze]);
        if (scenario === 'release') {
          await expect(
            revisions.publish(dataRoot, 'policy', scope, input, CORE_CALLER)
          ).rejects.toMatchObject({ code: 'frozen', commit: 'not-committed' });
          writes.mockClear();
        }
        result = publish();
        // A later Core read crosses the same Worker queue after the first submission, without releasing the hold.
        const settled = result.then(
          () => 'committed',
          (error: unknown) => error
        );
        await expect.poll(() => writes.mock.calls.length).toBe(1);
        await revisions.readHead(dataRoot, 'policy', scope, caller);
        expect(await Promise.race([settled, Promise.resolve('pending')])).toBe('pending');
        expect(effects()).toEqual(before);
        if (scenario === 'cancel') {
          controller.abort();
          await expect(result).rejects.toMatchObject({
            code: 'unavailable',
            commit: 'not-committed',
          });
        } else if (scenario === 'expiry') {
          expect(
            db.prepare('UPDATE session SET expires_at=0 WHERE id=?').run(sessionId).changes
          ).toBe(1);
        } else if (scenario === 'generation') {
          // A valid replacement must invalidate the old review even when every byte is identical.
          copyFileSync(
            target.dbPath,
            workspaceGenerationPath(join(dataRoot, 'workspaces', held), held, 2)
          );
          expect(
            db
              .prepare(
                'UPDATE workspace_registry SET active_db_generation=2, revision=revision+1 WHERE workspace_id=?'
              )
              .run(held).changes
          ).toBe(1);
        } else if (scenario === 'proof') {
          const history = new Database(target.dbPath, { fileMustExist: true });
          try {
            expect(
              history
                .prepare('UPDATE artifact_version_heads SET input_hash=? WHERE artifact_id=?')
                .run(`sha256:${'ab'.repeat(32)}`, candidate.artifactId).changes
            ).toBe(1);
          } finally {
            history.close();
          }
        }
      } finally {
        release.resolve();
        await freeze;
      }
      if (scenario === 'release') {
        const committed = await result;
        expect(committed.replayed).toBe(false);
        expect(effects()).toEqual({
          head: committed.revisionId,
          revisions: before.revisions + 1,
          audits: before.audits + 1,
          receipts: before.receipts + 1,
        });
      } else {
        if (scenario === 'expiry')
          await expect(result).rejects.toMatchObject({ code: 'session_invalid' });
        if (scenario === 'generation')
          await expect(result).rejects.toMatchObject({
            code: 'conflict',
            storageCheck: 'revision-review-context-stale',
          });
        if (scenario === 'proof')
          await expect(result).rejects.toMatchObject({
            code: 'conflict',
            storageCheck: 'proposal-command',
          });
        expect(effects()).toEqual(before);
      }
      expect(writes).toHaveBeenCalledTimes(1);
    } finally {
      writes.mockRestore();
      db.close();
      await shutdownCoreStorageClient(dataRoot, { drain: true });
    }
  }
);
