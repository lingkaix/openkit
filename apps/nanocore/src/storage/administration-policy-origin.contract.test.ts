// openkit-test-platform: posix
import { allocateEntityId, deriveEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterAll, expect, it } from 'vitest';
import { readAcceptedPolicyProposalInTx } from '../history/policy-proposal-proof.js';
import { switchOf } from '../test-support/conversation-policy.js';
import { disposeCores, seedTeam, startCore } from '../test-support/core-process.js';
import {
  configureModelProvider,
  proposePolicy,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import type { StorageReadTx } from './control-store.js';
import { coreTarget, workspaceTarget } from './workspace-target.js';

function view(db: Database.Database): StorageReadTx {
  return {
    get: <Row>(sql: string, ...params: unknown[]) =>
      db.prepare(sql).get(...params) as Row | undefined,
    all: <Row>(sql: string, ...params: unknown[]) => db.prepare(sql).all(...params) as Row[],
  };
}

afterAll(disposeCores);

it('A-POL-104, A-EVD-4: only a Policy proposal bound to the original private conversation, human and Tool can be read for review', async () => {
  const { dataRoot, administrator } = await seedTeam();
  const provider = await startModelProvider();
  let candidate: { artifactId: string; contentDigest: string };
  try {
    const core = await startCore({ dataRoot, mode: 'server' });
    try {
      await configureModelProvider(core, administrator.session, provider);
      const result = await proposePolicy(core, provider, administrator, (document) => ({
        ...document,
        statements: [switchOf(administrator.userId, 'channel')],
      }));
      candidate = result.candidate as typeof candidate;
    } finally {
      await core.stop();
    }
  } finally {
    await provider.close();
  }

  const root = new Database(coreTarget(dataRoot).dbPath, { fileMustExist: true });
  try {
    const workspaceId = root
      .prepare<[string], { id: string }>(
        'SELECT personal_workspace_id AS id FROM users WHERE id = ?'
      )
      .get(administrator.userId)?.id;
    if (!workspaceId) throw new Error('Missing personal Workspace');
    const target = await workspaceTarget(dataRoot, workspaceId);
    const db = new Database(target.dbPath, { fileMustExist: true });
    try {
      const ctx = {
        scope: 'core' as const,
        dbKey: 'core',
        generation: undefined,
        dataRoot,
        tx: view(root),
        workspaceViews: new Map([[workspaceId, view(db)]]),
      };
      const ref = {
        historyWorkspaceId: workspaceId,
        artifactVersion: 1 as const,
        artifactId: candidate.artifactId,
        contentDigest: candidate.contentDigest,
      };
      const read = () => readAcceptedPolicyProposalInTx(ctx, ref);
      const accepted = read();
      const { origin } = accepted;
      if (origin.kind !== 'tool') throw new Error('Missing original Tool');
      expect(origin).toMatchObject({
        historyWorkspaceId: workspaceId,
        responsibleUserId: administrator.userId,
        initiatingItemId: deriveEntityId('it', ['conversation-message', origin.turnId]),
        tool: 'administration.configuration.propose',
      });
      expect(
        db
          .prepare(
            'SELECT thread_id, turn_id, item_id, step_ordinal, request_id, status FROM capability_calls WHERE call_id = ?'
          )
          .get(origin.callId)
      ).toEqual({
        thread_id: origin.threadId,
        turn_id: origin.turnId,
        item_id: origin.toolItemId,
        step_ordinal: origin.stepOrdinal,
        request_id: origin.requestId,
        status: 'succeeded',
      });
      const wrongDigest = `sha256:${'ab'.repeat(32)}`;
      expect(() =>
        readAcceptedPolicyProposalInTx(ctx, { ...ref, contentDigest: wrongDigest })
      ).toThrow(
        expect.objectContaining({
          code: 'conflict',
          diagnostic: expect.objectContaining({ check: 'proposal-version' }),
        })
      );
      expect(() =>
        readAcceptedPolicyProposalInTx(ctx, { ...ref, historyWorkspaceId: allocateEntityId('ws') })
      ).toThrow(
        expect.objectContaining({
          code: 'conflict',
          diagnostic: expect.objectContaining({ check: 'proposal-views' }),
        })
      );

      // Change one retained fact on the stopped copy. Each rollback must restore the same proof.
      function dispute(
        store: Database.Database,
        sql: string,
        params: string[],
        code: 'conflict' | 'recovery_required',
        check?: string
      ) {
        store.exec('BEGIN');
        try {
          expect(store.prepare(sql).run(...params).changes).toBe(1);
          expect(read).toThrow(
            expect.objectContaining({
              code,
              ...(check ? { diagnostic: expect.objectContaining({ check }) } : {}),
            })
          );
        } finally {
          store.exec('ROLLBACK');
        }
        expect(read()).toEqual(accepted);
      }

      for (const change of [
        `json_set(record_json, '$.entryPath', 'conversation')`,
        `json_set(record_json, '$.privateOwnerUserId', '${allocateEntityId('usr')}')`,
      ])
        dispute(
          db,
          `UPDATE control_threads SET record_json = ${change} WHERE id = ?`,
          [origin.threadId],
          'conflict',
          'proposal-human'
        );
      const initial = 'WHERE artifact_id = ? AND accepted_version_id = 1';
      dispute(
        db,
        `UPDATE artifact_version_heads SET thread_id = ? ${initial}`,
        [allocateEntityId('th'), ref.artifactId],
        'conflict',
        'proposal-producer'
      );
      dispute(
        db,
        `UPDATE artifact_version_heads SET turn_id = ? ${initial}`,
        [allocateEntityId('tu'), ref.artifactId],
        'conflict',
        'proposal-producer'
      );
      dispute(
        db,
        `UPDATE artifact_version_heads SET input_hash = ? ${initial}`,
        [wrongDigest, ref.artifactId],
        'conflict',
        'proposal-command'
      );
      dispute(
        db,
        `UPDATE artifact_version_heads SET content_digest = ? ${initial}`,
        [wrongDigest, ref.artifactId],
        'recovery_required',
        'artifact-version-content'
      );
      dispute(
        db,
        "UPDATE control_product_entries SET is_current = 0 WHERE id = ? AND kind = 'item' AND is_current = 1",
        [origin.initiatingItemId],
        'conflict',
        'proposal-message'
      );
      dispute(
        db,
        "UPDATE control_product_entries SET is_current = 0 WHERE id = ? AND kind = 'item' AND is_current = 1",
        [origin.toolItemId],
        'conflict',
        'proposal-tool'
      );
      dispute(
        db,
        "UPDATE audit_events SET capability_call_id = NULL WHERE action = 'artifact.publish' AND capability_call_id = ?",
        [origin.callId],
        'conflict',
        'proposal-agent'
      );
      dispute(
        db,
        'UPDATE capability_calls SET step_ordinal = NULL, invocation_input_hash = NULL WHERE call_id = ?',
        [origin.callId],
        'recovery_required'
      );
      dispute(
        db,
        'UPDATE capability_calls SET invocation_input_hash = ? WHERE call_id = ?',
        [wrongDigest, origin.callId],
        'conflict',
        'proposal-input'
      );
      dispute(
        root,
        'UPDATE users SET personal_workspace_id = NULL WHERE id = ?',
        [administrator.userId],
        'conflict',
        'proposal-home'
      );
    } finally {
      db.close();
    }
  } finally {
    root.close();
  }
}, 90_000);
