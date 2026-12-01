import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Composer } from '../../../primitives/Composer';
import {
  clearDiscardedComposerSeeds,
  composerDraftKey,
  discardedDraftUndo,
  restoreDiscardedDraft,
  seededComposerDraft,
} from './draft-undo';

afterEach(() => {
  clearDiscardedComposerSeeds();
  vi.useRealTimers();
});

describe('discarded draft undo', () => {
  it('restores the discarded draft until 10 s have elapsed', () => {
    const draft = { input: 'Keep the exact draft', requestId: 'req-discard' };
    const undo = discardedDraftUndo(draft, 1_000);
    expect(undo.expiresAt).toBe(11_000);
    expect(restoreDiscardedDraft(undo, 10_999)).toEqual(draft);
    expect(restoreDiscardedDraft(undo, 11_000)).toBeNull();
  });

  it('puts the discarded draft back and drops undo when 10 s expire', () => {
    vi.useFakeTimers();
    render(<Composer initialDraft={{ input: 'Keep the exact draft', requestId: 'req-discard' }} />);
    const input = screen.getByRole('textbox', { name: 'Message' });
    expect(input).toHaveValue('Keep the exact draft');
    fireEvent.click(screen.getByRole('button', { name: 'Discard draft' }));
    expect(input).toHaveValue('');
    expect(screen.getByText('Draft discarded. Undo within 10 s.')).toBeInTheDocument();
    const undo = screen.getByRole('button', { name: 'Undo' });
    expect(undo).toHaveAccessibleDescription('Draft discarded. Undo within 10 s.');
    fireEvent.click(undo);
    expect(input).toHaveValue('Keep the exact draft');
    expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Discard draft' }));
    expect(input).toHaveValue('');
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument();
    expect(input).toHaveValue('');
  });

  it('keeps a newer draft and submits it under a new request id', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    render(
      <Composer
        initialDraft={{ input: 'Old draft', requestId: 'req-discard', targetRef: '' }}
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
    fireEvent.click(screen.getByRole('button', { name: 'Discard draft' }));
    fireEvent.change(input, { target: { value: 'New draft' } });
    expect(input).toHaveValue('New draft');
    expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Steer' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    const draft = onSubmit.mock.calls[0]?.[0] as { input: string; requestId: string };
    expect(draft.input).toBe('New draft');
    expect(draft.requestId).not.toBe('req-discard');
  });

  it('does not refill a discarded draft from the mutation seed on remount', () => {
    const seed = { input: 'Refused draft', requestId: 'req-busy' };
    const key = composerDraftKey('ws-market', 'th-1');
    const { unmount } = render(<Composer draftKey={key} initialDraft={seed} />);
    fireEvent.click(screen.getByRole('button', { name: 'Discard draft' }));
    unmount();
    render(<Composer draftKey={key} initialDraft={seededComposerDraft(seed, key)} />);
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('');
    expect(seed.input).toBe('Refused draft');
    expect(seed.requestId).toBe('req-busy');
  });

  it('does not undo a discarded draft into a different workspace', () => {
    const { rerender } = render(
      <Composer
        draftKey={composerDraftKey('ws-market', 'starter')}
        initialDraft={{ input: 'Market research', requestId: 'req-a' }}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: 'Discard draft' }));
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('');
    rerender(
      <Composer
        draftKey={composerDraftKey('ws-second', 'starter')}
        initialDraft={{ input: '', requestId: 'req-b' }}
      />
    );
    const undo = screen.queryByRole('button', { name: 'Undo' });
    if (undo) fireEvent.click(undo);
    expect(screen.getByRole('textbox', { name: 'Message' })).not.toHaveValue('Market research');
  });

  it('keeps the refused request seed discarded after a replacement draft replaces it', () => {
    const seed = { input: 'Refused draft', requestId: 'req-busy' };
    const key = composerDraftKey('ws-market', 'th-1');
    const { unmount } = render(<Composer draftKey={key} initialDraft={seed} />);
    fireEvent.click(screen.getByRole('button', { name: 'Discard draft' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), {
      target: { value: 'Replacement draft' },
    });
    unmount();
    const seeded = seededComposerDraft(seed, key);
    expect(seeded).not.toBe(seed);
    expect(seeded?.input).toBe('');
    expect(seeded?.requestId).toBeUndefined();
  });

  it('does not offer Discard while the draft request is in flight', async () => {
    let finish!: (reason?: unknown) => void;
    const submission = new Promise<void>((_resolve, reject) => {
      finish = reject;
    });
    render(
      <Composer
        initialDraft={{ input: 'In-flight draft', requestId: 'req-in-flight' }}
        liveInput={{
          mode: 'steer',
          turnId: 'tu_00000000-0000-7000-8000-000000000001',
          consequence: 'Steers the running task.',
          actionLabel: 'Steer',
        }}
        onSubmit={() => submission}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: 'Steer' }));
    expect(screen.queryByRole('button', { name: 'Discard draft' })).not.toBeInTheDocument();
    finish(new Error('unknown outcome'));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Discard draft' })).toBeInTheDocument()
    );
  });

  it('does not erase a different replacement request seed and clears effort and environment', () => {
    const key = composerDraftKey('ws-market', 'th-1');
    const original = { input: 'Refused draft', requestId: 'req-refused' };
    const replacementSeed = {
      input: 'Replacement failed send',
      requestId: 'req-replacement',
      reasoningEffort: 'high' as const,
      workerStorageChoice: {
        expectedRevision: 4,
        kind: 'selected' as const,
        purpose: 'work' as const,
        storageRef: `wst_${'a'.repeat(32)}`,
      },
    };
    const { unmount } = render(<Composer draftKey={key} initialDraft={original} />);
    fireEvent.click(screen.getByRole('button', { name: 'Discard draft' }));
    unmount();
    expect(seededComposerDraft(replacementSeed, key)).toBe(replacementSeed);
    const erasedOriginal = seededComposerDraft(
      {
        ...original,
        reasoningEffort: 'high' as const,
        workerStorageChoice: replacementSeed.workerStorageChoice,
      },
      key
    );
    expect(erasedOriginal?.input).toBe('');
    expect(erasedOriginal?.reasoningEffort).toBeUndefined();
    expect(erasedOriginal?.workerStorageChoice).toBeUndefined();
  });

  it('undo restores request identity, attachments, artifacts, and environment into the next send', async () => {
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
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    render(
      <Composer
        targetCatalog={targetCatalog}
        artifacts={[{ id: 'ar_exact', version: 2, label: 'Brief' }]}
        workerEnvironments={{ items: [environment], onBrowse: vi.fn(), status: 'ready' }}
        initialDraft={{
          input: 'Draft with attachments',
          targetRef: 'new-task-worker',
          logicalModelId: 'default',
          artifactRefs: [{ artifactId: 'ar_exact', artifactVersion: 2 }],
          files: [file],
          workerStorageChoice,
          requestId: 'req-restore-exact',
        }}
        onSubmit={onSubmit}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: 'Discard draft' }));
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({
      input: 'Draft with attachments',
      requestId: 'req-restore-exact',
      artifactRefs: [{ artifactId: 'ar_exact', artifactVersion: 2 }],
      workerStorageChoice,
    });
    const sent = onSubmit.mock.calls[0]?.[0] as { files?: File[] };
    expect(sent.files?.[0]?.name).toBe('notes.txt');
  });
});
