import { createHash } from 'node:crypto';
import { type CoreClient, createRequestId } from '@openkit/core-client';
import { CandidateSetRecordSchema, JudgementRecordSchema } from '@openkit/protocol/retained';
import { expect, type Page } from '@playwright/test';
import { importRetainedArtifact } from './capture-fence.js';
import type { IsolatedWebStack } from './servers.js';

/** Import an original and publish a different head through Core. */
export async function comparisonReport(client: CoreClient, stack: IsolatedWebStack) {
  const workspace = (await client.operations['workspace.list']({})).items.find(
    ({ workspace }) => workspace.id === stack.demo?.workspaceId
  )?.workspace;
  if (!workspace) throw new Error('The isolated stack has no Demo Workspace.');
  const thread = await client.operations['thread.create']({
    workspaceId: workspace.id,
    name: 'Candidate continuation',
    visibility: 'workspace',
  });
  const original = '# First exact candidate\n';
  const contentDigest = `sha256:${createHash('sha256').update(original).digest('hex')}`;
  const bytes = new Blob([original]);
  const imported = await importRetainedArtifact(
    client,
    {
      workspaceId: workspace.id,
      requestId: createRequestId(),
      title: 'Comparison report',
      mediaType: 'text/markdown',
      byteLength: bytes.size,
      contentDigest,
    },
    bytes
  );
  const revised = '# Newer candidate head\n';
  await client.operations['artifact.version-commit']({
    workspaceId: workspace.id,
    artifactId: imported.artifactId,
    threadId: thread.id,
    expectedArtifactVersion: 1,
    title: 'Comparison report',
    summary: null,
    content: { format: 'markdown', body: revised },
    requestId: createRequestId(),
  });
  return { workspace, original, bytes, contentDigest, imported, revised };
}

/** The new Task takes its title from the brief. Keep the source distinct in the picker. */
export async function labelHandoffSource(
  client: CoreClient,
  workspaceId: string,
  threadId: string
) {
  await client.operations['thread.update']({
    workspaceId,
    threadId,
    name: 'Comparison source',
    requestId: createRequestId(),
  });
}

/** Create a receiving Task for journeys that start on the Artifact page. */
export async function receivingTask(client: CoreClient, workspaceId: string) {
  const handoffThread = await client.operations['thread.create']({
    workspaceId,
    name: 'Candidate handoff',
    visibility: 'workspace',
  });
  const setupCatalog = await client.operations['conversation.targets']({
    workspaceId,
    threadId: handoffThread.id,
  });
  const worker = setupCatalog.targets.find(
    (target) => target.kind === 'new-task-worker' && target.availability === 'available'
  );
  expect(worker, 'The isolated stack must offer an available Worker target.').toBeTruthy();
  const handoff = await client.operations['conversation.submit']({
    workspaceId,
    threadId: handoffThread.id,
    input: 'Candidate handoff',
    targetRef: worker!.targetRef,
    ...(worker!.defaultLogicalModelId ? { logicalModelId: worker!.defaultLogicalModelId } : {}),
    artifactRefs: [],
    requestId: createRequestId(),
  });
  expect(handoff.outcome).not.toBe('refused');
  expect(handoff.receivingWorkspaceId).toBe(workspaceId);
  await expect
    .poll(
      async () => {
        const listed = await client.operations['conversation.navigation']({
          workspaceId,
        });
        const row = listed.items.find((item) => item.thread.id === handoff.receivingThreadId);
        return row?.activity ?? 'missing';
      },
      { timeout: 15_000 }
    )
    .toBe('task');

  await labelHandoffSource(client, workspaceId, handoffThread.id);
  return handoff;
}

/** Review the original, record the choice and place it in an unsent message. */
export async function stageOriginal(
  page: Page,
  workspaceId: string,
  threadId: string,
  submissions: readonly unknown[],
  priorSubmits: number
) {
  const history = page.getByRole('region', { name: 'Artifact version history' });
  const assessment = history.getByRole('region', { name: 'Artifact version assessments' });
  await assessment.getByRole('button', { name: 'Assess exact version' }).click();
  await assessment.getByRole('textbox', { name: 'Assessment note' }).fill('Keep this original.');
  const assessing = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/app/operations/evaluation.judgement-add'
  );
  await assessment.getByRole('button', { name: 'Record accept assessment' }).click();
  const assessed = await assessing;
  expect(assessed.status()).toBe(201);
  const judgement = JudgementRecordSchema.parse((await assessed.json()).judgement);
  await expect(
    assessment
      .getByRole('list', { name: 'Judgement history' })
      .getByText('Keep this original.', { exact: true })
  ).toBeVisible();
  await history.getByRole('button', { name: 'Add exact version to comparison' }).click();
  const comparison = page.getByRole('region', { name: 'Artifact comparisons' });
  const creating = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/app/operations/evaluation.candidate-set-create'
  );
  await comparison.getByRole('button', { name: 'Create comparison', exact: true }).click();
  const created = await creating;
  expect(created.status()).toBe(201);
  const createdSet = CandidateSetRecordSchema.parse(await created.json());
  await comparison.getByRole('button', { name: /Candidate choice/ }).click();
  await page.getByRole('option', { name: /Comparison report · version 1/ }).click();
  await comparison
    .getByRole('textbox', { name: 'Choice note' })
    .fill('Continue the first exact result.');
  const choosing = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/app/operations/evaluation.candidate-set-select'
  );
  await comparison.getByRole('button', { name: 'Record choice', exact: true }).click();
  const chosen = await choosing;
  expect(chosen.status()).toBe(200);
  const record = CandidateSetRecordSchema.parse(await chosen.json());
  await comparison.getByRole('button', { name: /Next conversation/ }).click();
  const receivingOption = page.getByRole('option', { name: 'Candidate handoff', exact: true });
  await receivingOption.click();
  expect(submissions).toHaveLength(priorSubmits);
  await comparison.getByRole('button', { name: 'Use selected in next Turn', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/w/${workspaceId}/t/${threadId}$`));
  await expect(page.getByRole('button', { name: 'Remove Comparison report' })).toBeVisible();
  expect(submissions).toHaveLength(priorSubmits);
  return { judgement, createdSet, record };
}
