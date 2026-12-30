import { readFile } from 'node:fs/promises';
import { CATALOG_OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import { createRequestId } from '@openkit/core-client';
import { expect, test } from '@playwright/test';
import {
  type IsolatedWebStack,
  signInWithSupplyOperator,
  startIsolatedWebStack,
} from './_lib/servers.js';

let stack: IsolatedWebStack | null = null;

test.afterEach(async () => {
  const current = stack;
  stack = null;
  if (current) await current.stop();
});

/** Retained inspection preserves exact bytes and leaves selection to an explicit catalog command. */
test('a signed-in administrator can manage supply: inspect and select a Skill version', async ({
  page,
}) => {
  stack = await startIsolatedWebStack({ mode: 'server', useSimulator: true });
  const { client, reader } = await signInWithSupplyOperator(stack, page);
  await page.goto(`${stack.webUrl}/settings/workspaces/new`);
  await page.getByRole('textbox', { name: 'Name', exact: true }).fill('Skill inspection');
  const creation = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/app/operations/workspace.create' &&
      response.request().method() === 'POST'
  );
  await page.getByRole('button', { name: 'Create workspace', exact: true }).click();
  const created = await creation;
  expect(created.ok(), `Workspace creation returned HTTP ${created.status()}.`).toBe(true);
  const { id: workspaceId } = (await created.json()) as { id: string };
  await expect(page.getByRole('heading', { name: 'Needs you', exact: true })).toBeVisible();

  const binary = Buffer.from([0xff, 0xfe, 0x00, 0x80]);
  const firstText =
    '---\nname: browser-inspection\ndescription: Inspect retained Skill bytes.\n---\nFirst retained instructions.\n';
  const secondText = firstText.replace('First retained', 'Second retained');
  const first = await client.operations['catalog.skill-import']({
    workspaceId,
    activate: true,
    displayName: 'Browser inspection',
    expectedReadSet: (await reader.operations['catalog.read']({ workspaceId })).readSet,
    requestId: createRequestId(),
    tree: [
      { kind: 'file', path: 'SKILL.md', contentBase64: Buffer.from(firstText).toString('base64') },
      { kind: 'file', path: 'payload.bin', contentBase64: binary.toString('base64') },
    ],
  });
  const second = await client.operations['catalog.skill-import']({
    workspaceId,
    id: first.entry.id,
    activate: false,
    displayName: 'Browser inspection',
    expectedReadSet: (await reader.operations['catalog.read']({ workspaceId })).readSet,
    requestId: createRequestId(),
    tree: [
      { kind: 'file', path: 'SKILL.md', contentBase64: Buffer.from(secondText).toString('base64') },
      { kind: 'file', path: 'payload.bin', contentBase64: binary.toString('base64') },
    ],
  });
  expect(second.version.digest).not.toBe(first.version.digest);
  expect(second.entry.currentDigest).toBe(first.version.digest);

  await page.goto(`${stack.webUrl}/catalog`);
  await expect(page.getByRole('heading', { name: 'Catalog', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Inspect Skill history', exact: true }).click();
  await page
    .getByRole('button', { name: `Inspect ${first.version.digest.slice(0, 19)}`, exact: true })
    .click();
  await page.getByRole('button', { name: 'Read SKILL.md', exact: true }).click();
  await expect(page.locator('pre')).toHaveText(firstText);
  await page.getByRole('button', { name: 'Read payload.bin', exact: true }).click();
  await expect(page.getByText(/preview unavailable|preview is unavailable/i)).toBeVisible();
  const downloadEvent = page.waitForEvent('download');
  await page.getByRole('link', { name: 'Download exact file bytes', exact: true }).click();
  const download = await downloadEvent;
  expect(download.suggestedFilename()).toBe('payload.bin');
  const downloadedPath = await download.path();
  expect(downloadedPath).not.toBeNull();
  expect(await readFile(downloadedPath as string)).toEqual(binary);

  await page
    .getByRole('button', {
      name: `Compare with ${second.version.digest.slice(0, 19)}`,
      exact: true,
    })
    .click();
  await expect(page.getByText('Changed: SKILL.md', { exact: true })).toBeVisible();
  const unchanged = await reader.operations['catalog.read']({ workspaceId });
  expect(unchanged.revision).toBe(second.revision);
  expect(unchanged.skills.find((entry) => entry.id === first.entry.id)?.currentDigest).toBe(
    first.version.digest
  );

  const selection = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/app/operations/catalog.skill-select' &&
      response.request().method() === 'POST'
  );
  await page
    .getByRole('button', { name: `Use ${second.version.digest.slice(7, 15)}`, exact: true })
    .click();
  const selected = await selection;
  expect(selected.status()).toBe(200);
  expect(selected.request().postDataJSON()).toMatchObject({
    workspaceId,
    skillId: first.entry.id,
    digest: second.version.digest,
    expectedCurrentDigest: first.version.digest,
    expectedReadSet: unchanged.readSet,
  });
  const { revision } = CATALOG_OPERATION_DEFINITIONS['catalog.skill-select'].outputSchema.parse(
    await selected.json()
  );
  expect(revision).toBeGreaterThan(second.revision);
  await page.reload();
  await page.getByRole('button', { name: 'Inspect Skill history', exact: true }).click();
  await expect(
    page.getByRole('button', { name: `Current ${second.version.digest.slice(7, 15)}`, exact: true })
  ).toBeDisabled();
  const persisted = await reader.operations['catalog.read']({ workspaceId });
  expect(persisted.revision).toBe(revision);
  expect(persisted.skills.find((entry) => entry.id === first.entry.id)?.currentDigest).toBe(
    second.version.digest
  );
});
