// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { disposeCores, ok } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import { closeAgents, connectAgent, issueToken } from '../test-support/outside-agent.js';
import {
  accepted,
  endOfTask,
  openWorkers,
  seedWorkers,
  startTask,
  type WorkerSeed,
  workerTurn,
} from '../test-support/outside-host.js';
import { released } from '../test-support/worker-files.js';
import { reportOf, SUBMIT, useTool } from '../test-support/worker-tools.js';

/*
 * MG1 contract: after a Task ends with both a changed non-Git Workspace file and a handed-in
 * Artifact, an outside agent connected at `/mcp` that reads `openkit_guide` finds both reviews
 * using the exact operations the guide names (`sync.review-list`, `artifact.list`, and
 * `artifact.review-list`), and cannot decide them itself because a person decides in OpenKit.
 */

const WORKER_DIFF = Buffer.from(
  [
    'diff --git a/notes/brief.md b/notes/brief.md',
    'new file mode 100644',
    'index 0000000..1111111',
    '--- /dev/null',
    '+++ b/notes/brief.md',
    '@@ -0,0 +1,2 @@',
    '+Draft brief',
    '+Prepared by Worker',
    '',
  ].join('\n')
);

let provider: ModelProvider;
let seed: WorkerSeed;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
}, 300_000);

afterAll(async () => {
  await closeAgents();
  await disposeCores();
  await provider?.close();
});

it('MG1: an outside agent over /mcp follows openkit_guide to find both the changed-file review and the Artifact version review, and cannot decide them', async () => {
  const { core, host } = await openWorkers(seed);
  const { workspaceId, owner, administrator } = seed.team;

  host.worker = (turn) => turn.start();
  const { id: threadId } = ok(
    await core.call(
      'thread.create',
      { workspaceId, name: 'Deliverable review', visibility: 'workspace' },
      owner.session
    )
  );
  const task = await startTask(
    core,
    workspaceId,
    owner,
    threadId,
    'Write notes and submit a report.'
  );
  const worker = await workerTurn(host, task);

  // Worker produces BOTH a changed non-Git Workspace file AND a handed-in Artifact with a version review.
  host.leave(worker, WORKER_DIFF);
  host.exported = (path, turn) =>
    path.endsWith('report.md')
      ? Buffer.from('# Deliverable\n\nComplete report.\n', 'utf8')
      : turn.transcript(path);
  const handedIn = await useTool(worker, SUBMIT, reportOf(worker));
  expect(typeof handedIn.artifactId).toBe('string');

  worker.say('Updated notes/brief.md and submitted report.md.');
  accepted(await worker.finish());
  expect((await endOfTask(core, host, task, owner)).status).toBe('completed');
  await released(core, seed);

  // Connect an outside agent for the owner over `/mcp`.
  const { token } = await issueToken(core, administrator, owner, {
    scope: 'workspace',
    workspaceIds: [workspaceId],
  });
  const agent = await connectAgent(core, token);

  // 1. Read the guide at `/mcp`: it must name all three review-discovery operations and state that a person decides.
  const guide = await agent.use('openkit_guide', { workspaceId });
  expect(guide.refused, guide.texts[0]).toBe(false);
  const guideText = guide.texts[0]!;
  expect(guideText).toContain('sync.review-list');
  expect(guideText).toContain('artifact.list');
  expect(guideText).toContain('artifact.review-list');
  expect(guideText).toContain('A person decides these reviews in OpenKit, not the agent.');

  // 2. Follow the guide: list changed-file reviews through `sync.review-list`.
  const syncReviews = await agent.read('sync.review-list', { workspaceId });
  expect(syncReviews.refused, syncReviews.texts[0]).toBe(false);
  const fileReview = (
    syncReviews.answer as {
      items: Array<{
        review: { id: string; status: string };
        changeSet?: { changedPaths?: Array<{ path: string }> };
      }>;
    }
  ).items.find((item) => item.changeSet?.changedPaths?.some((p) => p.path === 'notes/brief.md'));
  expect(fileReview?.review).toMatchObject({ status: 'pending' });

  // 3. Follow the guide: list Artifacts with `artifact.list`, then read version reviews with `artifact.review-list`.
  const listedArtifacts = await agent.read('artifact.list', { workspaceId });
  expect(listedArtifacts.refused, listedArtifacts.texts[0]).toBe(false);
  const artifact = (listedArtifacts.answer as { items: Array<{ id: string }> }).items.find(
    (item) => item.id === handedIn.artifactId
  );
  expect(artifact).toBeDefined();

  const artifactReviews = await agent.read('artifact.review-list', {
    workspaceId,
    artifactId: artifact!.id,
  });
  expect(artifactReviews.refused, artifactReviews.texts[0]).toBe(false);
  const versionReview = (
    artifactReviews.answer as {
      reviews: Array<{
        id: string;
        artifactId: string;
        artifactVersion: number;
        decision: string | null;
      }>;
    }
  ).reviews[0];
  expect(versionReview).toMatchObject({
    artifactId: handedIn.artifactId,
    artifactVersion: 1,
    decision: null,
  });

  // 4. Decisions belong to a person in OpenKit, not the outside agent.
  // Send exact valid inputs for both review-decision operations and prove Core refuses both
  // with `workspace_access_denied` while leaving both reviews undecided.
  const decideFileAttempt = await agent.call(
    'sync.review-decide',
    {
      workspaceId,
      reviewId: fileReview!.review.id,
      decision: 'accepted',
    },
    randomUUID()
  );
  expect(decideFileAttempt.refused).toBe(true);
  expect(decideFileAttempt.answer).toMatchObject({ code: 'workspace_access_denied' });

  const decideArtifactAttempt = await agent.call(
    'artifact.review.decide',
    {
      workspaceId,
      artifactId: handedIn.artifactId,
      artifactVersion: 1,
      decision: 'accepted',
    },
    randomUUID()
  );
  expect(decideArtifactAttempt.refused).toBe(true);
  expect(decideArtifactAttempt.answer).toMatchObject({ code: 'workspace_access_denied' });

  const syncReviewsAfter = await agent.read('sync.review-list', { workspaceId });
  expect(syncReviewsAfter.refused, syncReviewsAfter.texts[0]).toBe(false);
  const fileReviewAfter = (
    syncReviewsAfter.answer as {
      items: Array<{ review: { id: string; status: string } }>;
    }
  ).items.find((item) => item.review.id === fileReview!.review.id);
  expect(fileReviewAfter?.review).toMatchObject({ status: 'pending' });

  const artifactReviewsAfter = await agent.read('artifact.review-list', {
    workspaceId,
    artifactId: artifact!.id,
  });
  expect(artifactReviewsAfter.refused, artifactReviewsAfter.texts[0]).toBe(false);
  expect(
    (
      artifactReviewsAfter.answer as {
        reviews: Array<{ id: string; decision: string | null }>;
      }
    ).reviews.find((item) => item.id === versionReview!.id)
  ).toMatchObject({ decision: null });
}, 120_000);
