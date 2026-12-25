import { expect, test } from '@playwright/test';
import { completeTurn } from '../../nanocore/src/test-support/outside-host.js';
import { expectNoHorizontalOverflow, ownerOperations } from './_lib/person-operations.js';
import {
  type IsolatedWebStack,
  signInStandInOwner,
  startIsolatedWebStack,
} from './_lib/servers.js';

const NON_GIT_DIFF_TURN_1 = Buffer.from(
  [
    'diff --git a/notes/summary.md b/notes/summary.md',
    'new file mode 100644',
    'index 0000000000000000000000000000000000000000..1111111111111111111111111111111111111111',
    '--- /dev/null',
    '+++ b/notes/summary.md',
    '@@ -0,0 +1,2 @@',
    '+First line of notes',
    '+Second line of notes',
    'diff --git a/README.md b/README.md',
    'index 2222222222222222222222222222222222222222..3333333333333333333333333333333333333333 100644',
    '--- a/README.md',
    '+++ b/README.md',
    '@@ -1,2 +1,2 @@',
    '-Old heading',
    '+New heading',
    ' Body line',
    '',
  ].join('\n')
);

const NON_GIT_DIFF_TURN_2_CUMULATIVE = Buffer.from(
  [
    'diff --git a/notes/summary.md b/notes/summary.md',
    'new file mode 100644',
    'index 0000000000000000000000000000000000000000..1111111111111111111111111111111111111111',
    '--- /dev/null',
    '+++ b/notes/summary.md',
    '@@ -0,0 +1,2 @@',
    '+First line of notes',
    '+Second line of notes',
    'diff --git a/README.md b/README.md',
    'index 2222222222222222222222222222222222222222..3333333333333333333333333333333333333333 100644',
    '--- a/README.md',
    '+++ b/README.md',
    '@@ -1,2 +1,2 @@',
    '-Old heading',
    '+New heading',
    ' Body line',
    'diff --git a/changelog.md b/changelog.md',
    'new file mode 100644',
    'index 0000000000000000000000000000000000000000..4444444444444444444444444444444444444444',
    '--- /dev/null',
    '+++ b/changelog.md',
    '@@ -0,0 +1,2 @@',
    '+# Changelog',
    '+Added release summary',
    '',
  ].join('\n')
);

let stack: IsolatedWebStack | null = null;
test.afterEach(async () => {
  await stack?.stop();
  stack = null;
});

test('a person reads, rejects and accepts the file changes of a run on a desktop and a phone, also after a restart of Core', async ({
  page,
}) => {
  test.setTimeout(240_000);
  stack = await startIsolatedWebStack({ mode: 'server', useSimulator: true, withWorkers: true });
  const { demo, host } = stack;
  if (!demo || !host) throw new Error('Expected Demo Workspace and stand-in Host.');
  const { workspaceId, threadId } = demo;
  const operation = ownerOperations(stack);
  await signInStandInOwner(stack, page);

  host.worker = async (turn) => {
    host.leave(turn, NON_GIT_DIFF_TURN_1);
    await completeTurn(turn);
  };
  const started = (await operation('task.start', {
    workspaceId,
    threadId,
    input: 'Update README and add summary notes.',
  })) as { turn: { id: string } };
  const turnId = started.turn.id;

  await expect
    .poll(async () => {
      const res = (await operation('sync.turn-changes', {
        workspaceId,
        threadId,
        turnId,
      })) as { status?: string };
      return res.status;
    })
    .toBe('changed');

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${stack.webUrl}/w/${workspaceId}/t/${threadId}`);

  const filesButton = page.getByRole('button', { name: '2 files', exact: true });
  await expect(filesButton).toBeVisible({ timeout: 20_000 });
  await filesButton.click();

  const changesPanel = page.getByTestId('turn-changes-panel');
  await expect(changesPanel).toBeVisible();
  await expect(changesPanel.getByText('Changes since the last accepted state.')).toBeVisible();
  await expect(changesPanel.getByText('notes/summary.md')).toBeVisible();
  await expect(changesPanel.getByText('README.md')).toBeVisible();
  await changesPanel.getByRole('button', { name: 'View diff' }).click();
  await expect(changesPanel.getByText('+New heading')).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(changesPanel).toBeVisible();
  await expectNoHorizontalOverflow(page);

  await changesPanel.getByRole('button', { name: 'Reject changes' }).click();
  await expect(
    changesPanel.getByText(
      "Rejected. The files stay in the Worker's directory and come back in the next review unless they are changed."
    )
  ).toBeVisible();

  await stack.restartCore();
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.reload();
  await page.getByRole('button', { name: '2 files', exact: true }).click();
  await expect(
    page
      .getByTestId('turn-changes-panel')
      .getByText(
        "Rejected. The files stay in the Worker's directory and come back in the next review unless they are changed."
      )
  ).toBeVisible();

  // Turn 2 adds changelog.md while the rejected Turn 1 files remain in the Worker directory.
  host.worker = async (turn) => {
    host.leave(turn, NON_GIT_DIFF_TURN_2_CUMULATIVE);
    await completeTurn(turn);
  };
  const started2 = (await operation('task.start', {
    workspaceId,
    threadId,
    input: 'Add changelog entry.',
  })) as { turn: { id: string } };
  const turn2Id = started2.turn.id;

  await expect
    .poll(async () => {
      const res = (await operation('sync.turn-changes', {
        workspaceId,
        threadId,
        turnId: turn2Id,
      })) as { status?: string };
      return res.status;
    })
    .toBe('changed');

  await page.reload();
  // Turn 1 keeps its Rejected decision, never overwritten as replaced.
  await page.getByRole('button', { name: '2 files', exact: true }).click();
  await expect(
    page
      .getByTestId('turn-changes-panel')
      .first()
      .getByText(
        "Rejected. The files stay in the Worker's directory and come back in the next review unless they are changed."
      )
  ).toBeVisible();

  // Turn 2 reports its own 1 changed file next to the 3 files of the whole review and the notice of the rejected ones.
  const turn2FilesButton = page.getByRole('button', { name: '1 file', exact: true });
  await expect(turn2FilesButton).toBeVisible({ timeout: 20_000 });
  await turn2FilesButton.click();

  const turn2Panel = page.getByTestId('turn-changes-panel').last();
  await expect(turn2Panel).toBeVisible();
  await expect(turn2Panel.getByText('1 file in this run')).toBeVisible();
  await expect(turn2Panel.getByText('3 total in review')).toBeVisible();
  await expect(turn2Panel.getByTestId('previously-refused-notice')).toHaveText(
    'Includes previously rejected changes: README.md, notes/summary.md. Accepting this review accepts the full diff shown.'
  );
  await expect(turn2Panel.getByText('changelog.md').first()).toBeVisible();
  await turn2Panel.scrollIntoViewIfNeeded();

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(turn2Panel).toBeVisible();
  await turn2Panel.scrollIntoViewIfNeeded();
  await expectNoHorizontalOverflow(page);

  // Accepting Turn 2 advances the accepted files cleanly and stays Accepted.
  await turn2Panel.getByRole('button', { name: 'Accept changes' }).click();
  await expect(
    turn2Panel.getByText('Accepted. Later runs will compare against these files.')
  ).toBeVisible();
});
