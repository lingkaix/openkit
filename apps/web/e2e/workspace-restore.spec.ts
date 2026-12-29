// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { chmod, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  OPERATION_DEFINITIONS,
  type OperationId,
  type WorkspaceRestorePreview,
  type WorkspaceRestoreResult,
} from '@openkit/app-api-schemas';
import { allocateEntityId } from '@openkit/protocol';
import { expect, type Page, request, test } from '@playwright/test';
import { runCliOp } from '../../nanocore/src/test-support/administrator-cli.js';
import { placeVaultKey } from '../../nanocore/src/test-support/stored-credentials.js';
import {
  contentDigest,
  page as notebookPage,
} from '../../nanocore/src/test-support/workspace-content.js';
import {
  completeServerBootstrap,
  type IsolatedWebStack,
  startIsolatedWebStack,
} from './_lib/servers.js';

/** Prepare a real backup, then change either the membership and notebook or the files and database. */
async function prepareWorkspace(stack: IsolatedWebStack, page: Page, name: 'Garden' | 'Studio') {
  const administrator = {
    name: name === 'Studio' ? 'Jo' : 'Administrator',
    email: 'restore-admin@example.test',
    password: `Restore-${randomUUID()}!`,
  };
  const ownerUserId = await completeServerBootstrap(stack, administrator);
  await stack.restartCore(async () => {
    await placeVaultKey(stack.dataRoot);
  });
  await page.goto(stack.webUrl);
  await page.getByRole('textbox', { name: 'Email' }).fill(administrator.email);
  await page.getByLabel('Password').fill(administrator.password);
  await page.getByRole('button', { name: 'Sign in' }).last().click();
  const main = page.getByRole('main', { name: 'Workspace' });
  await expect(main).toBeVisible();
  const operation = async (id: OperationId, input: object, caller = page.request) => {
    const requestId =
      'requestId' in input && typeof input.requestId === 'string' ? input.requestId : randomUUID();
    const response = await caller.post(`${stack.coreUrl}/api/app/operations/${id}`, {
      headers: { 'x-openkit-request-id': requestId },
      data: input,
    });
    expect(response.status(), id).toBe(OPERATION_DEFINITIONS[id].successStatus);
    return response.json();
  };
  const { id: workspaceId } = await operation('workspace.create', { name });
  const { token } = await operation('token.create', {
    scope: 'server-admin',
    workspaceIds: [],
    ownerUserId,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
  const cli = (id: string, input: Record<string, unknown>) =>
    runCliOp({ baseUrl: stack.coreUrl }, token, id, input);
  const joinWorkspace = async (displayName: string) => {
    const person = await request.newContext();
    try {
      const email = `${displayName}@example.test`;
      const signup = await person.post(`${stack.coreUrl}/api/auth/sign-up/email`, {
        headers: { origin: stack.webUrl },
        data: { email, name: displayName, password: `Restore-${randomUUID()}!` },
      });
      expect(signup.ok()).toBe(true);
      await operation('workspace.invitation-create', { workspaceId, inviteeEmail: email });
      const pending = await operation('workspace.my-invitation-list', {}, person);
      const [invitation] = pending.items ?? pending.invitations;
      await operation(
        'workspace.my-invitation-accept',
        {
          invitationId: invitation.id ?? invitation.invitationId,
          expectedRevision: invitation.revision,
        },
        person
      );
      return (await signup.json()).user.id as string;
    } finally {
      await person.dispose();
    }
  };
  const initialMember = await joinWorkspace(name === 'Garden' ? 'Jo' : 'Sam');
  const createSecret = () =>
    operation('vault.secret-create', {
      workspaceId,
      secretKind: 'github-token',
      material: randomUUID(),
    });
  const { referenceId } = await createSecret();
  const laterWithdrawn = name === 'Garden' ? (await createSecret()).referenceId : null;
  const { grantId, status: grantStatus } = await operation('vault.grant-create', {
    workspaceId,
    referenceId,
    injectionPath: 'runtime-env',
  });
  expect(grantStatus).toBe('active');
  const referenceStatus = async (id: string) => {
    const { items } = await operation('vault.reference-list', { workspaceId });
    return items.find((item: { referenceId: string }) => item.referenceId === id)?.status;
  };
  const checkSecrets = async () => {
    expect(await referenceStatus(referenceId)).toBe('active');
    if (laterWithdrawn) expect(await referenceStatus(laterWithdrawn)).toBe('revoked');
    const { items } = await operation('vault.grant-list', { workspaceId });
    expect(items.find((item: { grantId: string }) => item.grantId === grantId)?.status).toBe(
      'revoked'
    );
  };
  const guide = (month: string) =>
    notebookPage('Planting guide', `Plant in ${month}`, { kind: 'workspace', workspaceId });
  const revision = async () =>
    (await operation('knowledge.notebook.list', { workspaceId })).notebookRevision;
  const collect = async (title: string, body: string) => {
    const uploaded = await page.request.post(
      `${stack.coreUrl}/api/app/operations/artifact.import`,
      {
        params: {
          workspaceId,
          title,
          mediaType: 'text/plain',
          contentDigest: contentDigest(body),
          byteLength: Buffer.byteLength(body),
        },
        headers: {
          'content-type': 'application/octet-stream',
          'x-openkit-request-id': randomUUID(),
        },
        data: Buffer.from(body),
      }
    );
    expect(uploaded.ok()).toBe(true);
    return (await uploaded.json()).artifactId as string;
  };
  const collected = name === 'Garden' ? await collect('Seed list', 'Peas and carrots') : null;
  let conversation: string | undefined;
  if (name === 'Garden') {
    // Only the link is saved; this fixture has no remote service or checked-out files.
    const dataSourcesKey = {
      scopeKind: 'workspace' as const,
      ownerId: workspaceId,
      kind: 'workspace.data-sources' as const,
      instanceId: 'default',
    };
    const dataSourcesPrior = await operation('config.read', { key: dataSourcesKey });
    const source = {
      id: 'seed-catalog',
      kind: 'git',
      displayName: 'Seed catalog',
      status: 'active',
      access: 'read-only',
      sensitivity: 'internal',
      allowedSlotKinds: ['data'],
      locator: {
        kind: 'git',
        url: 'https://example.test/garden/catalog.git',
        commit: 'a'.repeat(40),
      },
    };
    await operation('config.apply', {
      key: dataSourcesKey,
      expectedRevisionId: dataSourcesPrior.currentRevisionId,
      targetGeneration: dataSourcesPrior.targetGeneration,
      text: JSON.stringify({ schemaVersion: 2, sources: [source] }),
      remove: false,
      reason: 'Save Workspace data source link for restore fixture.',
      requestId: randomUUID(),
    });
    conversation = (
      await operation('thread.create', { workspaceId, name: 'Seed plan', visibility: 'workspace' })
    ).id;
    await operation('knowledge.notebook.create', {
      workspaceId,
      baseRevision: await revision(),
      path: 'planting-guide.md',
      content: guide('April'),
      summary: 'Planting guide',
    });
    await operation('knowledge.notebook.create', {
      workspaceId,
      baseRevision: await revision(),
      path: 'partners.md',
      content: notebookPage('Partners', 'Seed suppliers', { kind: 'workspace', workspaceId }),
      summary: 'Record partners',
    });
  }
  if (name === 'Garden') expect(await referenceStatus(laterWithdrawn)).toBe('active');
  const backupId = allocateEntityId('wsbak');
  await operation('workspace.backup-capture', { workspaceId, backupId, purpose: 'backup' });
  if (name === 'Garden') {
    const withdrawal = await operation('vault.secret-revoke', {
      workspaceId,
      referenceId: laterWithdrawn,
    });
    expect(withdrawal.status).toBe('revoked');
    expect(await referenceStatus(laterWithdrawn)).toBe('revoked');
    await operation('thread.archive', { workspaceId, threadId: conversation });
    const { items } = await operation('workspace.member-list', { workspaceId });
    const former = items.find((item: { userId: string }) => item.userId === initialMember);
    await operation('workspace.member-remove', {
      workspaceId,
      targetUserId: initialMember,
      expectedRevision: former.revision,
    });
    await joinWorkspace('Lee');
    await operation('knowledge.notebook.update', {
      workspaceId,
      baseRevision: await revision(),
      changes: [{ path: 'planting-guide.md', content: guide('March') }],
      summary: 'Plant earlier',
    });
    const mask = {
      workspaceId,
      pageId: 'partners',
      baseRevision: await revision(),
      reason: 'Names a supplier.',
    };
    const ask = await page.request.post(
      `${stack.coreUrl}/api/app/operations/knowledge.notebook.mask`,
      {
        headers: { 'x-openkit-request-id': randomUUID() },
        data: mask,
      }
    );
    expect(ask.status()).toBe(409);
    const { code, details } = await ask.json();
    expect(code).toBe('cascade_confirmation_required');
    await operation('knowledge.notebook.mask', {
      ...mask,
      confirmationDigest: details.confirmationDigest,
    });
    for (const task of ['Water seedlings', 'Order bulbs'])
      await operation('thread.create', { workspaceId, name: task, visibility: 'workspace' });
  }
  await operation('workspace.archive', { workspaceId });
  if (name === 'Studio') {
    await stack.restartCore(async () => {
      // A file path remains readable when the database holding artifact titles does not.
      const root = join(stack.dataRoot, 'workspaces', workspaceId);
      await writeFile(join(root, 'files', 'Studio-notes.txt'), 'Later work', { flag: 'wx' });
      const db = join(root, 'db', `ws_${workspaceId}.gen_1.sqlite`);
      const { mode } = await stat(db);
      await chmod(db, 0o600);
      await writeFile(db, 'Unreadable Studio database');
      await chmod(db, mode);
    });
  }
  return { workspaceId, backupId, cli, operation, collected, main, checkSecrets };
}

// ENG-RESTORE-WORDS-FP-1227: the browser submits the actual comparison, including separate damage consent.
for (const name of ['Garden', 'Studio'] as const) {
  test(`compares and replaces ${name} using the exact facts from NanoCore`, async ({ page }) => {
    test.setTimeout(120_000);
    const stack = await startIsolatedWebStack({ mode: 'server', useSimulator: true });
    try {
      const { workspaceId, backupId, cli, operation, collected, main, checkSecrets } =
        await prepareWorkspace(stack, page, name);
      await page.goto(`${stack.webUrl}/settings/workspace-restore`);
      if (name === 'Studio') {
        await page.getByRole('button', { name: 'Workspace not listed?' }).click();
        await page.getByLabel('Workspace ID').fill(workspaceId);
        await page.getByRole('button', { name: 'Show backups' }).click();
      } else {
        await main.getByRole('button', { name: /Workspace(?! not listed)/ }).click();
        await page.getByRole('option', { name, exact: true }).click();
      }
      const backup = page.getByRole('button', { name: /Verified backup/ });
      const review = async () => {
        await backup.click();
        const comparison = page.waitForResponse(
          (response) =>
            response.url().endsWith('/workspace.backup-restore-preview') &&
            response.request().method() === 'POST'
        );
        await page.getByRole('option', { name: /manual/ }).click();
        const reply = await comparison;
        expect(reply.status()).toBe(200);
        return (await reply.json()) as WorkspaceRestorePreview;
      };
      const { selected } = await review();
      expect(selected?.backup.backupId).toBe(backupId);
      if (!selected) throw new Error('No comparison returned');
      const before = selected.presentation;
      const other = await cli('workspace.backup-restore-preview', { workspaceId, backupId });
      expect(other.exitCode).toBe(0);
      const comparisonFromCommand = (other.envelope.data as WorkspaceRestorePreview).selected;
      expect(comparisonFromCommand?.canonicalChoice).toEqual(selected.canonicalChoice);
      expect(comparisonFromCommand?.presentation).toEqual(before);
      const notice =
        'Note what matters now. This list cannot be shown again after the damaged original is sealed.';
      const currentSecrets = 'Saved secrets stay as they are now. Since the copy: 1 withdrawn.';
      expect.soft(before.willBeReset).toContain('Permissions to use saved secrets end.');
      expect.soft(before.willBeLost).not.toContain('saved secrets');
      expect
        .soft(selected.willBeLost.some((change) => change.kind === 'vault-secrets'))
        .toBe(false);
      expect
        .soft(selected.comesBack.some((change) => change.kind === 'vault-secrets'))
        .toBe(name === 'Studio');
      if (name === 'Garden') {
        expect.soft(before.savedSecrets).toBe(currentSecrets);
        expect.soft(before.comesBack).not.toContain('encrypted secrets');
        expect.soft(JSON.stringify(before)).not.toContain('separate key');
        expect(before.willBeLost).not.toContain(notice);
        expect(before.comesBack).toContain('Seed plan');
        expect(before.comesBack).toContain('collected files');
        expect(before.comesBack).toContain('link “seed-catalog”');
        expect(before.notInThisCopy).toContain('the file behind the link');
        expect(before.willBeLost).toContain('Water seedlings');
        expect(before.willBeLost).toContain('Order bulbs');
        expect(before.whoCanSeeIt).toContain('Jo regains access and Lee loses it');
        expect(before.willBeLost).toContain('edits to the planting guide');
        expect(before.willBeLost).toContain('the decision to hide page “partners”');
        expect(selected.access.lostLaterMaskPageIds).toEqual(['partners']);
      } else {
        expect.soft(before.savedSecrets).toBeNull();
        expect
          .soft(before.comesBack)
          .toContain('encrypted secrets. The secrets need their separate key.');
        expect.soft(before.notKnown).toContain('history of secrets cannot be read');
        expect.soft(JSON.stringify(before)).not.toContain('Saved secrets stay');
        expect.soft(selected.blockers.map(({ code }) => code)).toEqual(['live_damage_unaccepted']);
        expect(before.whoCanSeeIt).toContain(
          'We cannot compare this with the present access list.'
        );
        for (const person of ['Jo', 'Sam']) expect(before.whoCanSeeIt).toContain(person);
        expect(before.kept).toBe('the damaged original is sealed.');
        expect.soft(before.willBeLost).toContain('files/Studio-notes.txt');
        expect.soft(before.willBeLost).toContain(notice);
        expect(selected.notInCopy.omittedVolumes).toEqual([]);
      }
      for (const text of [
        before.header,
        before.comesBack,
        before.willBeLost,
        before.whoCanSeeIt,
        before.notInThisCopy,
        before.notKnown,
        before.willBeReset,
        before.kept,
        before.savedSecrets,
      ]) {
        if (text) await expect(page.getByText(text, { exact: true })).toBeVisible();
      }
      const cancel = page.getByRole('button', { name: 'Cancel', exact: true });
      await expect(cancel).toBeFocused();
      const writes: string[] = [];
      page.on('request', (input) => {
        if (input.method() === 'POST' && input.url().endsWith('/workspace.backup-restore'))
          writes.push(input.postDataJSON().requestId);
      });
      await cancel.click();
      await expect(cancel).toHaveCount(0);
      expect((await review()).selected?.canonicalChoice).toEqual(selected.canonicalChoice);
      await expect(cancel).toBeFocused();
      expect(writes).toEqual([]);
      const confirm = page.getByRole('button', { name: before.confirmButtonLabel });
      if (name === 'Studio') {
        await expect(confirm).toBeDisabled();
        const consent =
          'I understand that nobody can open, download or restore the damaged original.';
        await page.getByText(consent, { exact: true }).click();
        await expect(page.getByRole('switch', { name: consent })).toBeChecked();
      }
      const replacement = page.waitForResponse(
        (response) =>
          response.url().endsWith('/workspace.backup-restore') &&
          response.request().method() === 'POST'
      );
      await confirm.click();
      const response = await replacement;
      const sent = response.request().postDataJSON();
      expect(writes).toEqual([sent.requestId]);
      expect(sent.confirmedChoice).toEqual(selected.canonicalChoice);
      expect(sent.acceptDamagedState).toBe(selected.kept.damageDigest ?? undefined);
      expect(response.status()).toBe(200);
      const result = (await response.json()) as WorkspaceRestoreResult;
      expect(result.state).toBe('completed');
      const visibleReport = async (report: WorkspaceRestoreResult) => {
        for (const [field, text] of Object.entries(report.presentation)) {
          if (field === 'savedSecrets' && text === null) continue;
          if (!text) throw new Error(`Missing report text for ${field}`);
          await expect(page.getByText(text, { exact: true })).toBeVisible();
        }
      };
      await visibleReport(result);
      await checkSecrets();
      await expect(
        page.getByText(result.attempt.restoreOriginalKey, { exact: true })
      ).toBeVisible();
      const { restoreOriginalKey, w7Revision } = result.attempt;
      const selection = { kind: 'attempt', restoreOriginalKey, w7Revision };
      const checkReport = (report: WorkspaceRestoreResult) => {
        expect(report.attempt).toEqual(result.attempt);
        expect(report.outcome).toEqual(result.outcome);
        expect(report.presentation).toEqual(result.presentation);
        expect.soft(report.presentation.reset).toContain('Permissions to use saved secrets ended.');
        expect
          .soft(report.presentation.savedSecrets)
          .toBe(name === 'Garden' ? currentSecrets : null);
        if (name === 'Studio') {
          expect.soft(JSON.stringify(report.presentation)).not.toContain('Saved secrets stay');
          expect
            .soft(report.presentation.state)
            .toBe('Studio is ready. The damaged original is sealed.');
          expect
            .soft(report.presentation.notRestored)
            .toBe(
              'Anything newer than the copy. The damaged original is sealed, so later files can no longer be listed.'
            );
          expect.soft(JSON.stringify(report.presentation)).not.toContain('Studio-notes.txt');
        } else {
          expect.soft(report.presentation.cameBack).not.toContain('encrypted secrets');
          expect.soft(report.presentation.notRestored).not.toContain('saved secrets');
          expect.soft(JSON.stringify(report.presentation)).not.toContain('separate key');
          for (const item of ['Water seedlings', 'Order bulbs', 'the linked file'])
            expect(report.presentation.notRestored).toContain(item);
        }
      };
      const fromCommand = async () => {
        const inspected = await cli('workspace.recovery-inspect', { workspaceId, selection });
        expect(inspected.exitCode).toBe(0);
        const report = inspected.envelope.data as WorkspaceRestoreResult;
        checkReport(report);
        return report;
      };
      checkReport(result);
      await fromCommand();
      await stack.restartCore();
      const inspection = page.waitForResponse(
        (response) =>
          response.url().endsWith('/workspace.recovery-inspect') &&
          response.request().method() === 'POST'
      );
      await page.getByRole('button', { name: 'Inspect current status' }).click();
      const refreshed = await inspection;
      expect(refreshed.status()).toBe(200);
      expect(refreshed.request().postDataJSON().selection).toEqual(selection);
      const current = (await refreshed.json()) as WorkspaceRestoreResult;
      checkReport(current);
      await visibleReport(current);
      await checkSecrets();
      const after = await fromCommand();
      if (name === 'Garden') {
        for (const item of [
          'Seed plan',
          'planting guide page',
          'collected files',
          'link “seed-catalog”',
        ])
          expect(after.presentation.cameBack).toContain(item);
        const { pages } = await operation('knowledge.notebook.list', { workspaceId });
        expect(pages).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              id: 'planting-guide',
              content: expect.stringContaining('Plant in April'),
            }),
            expect.objectContaining({
              id: 'partners',
              content: expect.stringContaining('Seed suppliers'),
            }),
          ])
        );
        const { masks } = await operation('knowledge.notebook.masks', { workspaceId });
        expect(masks).toEqual([]);
        if (!collected) throw new Error('Garden has no collected file.');
        const file = await page.request.get(
          `${stack.coreUrl}/api/app/operations/artifact.download`,
          {
            params: { workspaceId, artifactId: collected, artifactVersion: 1 },
          }
        );
        expect(file.status()).toBe(200);
        expect(await file.text()).toBe('Peas and carrots');
      } else {
        expect(after.nextAction).toBe('review-secrets');
        expect(after.presentation.nextStep).toContain('The review itself gives nobody access.');
      }
    } finally {
      await stack.stop();
    }
  });
}
