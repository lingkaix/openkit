import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import { deferred } from '../../test/deferred';
import { expectOpenerExplains } from '../../test/form-check';
import { pressPastDeadline } from '../../test/sent-change';

import { setup } from './personal-vault-test-support';

it('requires confirmation and drops shown fields on dismissal without caching them', async () => {
  const { operations, cache } = setup();
  await userEvent.click(await screen.findByRole('button', { name: 'Show value' }));
  expect(operations['vault.user-secret-reveal']).not.toHaveBeenCalled();
  expect(screen.getByText(/cannot be taken back/i)).toBeVisible();
  await userEvent.click(screen.getByRole('button', { name: 'Show once' }));
  expect(await screen.findByText('only-in-dialog')).toBeVisible();
  await userEvent.click(screen.getByRole('button', { name: 'Close' }));
  await waitFor(() => expect(screen.queryByText('only-in-dialog')).toBeNull());
  expect(
    JSON.stringify([
      cache
        .getQueryCache()
        .getAll()
        .map((x) => x.state),
      cache
        .getMutationCache()
        .getAll()
        .map((x) => x.state),
    ])
  ).not.toContain('only-in-dialog');
});

// A-web-late-answer-P2
it.each([
  { owner: 'personal', left: false },
  { owner: 'personal', left: true },
  { owner: 'Workspace', left: false },
  { owner: 'Workspace', left: true },
])(
  'explains a lost request to show a $owner value on the page after its dialogs were closed (left: $left)',
  async ({ owner, left }) => {
    const user = userEvent.setup();
    const workspace = owner === 'Workspace';
    const { operations } = setup(workspace ? { visible: false, workspace } : {});
    const late = deferred<unknown>();
    const reveal = operations[workspace ? 'vault.secret-reveal' : 'vault.user-secret-reveal'];
    reveal.mockReturnValueOnce(late.promise);
    await screen.findByText('Publishing', { exact: false });
    if (workspace) {
      const references = await screen.findByRole('region', { name: 'References' });
      await user.click(within(references).getByRole('button', { name: 'Records' }));
    }
    await user.click(await screen.findByRole('button', { name: 'Show value' }));
    await pressPastDeadline(screen.getByRole('button', { name: 'Show once' }));
    const notice = "We don't know if the value was shown.";
    expect(await screen.findByText(notice)).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Close' }));
    if (workspace) await user.keyboard('{Escape}');

    await expectOpenerExplains(user, {
      notice,
      left,
      save: () =>
        late.resolve({ fields: [{ id: 'value', type: 'concealed', value: 'late-value' }] }),
    });
    expect(document.body).not.toHaveTextContent('late-value');
    expect(reveal).toHaveBeenCalledOnce();
  }
);

it('shares only the selected item for my work by default', async () => {
  const { operations, referenceId, workspaceId } = setup();
  await userEvent.click(await screen.findByRole('button', { name: 'Share' }));
  await userEvent.click(screen.getByRole('button', { name: 'Confirm share' }));
  await waitFor(() =>
    expect(operations['vault.share-create']).toHaveBeenCalledWith(
      {
        workspaceId,
        referenceId,
        audience: 'own-work',
        workersMayHold: false,
      },
      { requestId: expect.any(String) }
    )
  );
});

it('explains when other members can get a shared value from their Workers before confirmation', async () => {
  const { operations } = setup({ workersMayHold: true });
  await userEvent.click(await screen.findByRole('button', { name: 'Share' }));
  const all = screen.getByText('Allow work for all members instead of just my work');
  const hold = screen.getByText('Allow Workers to hold this value');
  const warning =
    'If the Workspace grants access, other members can get this value from their Workers.';
  const usual = /It never shows the value to another person/;
  expect(screen.getByText(usual)).toBeVisible();
  await userEvent.click(all);
  expect(screen.queryByText(warning)).toBeNull();
  await userEvent.click(hold);
  expect(screen.queryByText(warning)).toBeVisible();
  expect(screen.queryByText(usual)).toBeNull();
  expect(operations['vault.share-create']).not.toHaveBeenCalled();
  await userEvent.click(all);
  expect(screen.queryByText(warning)).toBeNull();
  expect(screen.getByText(usual)).toBeVisible();
});

it('shows hidden holders and says when the list is incomplete', async () => {
  setup();
  await userEvent.click(await screen.findByRole('button', { name: 'Who may still have it' }));
  expect(await screen.findByText(/2 Workers in Threads you cannot read/)).toBeVisible();
  expect(screen.getByText(/reporting.*daily/)).toBeVisible();
  expect(screen.getByText(/incomplete|not complete/)).toBeVisible();
});

