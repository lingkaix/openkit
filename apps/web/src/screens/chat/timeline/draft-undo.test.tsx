import type { CoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChangeStatus } from '../../../app/ChangeStatus';
import { CoreClientProvider } from '../../../app/core-client';
import { Draft } from '../../../app/drafts';
import { held } from '../../../app/sent-change';
import { Composer } from '../../../primitives/Composer';
import { deferred } from '../../../test/deferred';
import { coreFailure } from '../../../test/operation-failure';
import { backToDraft, repeatChange, unknownOutcome } from '../../../test/sent-change';
import { useSendTurn } from '../data';
import { composerDraftKey, discardedDraftUndo, restoreDiscardedDraft } from './draft-undo';

afterEach(() => {
  vi.useRealTimers();
});

function addMenu() {
  return screen.getByRole('button', { name: 'Add artifact or upload attachment' });
}

function discardDraft() {
  fireEvent.click(addMenu());
  fireEvent.click(screen.getByRole('button', { name: 'Discard draft' }));
}
const targetCatalog = {
  workspaceId: 'ws-market',
  threadId: 'th-1',
  defaultTargetRef: 'new-task-worker',
  targets: [
    {
      targetRef: 'new-task-worker',
      kind: 'new-task-worker' as const,
      label: 'New task worker',
      description: null,
      availability: 'available' as const,
      unavailableReason: null,
      threadId: null,
      profileId: null,
      logicalModels: [{ id: 'default', label: 'Default', capabilities: ['chat' as const] }],
      defaultLogicalModelId: 'default',
    },
  ],
};
function DraftOfAConversation() {
  const { workspaceId, threadId } = targetCatalog;
  const key = composerDraftKey(workspaceId, threadId);
  const send = useSendTurn();
  const state = send.changes.get(key);
  return (
    <>
      <Composer
        draft={send.changes.drafts.at(key)}
        targetCatalog={targetCatalog}
        frozen={held(state)}
        onDiscard={() => {
          if (state) send.changes.dismiss(state);
        }}
        onSubmit={(draft) => send.mutateAsync({ workspaceId, threadId, draft })}
      />
      <ChangeStatus changes={send.changes} state={state} />
    </>
  );
}

function openDraft(submit: ReturnType<typeof vi.fn>) {
  const client = {
    core: { meta: async () => ({}) },
    operations: { 'conversation.submit': submit },
  } as unknown as CoreClient;
  const queries = new QueryClient();
  const tree = (key: number) => (
    <MemoryRouter>
      <QueryClientProvider client={queries}>
        <CoreClientProvider client={client}>
          <DraftOfAConversation key={key} />
        </CoreClientProvider>
      </QueryClientProvider>
    </MemoryRouter>
  );
  const view = render(tree(0));
  let generation = 0;
  return () => view.rerender(tree(++generation));
}

function message() {
  return screen.getByRole('textbox', { name: 'Message' });
}
async function sendDraft(text: string) {
  fireEvent.change(message(), { target: { value: text } });
  const send = screen.getByRole('button', { name: 'Send message' });
  await waitFor(() => expect(send).toBeEnabled());
  fireEvent.click(send);
}

