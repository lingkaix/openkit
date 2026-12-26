// openkit-test-platform: posix
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, describe, expect, it } from 'vitest';
import { disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';
import { eventually } from '../test-support/outside-host.js';
import { importFile } from '../test-support/workspace-content.js';
import { artifactFilePayloadPath } from './artifacts/file-records.js';
import { coreDbPath, workspaceGenerationPath } from './fs-layout.js';

afterAll(async () => {
  await disposeCores();
});

const sha256 = (text: string) => `sha256:${createHash('sha256').update(text).digest('hex')}`;

function withStoppedWorkspaceDb(
  dataRoot: string,
  workspaceId: string,
  run: (db: Database.Database) => void
): void {
  const coreDb = new Database(coreDbPath(dataRoot), { readonly: true });
  let generation: number;
  try {
    const row = coreDb
      .prepare(
        'SELECT active_db_generation AS generation FROM workspace_registry WHERE workspace_id = ?'
      )
      .get(workspaceId) as { generation: number } | undefined;
    if (!row?.generation) throw new Error(`Missing active generation for ${workspaceId}`);
    generation = row.generation;
  } finally {
    coreDb.close();
  }
  const wsPath = workspaceGenerationPath(
    join(dataRoot, 'workspaces', workspaceId),
    workspaceId,
    generation
  );
  const wsDb = new Database(wsPath);
  try {
    run(wsDb);
  } finally {
    wsDb.close();
  }
}

describe('Evaluation public HTTP contract (docs/core/work-model.md, A-PRT-103..106, legacy:docs/specs/20261017-evaluation_foundation.md)', () => {
  it('supports candidate-set create/list/read/select and judgement-add across all three targets over HTTP with replay, conflict after expiry/pruning, file-digest enforcement, restart durability, and archive refusal', async () => {
    const team = await seedTeam();
    let core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
    try {
      const { workspaceId, owner, member, outsider } = team;

      const importCandidate = async (title: string, bytes: string) => {
        const imported = ok(await importFile(core, workspaceId, { title, bytes }, owner.session));
        return {
          artifactId: imported.artifactId as string,
          artifactVersion: imported.artifactVersion as number,
          contentDigest: sha256(bytes),
        };
      };

      const candA = await importCandidate('Draft A', 'Candidate text alpha');
      const candB = await importCandidate('Draft B', 'Candidate text beta');
      const candC = await importCandidate('Draft C', 'Candidate text gamma');

      // Create one Workspace Material with a saved revision for material-range judgement testing.
      const matCreateReq = randomUUID();
      const { materialId } = ok(
        await core.call(
          'material.create',
          {
            workspaceId,
            requestId: matCreateReq,
            title: 'Reference note',
            kind: 'text',
            sensitivity: 'internal',
          },
          owner.session,
          matCreateReq
        )
      );
      const matText = 'The quick brown fox jumps over the lazy dog.';
      const matSaveReq = randomUUID();
      const matRevision = ok(
        await core.call(
          'material.revision-save',
          {
            workspaceId,
            materialId,
            requestId: matSaveReq,
            expectedRevisionId: null,
            contentDigest: sha256(matText),
            content: matText,
          },
          owner.session,
          matSaveReq
        )
      );

      // 1. Candidate-set create: rejects bad digest (400) and duplicate candidates (400).
      const badDigestReq = randomUUID();
      const badDigest = await core.call(
        'evaluation.candidate-set-create',
        {
          workspaceId,
          requestId: badDigestReq,
          candidates: [{ ...candA, contentDigest: sha256('wrong-bytes') }, candB],
        },
        owner.session,
        badDigestReq
      );
      expect(badDigest.status, badDigest.raw).toBe(400);
      expect(badDigest.body?.code).toBe('source_digest_mismatch');

      const dupReq = randomUUID();
      const dupReply = await core.call(
        'evaluation.candidate-set-create',
        { workspaceId, requestId: dupReq, candidates: [candA, candA] },
        owner.session,
        dupReq
      );
      expect(dupReply.status, dupReply.raw).toBe(400);

      // Create shared candidate set (201), replay (201), and conflict (409 idempotency_key_conflict).
      const sharedSetReq = randomUUID();
      const sharedSetInput = { workspaceId, requestId: sharedSetReq, candidates: [candA, candB] };
      const sharedSetReply = await core.call(
        'evaluation.candidate-set-create',
        sharedSetInput,
        owner.session,
        sharedSetReq
      );
      expect(sharedSetReply.status, sharedSetReply.raw).toBe(201);
      const sharedSet = ok(sharedSetReply);
      expect(sharedSet.candidateSetId).toBe(sharedSetReq);
      expect(sharedSet.candidates).toEqual([candA, candB]);
      expect(sharedSet.judgements).toEqual([]);

      const sharedSetReplay = ok(
        await core.call(
          'evaluation.candidate-set-create',
          sharedSetInput,
          owner.session,
          sharedSetReq
        )
      );
      expect(sharedSetReplay).toEqual(sharedSet);

      const sharedSetConflict = await core.call(
        'evaluation.candidate-set-create',
        { workspaceId, requestId: sharedSetReq, candidates: [candB, candA] },
        owner.session,
        sharedSetReq
      );
      expect(sharedSetConflict.status, sharedSetConflict.raw).toBe(409);
      expect(sharedSetConflict.body?.code).toBe('idempotency_key_conflict');

      // 2. Authorized Workspace members read and list; outsider is refused (403).
      const memberList = ok(
        await core.call('evaluation.candidate-set-list', { workspaceId }, member.session)
      );
      expect(
        memberList.items.map((item: { candidateSetId: string }) => item.candidateSetId)
      ).toEqual([sharedSetReq]);

      const memberRead = ok(
        await core.call(
          'evaluation.candidate-set-read',
          { workspaceId, candidateSetId: sharedSetReq },
          member.session
        )
      );
      expect(memberRead.candidateSetId).toBe(sharedSetReq);

      const outsiderList = await core.call(
        'evaluation.candidate-set-list',
        { workspaceId },
        outsider.session
      );
      expect(outsiderList.status, outsiderList.raw).toBe(403);

      // 3. Candidate-set select: rejects non-member choice (400), records choice (200), replays prefix, refuses conflict.
      const badChoiceReq = randomUUID();
      const badChoice = await core.call(
        'evaluation.candidate-set-select',
        {
          workspaceId,
          candidateSetId: sharedSetReq,
          requestId: badChoiceReq,
          choice: candC,
        },
        owner.session,
        badChoiceReq
      );
      expect(badChoice.status, badChoice.raw).toBe(400);

      const selectReq = randomUUID();
      const selectInput = {
        workspaceId,
        candidateSetId: sharedSetReq,
        requestId: selectReq,
        choice: candB,
        note: 'Clearer phrasing',
      };
      const selected = ok(
        await core.call('evaluation.candidate-set-select', selectInput, owner.session, selectReq)
      );
      expect(selected.judgements).toHaveLength(1);
      expect(selected.judgements[0]).toMatchObject({
        kind: 'select',
        requestId: selectReq,
        choice: candB,
        note: 'Clearer phrasing',
      });

      const selectConflict = await core.call(
        'evaluation.candidate-set-select',
        { ...selectInput, choice: candA },
        owner.session,
        selectReq
      );
      expect(selectConflict.status, selectConflict.raw).toBe(409);
      expect(selectConflict.body?.code).toBe('idempotency_key_conflict');

      // 4. evaluation.judgement-add on candidate-set, artifact-version, and material-range.
      const setJudgeReq = randomUUID();
      const setJudgeInput = {
        workspaceId,
        requestId: setJudgeReq,
        judgement: {
          kind: 'rate' as const,
          target: { kind: 'candidate-set' as const, candidateSetId: sharedSetReq },
          choice: { value: 5, lowerBound: 1, upperBound: 5 },
          note: 'Strong comparison',
        },
      };
      const setJudged = ok(
        await core.call('evaluation.judgement-add', setJudgeInput, owner.session, setJudgeReq)
      );
      expect(setJudged.judgement.kind).toBe('rate');
      expect(setJudged.judgement.requestId).toBe(setJudgeReq);

      // Replaying selectReq after a second judgement returns the exact prefix (length 1).
      const selectReplayAfterLater = ok(
        await core.call('evaluation.candidate-set-select', selectInput, owner.session, selectReq)
      );
      expect(selectReplayAfterLater.judgements).toHaveLength(1);
      expect(selectReplayAfterLater).toEqual(selected);

      // Replaying createReq after selections/judgements returns the original creation shape (judgements: []).
      const createReplayAfterLater = ok(
        await core.call(
          'evaluation.candidate-set-create',
          sharedSetInput,
          owner.session,
          sharedSetReq
        )
      );
      expect(createReplayAfterLater).toEqual(sharedSet);

      // Artifact-version judgement: appends through artifact_reviews, visible via artifact.review-list.
      const artJudgeReq = randomUUID();
      const artJudgeInput = {
        workspaceId,
        requestId: artJudgeReq,
        judgement: {
          kind: 'accept' as const,
          target: { kind: 'artifact-version' as const, ...candA },
          choice: null,
          note: 'Accurate draft',
        },
      };
      const artJudged = ok(
        await core.call('evaluation.judgement-add', artJudgeInput, owner.session, artJudgeReq)
      );
      expect(artJudged.judgement.kind).toBe('accept');
      expect(artJudged.judgement.requestId).toBe(artJudgeReq);

      const reviews = ok(
        await core.call(
          'artifact.review-list',
          { workspaceId, artifactId: candA.artifactId },
          owner.session
        )
      );
      expect(
        reviews.reviews.some((r: { judgements: Array<{ requestId: string; kind: string }> }) =>
          r.judgements.some((j) => j.requestId === artJudgeReq && j.kind === 'accept')
        )
      ).toBe(true);

      const artBadDigestReq = randomUUID();
      const artBadDigest = await core.call(
        'evaluation.judgement-add',
        {
          workspaceId,
          requestId: artBadDigestReq,
          judgement: {
            kind: 'reject' as const,
            target: {
              kind: 'artifact-version' as const,
              ...candA,
              contentDigest: sha256('different-bytes'),
            },
            choice: null,
          },
        },
        owner.session,
        artBadDigestReq
      );
      expect(artBadDigest.status, artBadDigest.raw).toBe(400);
      expect(artBadDigest.body?.code).toBe('source_digest_mismatch');

      // Material-range judgement + cross-target requestId conflict against candidate-set.
      const matJudgeReq = randomUUID();
      const matJudgeInput = {
        workspaceId,
        requestId: matJudgeReq,
        judgement: {
          kind: 'rate' as const,
          target: {
            kind: 'material-range' as const,
            materialId,
            revisionId: matRevision.revisionId,
            contentDigest: sha256(matText),
            start: 4,
            end: 9,
            originalText: 'quick',
          },
          choice: { value: 4, lowerBound: 1, upperBound: 5 },
          note: 'Good wording',
        },
      };
      const matJudged = ok(
        await core.call('evaluation.judgement-add', matJudgeInput, owner.session, matJudgeReq)
      );
      expect(matJudged.judgement.requestId).toBe(matJudgeReq);
      expect(matJudged.judgement.target.kind).toBe('material-range');

      const crossTargetConflict = await core.call(
        'evaluation.judgement-add',
        {
          workspaceId,
          requestId: matJudgeReq,
          judgement: {
            kind: 'accept' as const,
            target: { kind: 'candidate-set' as const, candidateSetId: sharedSetReq },
            choice: null,
          },
        },
        owner.session,
        matJudgeReq
      );
      expect(crossTargetConflict.status, crossTargetConflict.raw).toBe(409);
      expect(crossTargetConflict.body?.code).toBe('idempotency_key_conflict');

      // 5. Create a second candidate set so within-family and cross-family expiry/pruning conflicts can be proven.
      const secondSetReq = randomUUID();
      const secondSet = ok(
        await core.call(
          'evaluation.candidate-set-create',
          { workspaceId, requestId: secondSetReq, candidates: [candB, candC] },
          owner.session,
          secondSetReq
        )
      );
      expect(secondSet.candidateSetId).toBe(secondSetReq);

      // 6. Full Core restart + receipt expiry and pruning (A-PRT-103..106):
      //    age matJudgeReq beyond 7 days, and prune setJudgeReq + artJudgeReq receipts completely.
      await core.stop();
      withStoppedWorkspaceDb(team.dataRoot, workspaceId, (wsDb) => {
        wsDb
          .prepare(
            `UPDATE idempotency_requests
             SET created_at = '2019-12-25T00:00:00.000Z', expires_at = '2020-01-01T00:00:00.000Z'
             WHERE request_id = ?`
          )
          .run(matJudgeReq);
        wsDb
          .prepare(`DELETE FROM idempotency_requests WHERE request_id IN (?, ?)`)
          .run(setJudgeReq, artJudgeReq);
      });
      core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });

      const afterRestart = ok(
        await core.call(
          'evaluation.candidate-set-read',
          { workspaceId, candidateSetId: sharedSetReq },
          owner.session
        )
      );
      expect(afterRestart.judgements.map((j: { requestId: string }) => j.requestId)).toEqual([
        selectReq,
        setJudgeReq,
      ]);

      // Exact repeats still replay after expiry and pruning.
      expect(
        ok(await core.call('evaluation.judgement-add', setJudgeInput, owner.session, setJudgeReq))
      ).toEqual(setJudged);
      expect(
        ok(await core.call('evaluation.judgement-add', artJudgeInput, owner.session, artJudgeReq))
      ).toEqual(artJudged);
      expect(
        ok(await core.call('evaluation.judgement-add', matJudgeInput, owner.session, matJudgeReq))
      ).toEqual(matJudged);

      // Cross-family switched target after expiry: Material requestId -> CandidateSet or Artifact must conflict (409).
      const expiredCrossSet = await core.call(
        'evaluation.judgement-add',
        {
          workspaceId,
          requestId: matJudgeReq,
          judgement: {
            kind: 'accept' as const,
            target: { kind: 'candidate-set' as const, candidateSetId: sharedSetReq },
            choice: null,
          },
        },
        owner.session,
        matJudgeReq
      );
      expect(expiredCrossSet.status, expiredCrossSet.raw).toBe(409);
      expect(expiredCrossSet.body?.code).toBe('idempotency_key_conflict');

      const expiredCrossArt = await core.call(
        'evaluation.judgement-add',
        {
          workspaceId,
          requestId: matJudgeReq,
          judgement: {
            kind: 'accept' as const,
            target: { kind: 'artifact-version' as const, ...candB },
            choice: null,
          },
        },
        owner.session,
        matJudgeReq
      );
      expect(expiredCrossArt.status, expiredCrossArt.raw).toBe(409);
      expect(expiredCrossArt.body?.code).toBe('idempotency_key_conflict');

      // Within-family switched target after pruning: CandidateSet 1 -> CandidateSet 2, and Artifact A -> Artifact B must conflict (409).
      const prunedWithinSet = await core.call(
        'evaluation.judgement-add',
        {
          workspaceId,
          requestId: setJudgeReq,
          judgement: {
            kind: 'accept' as const,
            target: { kind: 'candidate-set' as const, candidateSetId: secondSetReq },
            choice: null,
          },
        },
        owner.session,
        setJudgeReq
      );
      expect(prunedWithinSet.status, prunedWithinSet.raw).toBe(409);
      expect(prunedWithinSet.body?.code).toBe('idempotency_key_conflict');

      const prunedWithinArt = await core.call(
        'evaluation.judgement-add',
        {
          workspaceId,
          requestId: artJudgeReq,
          judgement: {
            kind: 'accept' as const,
            target: { kind: 'artifact-version' as const, ...candB },
            choice: null,
          },
        },
        owner.session,
        artJudgeReq
      );
      expect(prunedWithinArt.status, prunedWithinArt.raw).toBe(409);
      expect(prunedWithinArt.body?.code).toBe('idempotency_key_conflict');

      // Confirm no extra judgements were appended to either Candidate Set.
      expect(
        ok(
          await core.call(
            'evaluation.candidate-set-read',
            { workspaceId, candidateSetId: sharedSetReq },
            owner.session
          )
        ).judgements.map((j: { requestId: string }) => j.requestId)
      ).toEqual([selectReq, setJudgeReq]);
      expect(
        ok(
          await core.call(
            'evaluation.candidate-set-read',
            { workspaceId, candidateSetId: secondSetReq },
            owner.session
          )
        ).judgements
      ).toEqual([]);

      // 7. Same-size changed file Artifact bytes (work-model.md, Evaluation Foundation line 51):
      //    flip one byte in candC's stored file while keeping identical length and mode.
      const candCPath = artifactFilePayloadPath(
        join(team.dataRoot, 'workspaces', workspaceId),
        candC.artifactId,
        candC.artifactVersion
      );
      const originalBytes = readFileSync(candCPath);
      const originalMode = statSync(candCPath).mode & 0o777;
      const modifiedBytes = Buffer.from(originalBytes);
      modifiedBytes[0] = (modifiedBytes[0]! ^ 0x01) & 0xff;
      chmodSync(candCPath, 0o600);
      writeFileSync(candCPath, modifiedBytes);
      chmodSync(candCPath, originalMode);
      try {
        const corruptedSetReq = randomUUID();
        const corruptedSet = await core.call(
          'evaluation.candidate-set-create',
          { workspaceId, requestId: corruptedSetReq, candidates: [candA, candC] },
          owner.session,
          corruptedSetReq
        );
        expect(corruptedSet.status, corruptedSet.raw).toBe(409);
        expect(corruptedSet.body?.code).toBe('recovery_required');

        const corruptedArtReq = randomUUID();
        const corruptedArt = await core.call(
          'evaluation.judgement-add',
          {
            workspaceId,
            requestId: corruptedArtReq,
            judgement: {
              kind: 'accept' as const,
              target: { kind: 'artifact-version' as const, ...candC },
              choice: null,
            },
          },
          owner.session,
          corruptedArtReq
        );
        expect(corruptedArt.status, corruptedArt.raw).toBe(409);
        expect(corruptedArt.body?.code).toBe('recovery_required');

        // Existing set referencing candC also refuses read, list, select, and judgement consistently.
        const corruptedRead = await core.call(
          'evaluation.candidate-set-read',
          { workspaceId, candidateSetId: secondSetReq },
          owner.session
        );
        expect(corruptedRead.status, corruptedRead.raw).toBe(409);
        expect(corruptedRead.body?.code).toBe('recovery_required');

        const corruptedList = await core.call(
          'evaluation.candidate-set-list',
          { workspaceId },
          owner.session
        );
        expect(corruptedList.status, corruptedList.raw).toBe(409);
        expect(corruptedList.body?.code).toBe('recovery_required');

        const corruptedSelectReq = randomUUID();
        const corruptedSelect = await core.call(
          'evaluation.candidate-set-select',
          {
            workspaceId,
            candidateSetId: secondSetReq,
            requestId: corruptedSelectReq,
            choice: candB,
            note: 'Choose B',
          },
          owner.session,
          corruptedSelectReq
        );
        expect(corruptedSelect.status, corruptedSelect.raw).toBe(409);
        expect(corruptedSelect.body?.code).toBe('recovery_required');
      } finally {
        chmodSync(candCPath, 0o600);
        writeFileSync(candCPath, originalBytes);
        chmodSync(candCPath, originalMode);
      }

      // 8. Archived Workspace still allows read/list and refuses writes cleanly (never 503).
      const archive = () => core.call('workspace.archive', { workspaceId }, owner.session);
      await eventually('workspace archive for evaluation checks', async () =>
        (await archive()).body?.state === 'archived' ? true : undefined
      );

      expect(
        ok(
          await core.call(
            'evaluation.candidate-set-read',
            { workspaceId, candidateSetId: sharedSetReq },
            owner.session
          )
        ).candidateSetId
      ).toBe(sharedSetReq);

      const postArchiveReq = randomUUID();
      const postArchiveCreate = await core.call(
        'evaluation.candidate-set-create',
        { workspaceId, requestId: postArchiveReq, candidates: [candA, candB] },
        owner.session,
        postArchiveReq
      );
      expect(postArchiveCreate.status, postArchiveCreate.raw).toBeGreaterThanOrEqual(400);
      expect(postArchiveCreate.status, postArchiveCreate.raw).not.toBe(503);
    } finally {
      await core.stop();
    }
  });
});