it('sends a new personal value only after confirmation and clears the input', async () => {
  const { operations } = setup();
  await userEvent.click(await screen.findByRole('button', { name: 'Add secret' }));
  await userEvent.type(screen.getByLabelText('Name'), 'Publishing');
  await userEvent.type(screen.getByLabelText('Secret value'), 'entered-in-form');
  await userEvent.click(screen.getByRole('button', { name: 'Save secret' }));
  await waitFor(() => expect(operations['vault.user-secret-create']).toHaveBeenCalledOnce());
  expect(screen.queryByDisplayValue('entered-in-form')).toBeNull();
});

it('shows an eligible Workspace item without showing the personal item', async () => {
  const { operations, referenceId, workspaceId } = setup({ visible: false, workspace: true });
  await screen.findByText('Publishing', { exact: false });
  const references = await screen.findByRole('region', { name: 'References' });
  await userEvent.click(within(references).getByRole('button', { name: 'Records' }));
  await userEvent.click(await screen.findByRole('button', { name: 'Show value' }));
  await userEvent.click(screen.getByRole('button', { name: 'Show once' }));
  expect(await screen.findByText('workspace-dialog')).toBeVisible();
  expect(operations['vault.secret-reveal']).toHaveBeenCalledWith(
    {
      workspaceId,
      referenceId,
      confirmed: true,
    },
    { requestId: expect.any(String) }
  );
  expect(operations['vault.user-secret-reveal']).not.toHaveBeenCalled();
});

it('offers taking back a consent for a deleted Workspace and keeps the incomplete count visible', async () => {
  const { operations } = setup({ share: true });
  expect(await screen.findByText(/Workspace deleted/)).toBeVisible();
  await userEvent.click(screen.getByRole('button', { name: 'Take back' }));
  await userEvent.click(screen.getByRole('button', { name: 'Confirm take back' }));
  expect(await screen.findByText(/Share ended.*1 Worker.*incomplete/)).toBeVisible();
  expect(operations['vault.share-revoke']).toHaveBeenCalledWith(
    { shareId: 'consent' },
    { requestId: expect.any(String) }
  );
});

it('asks again before stopping Workers and reports the remaining exposure', async () => {
  const { operations } = setup({ visible: false });
  await userEvent.click(await screen.findByRole('button', { name: 'Who may still have it' }));
  expect(await screen.findByText(/A person saw.*Replace.*provider/)).toBeVisible();
  await userEvent.click(screen.getByRole('button', { name: 'Emergency withdrawal' }));
  expect(operations['vault.user-secret-emergency-revoke']).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole('button', { name: 'Confirm emergency withdrawal' }));
  expect(await screen.findByText(/Withdrawn.*not erased.*2 Workers/)).toBeVisible();
  expect(await screen.findByText(/Withdrawn.*A person saw.*Replace.*provider/)).toBeVisible();
  expect(operations['vault.user-secret-revoke']).not.toHaveBeenCalled();
});

it('renames a personal item without submitting unchanged limits as new restrictions', async () => {
  // A-VLT-32
  const { operations, referenceId } = setup();
  await userEvent.click(await screen.findByRole('button', { name: 'Edit' }));
  const name = screen.getByLabelText('Name');
  await userEvent.clear(name);
  await userEvent.type(name, 'Daily');
  await userEvent.click(screen.getByRole('button', { name: 'Save secret' }));
  expect(operations['vault.user-secret-edit']).toHaveBeenCalledWith(
    {
      referenceId,
      displayName: 'Daily',
    },
    { requestId: expect.any(String) }
  );
});

it('replaces the declared fields and dismisses the editor', async () => {
  const { operations, referenceId } = setup();
  await userEvent.click(await screen.findByRole('button', { name: 'Replace' }));
  await userEvent.type(screen.getByLabelText('value'), 'replacement');
  await userEvent.click(screen.getByRole('button', { name: 'Save secret' }));
  expect(operations['vault.user-secret-rotate']).toHaveBeenCalledWith(
    {
      referenceId,
      fields: [{ id: 'value', type: 'concealed', value: 'replacement' }],
      peopleMaySee: true,
      workersMayHold: false,
    },
    { requestId: expect.any(String) }
  );
  expect(screen.queryByDisplayValue('replacement')).toBeNull();
});

it('withdraws an item without stopping Workers when ordinary withdrawal is selected', async () => {
  const { operations, referenceId } = setup();
  await userEvent.click(await screen.findByRole('button', { name: 'Who may still have it' }));
  await userEvent.click(await screen.findByRole('button', { name: 'Withdraw' }));
  expect(await screen.findByText(/Withdrawn.*A person saw.*Replace.*provider/)).toBeVisible();
  expect(operations['vault.user-secret-revoke']).toHaveBeenCalledWith(
    { referenceId },
    { requestId: expect.any(String) }
  );
  expect(operations['vault.user-secret-emergency-revoke']).not.toHaveBeenCalled();
});
