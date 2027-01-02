import type { CoreClient } from '@openkit/core-client';
import { allocateEntityId } from '@openkit/protocol';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { NewTaskDialog } from '../../app/StartWorkDialogs';
import { coreFailure } from '../../test/operation-failure';
import { accountAdmissionKey } from '../account/session';
import { useWorkspaceStore } from '../workspace-store';
import { ChatStarter } from './ChatStarter';

function starter(
  targets: ReturnType<typeof vi.fn>,
  submit?: ReturnType<typeof vi.fn>,
  task = false
) {
  const id = allocateEntityId('ws');
  const thread = { id: allocateEntityId('th'), name: 'Review the changes' };
  const userId = allocateEntityId('usr');
  useWorkspaceStore.setState({ currentWorkspaceId: id });
  const admitted = {
    items: [
      {
        workspace: { id, name: 'Personal', kind: 'personal' },
        membershipStatus: 'active',
        isOwner: true,
        ownerUserId: userId,
      },
    ],
  };
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  cache.setQueryData(accountAdmissionKey, admitted);
  const client = {
    auth: { email: { getSession: async () => ({ user: { id: userId } }) } },
    operations: {
      'workspace.list': async () => admitted,
      'caller.read': async () => ({ userId, credential: { kind: 'local' } }),
      'conversation.navigation': async () => ({
        items: submit && !task ? [{ thread, activity: 'chat', state: 'idle', unreadCount: 0 }] : [],
        nextCursor: null,
      }),
      'thread.create': async () => thread,
      'conversation.submit': submit,
      'conversation.targets': targets,
      'artifact.list': async () => ({ items: [] }),
      'worker-environment.list': async () => ({ items: [] }),
    },
  } as unknown as CoreClient;
  render(
    <QueryClientProvider client={cache}>
      <CoreClientProvider client={client}>
        <MemoryRouter>
          {task ? <NewTaskDialog workspaceId={id} workspaceLabel="Personal" /> : <ChatStarter />}
        </MemoryRouter>
      </CoreClientProvider>
    </QueryClientProvider>
  );
}

function catalog(unavailableCode: string, unavailableReason: string) {
  const targetRef = 'internal-role:assistant';
  return {
    defaultTargetRef: targetRef,
    targets: [
      {
        kind: 'assistant',
        label: 'Assistant',
        targetRef,
        availability: 'unavailable',
        unavailableCode,
        unavailableReason,
        logicalModels: [],
        defaultLogicalModelId: null,
      },
    ],
  };
}

it.each([
  ['model_away', 'Please wait for the model.'],
  ['model_no_text_input', 'Choose a model that accepts text.'],
])('does not offer server setup to an administrator for %s', async (code, reason) => {
  starter(vi.fn().mockResolvedValue(catalog(code, reason)));
  expect(await screen.findByText(reason)).toBeVisible();
  await userEvent.setup().type(screen.getByRole('textbox'), 'Keep my idea');
  expect(screen.queryByRole('link', { name: /Models and providers/ })).toBeNull();
});

it('rechecks the model catalog without resending or losing what the person wrote', async () => {
  const user = userEvent.setup();
  const read = vi
    .fn()
    .mockResolvedValueOnce(catalog('model_catalog_unreadable', 'Could not read the models.'))
    .mockResolvedValue(catalog('model_not_ready', 'Set up a provider.'));
  starter(read);
  await screen.findByText('Could not read the models.');
  await user.type(screen.getByRole('textbox'), 'Keep this');
  await user.click(screen.getByRole('button', { name: /Try again|Retry/ }));
  expect(await screen.findByRole('link', { name: /Models and providers/ })).toHaveAttribute(
    'href',
    '/settings/gateway'
  );
  expect(screen.getByRole('textbox')).toHaveValue('Keep this');
});

it.each([
  ['Starter', 'scheduler_queue_full', 'The queue is full. Wait and try again.'],
  [
    'New Task',
    'agent_work_paused',
    'Work is paused by an administrator. Not sent. Send again when it resumes.',
  ],
  ['New Task', 'model_not_allowed', 'Choose a different model.'],
  ['New Task', 'target_missing', 'Choose another recipient.'],
])('keeps the %s draft open for changes after %s', async (surface, code, reason) => {
  const user = userEvent.setup();
  const task = surface === 'New Task';
  const targetRef = task ? 'new-task-worker' : 'internal-role:assistant';
  const targets = vi.fn().mockResolvedValue({
    defaultTargetRef: targetRef,
    targets: [
      {
        kind: task ? 'new-task-worker' : 'assistant',
        label: task ? 'New Task' : 'Assistant',
        targetRef,
        availability: 'available',
        logicalModels: [],
        defaultLogicalModelId: null,
      },
    ],
  });
  const submit = vi.fn().mockRejectedValue(await coreFailure(409, code, reason));
  starter(targets, submit, task);
  if (task) await user.click(await screen.findByRole('button', { name: 'New Task' }));
  const field = await screen.findByRole('textbox', { name: task ? 'Brief' : 'Message' });
  await user.type(field, 'Review the changes');
  await user.click(screen.getByRole('button', { name: task ? 'Start Task' : 'Send message' }));
  expect(await screen.findByText(reason)).toBeVisible();
  if (task) {
    // The fields of the open dialog can be changed already.
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
    await user.type(field, ' today');
  } else {
    await user.click(screen.getByRole('button', { name: 'Edit' }));
    expect(field).toHaveFocus();
    await user.keyboard(' today');
  }
  expect(field).toHaveValue('Review the changes today');
  expect(submit).toHaveBeenCalledOnce();
});
