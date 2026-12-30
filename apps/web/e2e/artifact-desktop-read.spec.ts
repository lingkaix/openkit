import { createHash } from 'node:crypto';
import { createCoreClient, createRequestId } from '@openkit/core-client';
import { expect, test } from '@playwright/test';
import { importRetainedArtifact } from './_lib/capture-fence.js';
import { comparisonReport, receivingTask, stageOriginal } from './_lib/retained-artifact.js';
import { startIsolatedWebStack } from './_lib/servers.js';

/**
 * Desktop read and Use surfaces for an owner-imported Artifact.
 * The explicit version-1 Send and its HTTP 202 stay in artifact-candidate-sets.spec.ts.
 */
test('reads retained desktop Artifact versions and uses one without submitting', async ({
  page,
}) => {
  test.setTimeout(120_000);
  expect(page.viewportSize()?.width).toBeGreaterThanOrEqual(800);
  const stack = await startIsolatedWebStack({ mode: 'local', useSimulator: true });
  const client = createCoreClient({ baseUrl: stack.coreUrl });
  const submissions: unknown[] = [];
  const runtimeErrors: string[] = [];
  page.on('pageerror', (error) => runtimeErrors.push(error.message));
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/app/operations/conversation.submit')
      submissions.push(request.postDataJSON());
  });
  try {
    const { original, bytes, revised, workspace, contentDigest, imported } = await comparisonReport(
      client,
      stack
    );
    const handoff = await receivingTask(client, workspace.id);
    const ledger = 'Ledger line\n';
    const ledgerBytes = new Blob([ledger]);
    await importRetainedArtifact(
      client,
      {
        workspaceId: workspace.id,
        requestId: createRequestId(),
        title: 'Ledger note',
        mediaType: 'text/plain',
        byteLength: ledgerBytes.size,
        contentDigest: `sha256:${createHash('sha256').update(ledger).digest('hex')}`,
      },
      ledgerBytes
    );
    await page.goto(`${stack.webUrl}/artifacts?workspaceId=${workspace.id}`);
    await expect(
      page.getByRole('navigation', { name: 'Primary workspace navigation' })
    ).toBeVisible();
    await expect(page.getByRole('button', { name: /Comparison report/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /Ledger note/ })).toBeVisible();
    await expect(page.getByText('File · v2', { exact: true })).toBeVisible();
    await expect(page.getByText('File · v1', { exact: true })).toBeVisible();
    await expect(page.getByText('Ready', { exact: true }).first()).toBeVisible();
    await expect(page.getByRole('button', { name: /next page|load more/i })).toHaveCount(0);
    const filter = page.getByRole('textbox', { name: 'Filter', exact: true });
    await filter.fill('Ledger');
    await expect(page.getByRole('button', { name: /Ledger note/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /Comparison report/ })).toHaveCount(0);
    await filter.fill('');
    await page.getByRole('button', { name: /Comparison report/ }).click();

    const history = page.getByRole('region', { name: 'Artifact version history' });
    await expect(history.getByText('Current head: version 2')).toBeVisible();
    await expect(history.getByText(revised, { exact: true })).toBeVisible();
    await expect(history.getByText(contentDigest, { exact: true })).toHaveCount(0);
    await history.getByRole('button', { name: 'View version 1', exact: true }).click();
    await expect(history.getByText('Viewing version 1', { exact: true })).toBeVisible();
    await expect(history.getByText('Historical version', { exact: true })).toBeVisible();
    await expect(history.getByText(revised, { exact: true })).toHaveCount(0);
    await expect(history.getByText('No parent', { exact: true })).toBeVisible();
    await expect(history.getByText('No producing conversation', { exact: true })).toBeVisible();
    await expect(history.getByText('No producing Turn', { exact: true })).toBeVisible();
    await expect(history.getByText('Imported file', { exact: true })).toBeVisible();
    await expect(
      history.getByText(`${bytes.size.toLocaleString()} bytes`, { exact: true })
    ).toBeVisible();
    await expect(history.getByText('text/markdown', { exact: true })).toHaveCount(0);
    await expect(history.getByText(imported.artifactId, { exact: true })).toHaveCount(0);
    await history.getByRole('button', { name: 'Details', exact: true }).click();
    await expect(history.getByText('text/markdown', { exact: true })).toBeVisible();
    await expect(history.getByText(contentDigest, { exact: true })).toBeVisible();
    await expect(history.getByText(imported.artifactId, { exact: true })).toBeVisible();
    const downloadHref = await history
      .getByRole('link', { name: 'Download original' })
      .getAttribute('href');
    if (!downloadHref) throw new Error('The selected version download is unavailable.');
    const downloadUrl = new URL(downloadHref, stack.webUrl);
    expect(downloadUrl.searchParams.get('artifactVersion')).toBe('1');
    const download = await page.request.get(downloadUrl.href);
    expect(download.status()).toBe(200);
    expect(download.headers()['x-openkit-content-digest']).toBe(contentDigest);
    expect(await download.body()).toEqual(Buffer.from(original));
    await history.getByRole('button', { name: 'View version 2', exact: true }).click();
    await expect(history.getByText('Version 1', { exact: true })).toBeVisible();
    await expect(history.getByText(revised, { exact: true })).toBeVisible();

    await history.getByRole('button', { name: 'Add exact version to comparison' }).click();
    await history.getByRole('button', { name: 'View version 1', exact: true }).click();
    await stageOriginal(page, workspace.id, handoff.receivingThreadId, submissions, 0);
    // artifact-candidate-sets.spec.ts owns the explicit Send, artifactRefs version 1, and HTTP 202.
    expect(runtimeErrors).toEqual([]);
    expect(page.viewportSize()?.width).toBeGreaterThanOrEqual(800);
  } finally {
    await stack.stop();
  }
});
