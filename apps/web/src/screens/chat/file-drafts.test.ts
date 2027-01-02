import type { CoreClient } from '@openkit/core-client';
import { allocateEntityId } from '@openkit/protocol';
import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import { sentChanges } from '../../app/sent-change';
import { coreFailure } from '../../test/operation-failure';
import { sha256ArtifactFile } from '../artifacts/file-digest';
import type { ConversationDraft } from './data';
import { assertDraftFiles } from './file-drafts';

import { timelineKey } from './timeline/window';

vi.mock('../artifacts/file-digest', () => ({
  sha256ArtifactFile: vi.fn().mockResolvedValue(`sha256:${'a'.repeat(64)}`),
}));

const workspaceId = allocateEntityId('ws');
const threadId = allocateEntityId('th');

describe('client file drafts', () => {
  it('reads without sending files and repeats the original inventory until Core confirms it', async () => {
    const file = new File([new Uint8Array([0xff, 0])], 'binary.bin', {
      type: 'application/octet-stream',
    });
    const draft: ConversationDraft = {
      input: '',
      targetRef: 'internal-role:assistant',
      artifactRefs: [],
      files: [file],
    };
    const submit = vi
      .fn()
      .mockRejectedValueOnce(await coreFailure(400, 'file_input_bytes_required', 'Bytes required.'))
      .mockRejectedValueOnce(await coreFailure(409, 'idempotency_key_conflict', 'Conflict'))
      .mockResolvedValueOnce({ accepted: true });
    const transfer = vi.fn().mockRejectedValueOnce(new TypeError('Acknowledgement lost.'));
    const client = {
      operations: { 'conversation.submit': submit },
      conversationFiles: { submit: transfer },
    } as unknown as CoreClient;
    const cache = new QueryClient();
    const result = timelineKey(workspaceId, threadId);
    const read = vi.fn(async () => ({ items: [] }));
    const changes = sentChanges(client, cache);
    const state = await changes.send({
      operation: 'conversation.submit',
      key: 'draft',
      result,
      words: 'Send',
      input: { workspaceId, threadId, ...draft },
    });
    expect(state?.phase).toBe('unknown');
    expect(sha256ArtifactFile).toHaveBeenCalledExactlyOnceWith(file);
    const first = structuredClone(submit.mock.calls[0]!);
    expect(first[0].requestId).toEqual(expect.any(String));
    expect(first[0]).not.toHaveProperty('files');
    expect(transfer.mock.calls[0]![0]).toEqual(first[0]);
    expect(transfer.mock.calls[0]![1][0]).toBe(file);
    await cache.fetchQuery({ queryKey: result, queryFn: read });
    read.mockClear();
    await changes.readAgain(changes.get('draft')!);
    expect(read).toHaveBeenCalledOnce();
    expect(submit).toHaveBeenCalledOnce();
    expect(transfer).toHaveBeenCalledOnce();
    expect((await changes.repeat(changes.get('draft')!))?.phase).toBe('unknown');
    expect(submit.mock.calls[1]).toEqual(first);
    expect((await changes.repeat(changes.get('draft')!))?.phase).toBe('confirmed');
    expect(submit.mock.calls[2]).toEqual(first);
    expect(sha256ArtifactFile).toHaveBeenCalledOnce();
    expect(transfer).toHaveBeenCalledOnce();
    expect(draft.files).toEqual([file]);
  });

  it('admits exactly the combined decimal limit and rejects one more byte before reading files', () => {
    const file = (size: number) => ({ size }) as File;
    expect(() => assertDraftFiles([file(999_999_999), file(1)])).not.toThrow();
    expect(() => assertDraftFiles([file(999_999_999), file(2)])).toThrow('1,000,000,000');
  });
});
