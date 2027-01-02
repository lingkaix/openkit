// openkit-test-platform: posix
import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { withUploadedFile } from '../files/artifacts.js';
import { FileStorageAdmission } from '../files/file-admission.js';
import {
  ControlMaterialCommandInputSchema,
  executeControlMaterialCommand,
} from '../files/workspace-materials.js';
import { openThread } from '../history/thread-commands.js';
import { workspaceHistory } from '../history/work-history.js';
import { createTurn, endTurn } from '../history/work-history-writes.js';
import { importArtifact, outputArtifact } from '../history/workspace-artifacts.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS } from '../storage/storage-caller.js';
import {
  createWorkspaceFixture,
  type WorkspaceFixture,
} from '../test-support/workspace-fixture.js';
import { createEvaluationOperationImplementations } from './evaluation-operations.js';

const sha256 = (text: string) => `sha256:${createHash('sha256').update(text).digest('hex')}`;

/** Internal test (V-9): exercises the Evaluation implementation factory and storage operations directly. */
describe('Evaluation internal storage checks', () => {
  const fixtures: WorkspaceFixture[] = [];

  afterEach(async () => {
    while (fixtures.length > 0) {
      await fixtures.pop()?.close();
    }
  });

  it('omits candidate sets containing a private-thread Artifact from other members and refuses model delivery on restricted Materials', async () => {
    const OWNER = 'usr_00000000-0000-7000-8000-000000000011';
    const MEMBER = 'usr_00000000-0000-7000-8000-000000000012';
    const fixture = await createWorkspaceFixture([OWNER, MEMBER]);
    fixtures.push(fixture);

    const scopeFor = (userId: string) =>
      workspaceHistory(fixture.dataRoot, fixture.workspaceId, {
        kind: 'user',
        userId,
        isDeploymentAdministrator: false,
        closed: EMPTY_CLOSED_THREADS,
      });
    const ctxFor = (userId: string, delivery: 'human' | 'model' = 'human') => ({
      kind: 'public' as const,
      actor: {
        kind: 'session' as const,
        userId,
        sessionId: 'auth_00000000-0000-7000-8000-000000000099',
      },
      actorRef: { kind: 'user' as const, id: userId },
      caller: {
        kind: 'user' as const,
        userId,
        isDeploymentAdministrator: false,
        closed: EMPTY_CLOSED_THREADS,
      },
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
      {
        kind: 'user',
        userId: OWNER,
        isDeploymentAdministrator: false,
        closed: EMPTY_CLOSED_THREADS,
      }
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