describe('discarded draft undo', () => {
  it('restores the discarded draft until 10 s have elapsed', () => {
    const draft = { input: 'Keep the exact draft' };
    const undo = discardedDraftUndo(draft, 1_000);
    expect(undo.expiresAt).toBe(11_000);
    expect(restoreDiscardedDraft(undo, 10_999)).toEqual(draft);
    expect(restoreDiscardedDraft(undo, 11_000)).toBeNull();
  });

  it('puts the discarded draft back and drops undo when 10 s expire', () => {
    vi.useFakeTimers();
    render(<Composer draft={new Draft({ input: 'Keep the exact draft' })} />);
    const input = screen.getByRole('textbox', { name: 'Message' });
    expect(input).toHaveValue('Keep the exact draft');
    discardDraft();
    expect(input).toHaveValue('');
    expect(screen.getByText('Draft discarded. Undo within 10 s.')).toBeInTheDocument();
    const undo = screen.getByRole('button', { name: 'Undo' });
    expect(undo).toHaveAccessibleDescription('Draft discarded. Undo within 10 s.');
    fireEvent.click(undo);
    expect(input).toHaveValue('Keep the exact draft');
    expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument();

    discardDraft();
    expect(input).toHaveValue('');
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument();
    expect(input).toHaveValue('');
  });

  it('sends the replacement text after a draft is discarded', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    render(
      <Composer
        draft={new Draft({ input: 'Old draft' })}
        liveInput={{
          mode: 'steer',
          turnId: 'tu_00000000-0000-7000-8000-000000000001',
          consequence: 'Steers the running task.',
          actionLabel: 'Steer',
        }}
        onSubmit={onSubmit}
      />
    );
    const input = screen.getByRole('textbox', { name: 'Message' });
    discardDraft();
    fireEvent.change(input, { target: { value: 'New draft' } });
    expect(input).toHaveValue('New draft');
    expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Steer' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0]?.[0].input).toBe('New draft');
  });

  it('keeps a discarded refusal out of the composer after remount, and keeps the replacement text', async () => {
    const remount = openDraft(
      vi.fn().mockRejectedValue(await coreFailure(409, 'agent_work_paused', 'Work is paused.'))
    );
    for (const replacement of ['', 'Replacement draft']) {
      await sendDraft('Refused draft');
      await screen.findByText('Work is paused.');
      remount();
      expect(message()).toHaveValue('Refused draft');
      discardDraft();
      if (replacement) fireEvent.change(message(), { target: { value: replacement } });
      remount();
      expect(message()).toHaveValue(replacement);
    }
  });

  it('does not undo a discarded draft into a different workspace', () => {
    const { rerender } = render(<Composer draft={new Draft({ input: 'Market research' })} />);
    discardDraft();
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('');
    rerender(<Composer draft={new Draft()} />);
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('');
  });

  it('gives the unanswered message and file back only after Back to draft, and repeats it when sent unchanged', async () => {
    const pending = deferred<never>();
    const submit = vi
      .fn()
      .mockReturnValueOnce(pending.promise)
      .mockRejectedValue(new TypeError('No response'));
    openDraft(submit);
    const file = new File(['notes'], 'notes.txt', { type: 'text/plain' });
    Object.defineProperty(file, 'slice', {
      value: () => ({ arrayBuffer: async () => new TextEncoder().encode('notes').buffer }),
    });
    await userEvent.click(addMenu());
    await userEvent.upload(screen.getByLabelText('Attach files'), file);
    const remove = { name: 'Remove file notes.txt' };
    expect(screen.getByRole('button', remove)).toBeEnabled();
    await sendDraft('In-flight draft');
    await waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(addMenu()).toBeDisabled();
    pending.reject(new TypeError('No response'));
    await screen.findByText(unknownOutcome.message);
    expect(addMenu()).toBeDisabled();
    const first = structuredClone(submit.mock.calls[0]!);
    expect(first[0].requestId).toEqual(expect.any(String));
    expect(screen.queryByRole('button', remove)).toBeNull();
    await backToDraft(userEvent);
    expect(message()).toBeEnabled();
    expect(message()).toHaveValue('In-flight draft');
    expect(screen.getByRole('button', remove)).toBeEnabled();
    expect(submit).toHaveBeenCalledOnce();
    await repeatChange(userEvent);
    await screen.findByText(unknownOutcome.message);
    expect(submit).toHaveBeenCalledTimes(2);
    expect(submit.mock.calls[1]).toEqual(first);
    await backToDraft(userEvent);
    await waitFor(() => expect(addMenu()).toBeEnabled());
    discardDraft();
    expect(message()).toHaveValue('');
    expect(submit).toHaveBeenCalledTimes(2);
  });

  it('gives back a later refused draft after an earlier one was discarded', async () => {
    const remount = openDraft(
      vi.fn().mockRejectedValue(await coreFailure(409, 'agent_work_paused', 'Work is paused.'))
    );
    await sendDraft('First draft');
    await screen.findByText('Work is paused.');
    discardDraft();
    await sendDraft('Replacement draft');
    await screen.findByText('Work is paused.');
    remount();
    expect(message()).toHaveValue('Replacement draft');
  });

  it('restores text, files, Artifacts and the selected environment for the next send', async () => {
    const file = new File(['attachment bytes'], 'notes.txt', { type: 'text/plain' });
    const environment = {
      createdAt: '2026-09-16T14:24:10.746Z',
      expectedRevision: 4,
      layoutDigest: `sha256:${'b'.repeat(64)}`,
      lineage: 'Independent review',
      occupancy: 'Idle',
      purpose: 'work' as const,
      sourceLabel: 'Goal closeout',
      storageRef: `wst_${'a'.repeat(32)}`,
    };
    const workerStorageChoice = {
      expectedRevision: environment.expectedRevision,
      kind: 'selected' as const,
      purpose: 'work' as const,
      storageRef: environment.storageRef,
    };
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    render(
      <Composer
        targetCatalog={targetCatalog}
        artifacts={[{ id: 'ar_exact', version: 2, label: 'Brief' }]}
        workerEnvironments={{ items: [environment], onBrowse: vi.fn(), status: 'ready' }}
        draft={
          new Draft({
            input: 'Draft with attachments',
            targetRef: 'new-task-worker',
            logicalModelId: 'default',
            artifactRefs: [{ artifactId: 'ar_exact', artifactVersion: 2 }],
            files: [file],
            workerStorageChoice,
          })
        }
        onSubmit={onSubmit}
      />
    );
    discardDraft();
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({
      input: 'Draft with attachments',
      artifactRefs: [{ artifactId: 'ar_exact', artifactVersion: 2 }],
      workerStorageChoice,
    });
    const sent = onSubmit.mock.calls[0]?.[0] as { files?: File[] };
    expect(sent.files?.[0]).toBe(file);
  });
});
