// openkit-test-platform: posix
import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { allocateEntityId } from '@openkit/protocol';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { importArtifact, outputArtifact, withUploadedFile } from '../artifacts.js';
import { openThread } from '../runtime/thread-commands.js';
import { workspaceHistory } from '../runtime/work-history.js';
import { createTurn, endTurn } from '../runtime/work-history-writes.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';
import { eventually } from '../test-support/outside-host.js';
import { createStorageFixture, type StorageFixture } from '../test-support/storage-fixture.js';
import { importFile } from '../test-support/workspace-content.js';
import {
  ControlMaterialCommandInputSchema,
  executeControlMaterialCommand,
} from '../workspace-materials.js';
import { createEvaluationOperationImplementations } from './evaluation-operations.js';

afterAll(async () => {
  await disposeCores();
});

const sha256 = (text: string) => `sha256:${createHash('sha256').update(text).digest('hex')}`;

describe('Evaluation public contract (CLEAN-BASE-1222)', () => {
  const fixtures: StorageFixture[] = [];

  afterEach(async () => {
    while (fixtures.length > 0) {
      await fixtures.pop()?.close();
    }
  });

  it('supports candidate-set create/list/read/select and judgement-add across all three targets over HTTP with replay, conflict, restart durability, and archive refusal', async () => {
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
      expect(memberList.items.map((item) => item.candidateSetId)).toEqual([sharedSetReq]);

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
        reviews.reviews.some((r) =>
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

      // 5. Full Core restart preserves candidate sets, selections, judgements, and exact replays.
      await core.stop();
      core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });

      const afterRestart = ok(
        await core.call(
          'evaluation.candidate-set-read',
          { workspaceId, candidateSetId: sharedSetReq },
          owner.session
        )
      );
      expect(afterRestart.judgements.map((j) => j.requestId)).toEqual([selectReq, setJudgeReq]);

      expect(
        ok(await core.call('evaluation.judgement-add', setJudgeInput, owner.session, setJudgeReq))
      ).toEqual(setJudged);
      expect(
        ok(await core.call('evaluation.judgement-add', artJudgeInput, owner.session, artJudgeReq))
      ).toEqual(artJudged);
      expect(
        ok(await core.call('evaluation.judgement-add', matJudgeInput, owner.session, matJudgeReq))
      ).toEqual(matJudged);

      // 6. Archived Workspace still allows read/list and refuses writes cleanly (never 503).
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

  it('omits candidate sets containing a private-thread Artifact from other members and refuses model delivery on restricted Materials', async () => {
    const OWNER = 'usr_00000000-0000-7000-8000-000000000011';
    const MEMBER = 'usr_00000000-0000-7000-8000-000000000012';
    const fixture = createStorageFixture([OWNER, MEMBER]);
    fixtures.push(fixture);

    const scopeFor = (userId: string) =>
      workspaceHistory(fixture.dataRoot, fixture.workspaceId, {
        kind: 'user',
        userId,
        isDeploymentAdministrator: false,
      });
    const ctxFor = (userId: string, delivery: 'human' | 'model' = 'human') => ({
      kind: 'public' as const,
      actor: {
        kind: 'session' as const,
        userId,
        sessionId: 'auth_00000000-0000-7000-8000-000000000099',
      },
      actorRef: { kind: 'user' as const, id: userId },
      caller: { kind: 'user' as const, userId, isDeploymentAdministrator: false },
      delivery,
      scope: { kind: 'workspace' as const, workspaceId: fixture.workspaceId },
    });

    const uploadCandidate = async (title: string, bytes: string) => {
      const digest = sha256(bytes);
      const imported = await withUploadedFile(
        {
          dataRoot: fixture.dataRoot,
          workspaceId: fixture.workspaceId,
          admission: new FileStorageAdmission(fixture.dataRoot, () => 0n),
          source: Readable.from([Buffer.from(bytes)]),
          byteLength: Buffer.byteLength(bytes),
          contentDigest: digest,
        },
        (payloadPath) =>
          importArtifact(scopeFor(OWNER), {
            actor: { kind: 'user', id: OWNER },
            requestId: randomUUID(),
            title,
            mediaType: 'text/plain',
            byteLength: Buffer.byteLength(bytes),
            contentDigest: digest,
            payloadPath,
          })
      );
      return {
        artifactId: imported.artifactId,
        artifactVersion: imported.artifactVersion,
        contentDigest: digest,
      };
    };

    const privateThread = await openThread(scopeFor(OWNER), {
      actor: { kind: 'user', id: OWNER },
      authentication: null,
      userId: OWNER,
      visibility: 'private',
      requestId: randomUUID(),
      name: 'Owner private thread',
    });

    const sharedCand = await uploadCandidate('Shared', 'Shared visible text');
    const coreScope = workspaceHistory(fixture.dataRoot, fixture.workspaceId, CORE_CALLER);
    const turnId = allocateEntityId('tu');
    await createTurn(coreScope, {
      turn: {
        id: turnId,
        owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
        threadId: privateThread.id,
        triggerActor: { kind: 'user', id: OWNER },
        agentId: null,
        error: null,
        configVersion: null,
        startedAt: null,
        completedAt: null,
        durationMs: null,
      },
      preview: 'Create private output',
      start: true,
    });
    const privateArtifact = await outputArtifact(coreScope, {
      turnId,
      requestId: randomUUID(),
      artifactId: allocateEntityId('ar'),
      kind: 'summary',
      title: 'Private summary',
      content: { format: 'json', body: JSON.stringify({ note: 'Private hidden text' }) },
    });
    await endTurn(coreScope, turnId, { outcome: 'completed' });
    const privateCand = {
      artifactId: privateArtifact.id,
      artifactVersion: privateArtifact.version,
      contentDigest: privateArtifact.contentDigest,
    };

    const ops = createEvaluationOperationImplementations({ dataRoot: fixture.dataRoot });
    const setId = randomUUID();
    const created = await ops['evaluation.candidate-set-create'](
      { workspaceId: fixture.workspaceId, requestId: setId, candidates: [sharedCand, privateCand] },
      ctxFor(OWNER) as never
    );
    expect(created.candidateSetId).toBe(setId);

    // Owner sees the private-backed candidate set.
    expect(
      (
        await ops['evaluation.candidate-set-list'](
          { workspaceId: fixture.workspaceId },
          ctxFor(OWNER) as never
        )
      ).items.map((item) => item.candidateSetId)
    ).toEqual([setId]);

    // Member gets an empty list (no partial membership disclosure) and 404 on direct read or judgement.
    expect(
      (
        await ops['evaluation.candidate-set-list'](
          { workspaceId: fixture.workspaceId },
          ctxFor(MEMBER) as never
        )
      ).items
    ).toEqual([]);

    await expect(
      ops['evaluation.candidate-set-read'](
        { workspaceId: fixture.workspaceId, candidateSetId: setId },
        ctxFor(MEMBER) as never
      )
    ).rejects.toMatchObject({ code: 'not_found', status: 404 });

    await expect(
      ops['evaluation.judgement-add'](
        {
          workspaceId: fixture.workspaceId,
          requestId: randomUUID(),
          judgement: {
            kind: 'accept',
            target: { kind: 'artifact-version', ...privateCand },
            choice: null,
            note: null,
            extensions: {},
          },
        },
        ctxFor(MEMBER) as never
      )
    ).rejects.toMatchObject({ code: 'not_found', status: 404 });

    // Restricted Material refuses model-delivered material-range judgements with 409 sensitive_content.
    const now = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    const matReqId = randomUUID();
    const createdMat = await executeControlMaterialCommand(
      { dataRoot: fixture.dataRoot, workspaceId: fixture.workspaceId },
      ControlMaterialCommandInputSchema.parse({
        mode: 'create',
        input: {
          requestId: matReqId,
          title: 'Restricted doc',
          kind: 'text',
          sensitivity: 'restricted',
          acceptedAt: now,
          actor: { kind: 'user', id: OWNER },
        },
        receipt: {
          command: 'material.create',
          requestId: matReqId,
          scope: { workspaceId: fixture.workspaceId },
          responseKind: 'material',
          createdAt: now,
          expiresAt,
        },
      }),
      { kind: 'user', userId: OWNER, isDeploymentAdministrator: false }
    );
    if (createdMat.mode !== 'create') throw new Error('Expected material create');

    await expect(
      ops['evaluation.judgement-add'](
        {
          workspaceId: fixture.workspaceId,
          requestId: randomUUID(),
          judgement: {
            kind: 'accept',
            target: {
              kind: 'material-range',
              materialId: createdMat.value.materialId,
              revisionId: 'mrev_00000000-0000-7000-8000-000000000001',
              contentDigest: sha256('secret'),
              start: 0,
              end: 4,
              originalText: 'secr',
            },
            choice: null,
            note: null,
            extensions: {},
          },
        },
        ctxFor(OWNER, 'model') as never
      )
    ).rejects.toMatchObject({ code: 'sensitive_content', status: 409 });
  });
});
