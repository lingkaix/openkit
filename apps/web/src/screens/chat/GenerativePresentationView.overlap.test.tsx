import type { CoreClient } from '@openkit/core-client';
import { GenerativeUiReferenceItemSchema } from '@openkit/protocol';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { type ReactNode, StrictMode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { GenerativePresentationView } from './GenerativePresentationView';

const ITEM = GenerativeUiReferenceItemSchema.parse({
  id: 'it_00000000-0000-7000-8000-000000000071',
  owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' },
  threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
  turnId: 'tu_00000000-0000-7da3-a7fc-80982f9b215e',
  type: 'generative-ui-reference',
  status: 'completed',
  presentationId: 'pres_00000000-0000-7bec-9842-6a2ad434c0ef',
  title: 'Membership map',
  fallbackText: 'CRM mapping view',
  createdAt: '2026-09-09T00:00:00.000Z',
  completedAt: '2026-09-09T00:00:00.000Z',
});

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

function Providers({ children, client }: { children: ReactNode; client: CoreClient }) {
  return (
    <QueryClientProvider client={queryClient}>
      <CoreClientProvider client={client}>
        <StrictMode>{children}</StrictMode>
      </CoreClientProvider>
    </QueryClientProvider>
  );
}

describe('GenerativePresentationView', () => {
  it('uses the committed revision for the next edit after overlapping Refresh and Save', async () => {
    const modelMessage = {
      version: 'v0.9',
      updateDataModel: {
        surfaceId: 'surface',
        path: '/',
        value: { records: [{ revision: 1, data: { note: 'Saved' } }] },
      },
    };
    const result = {
      messages: [modelMessage],
      observedAt: '2026-10-03T00:00:00.000Z',
      refreshUnavailable: false,
    };
    let finishRefresh!: (reply: typeof result) => void;
    let finishSave!: (reply: typeof result) => void;
    const refresh = vi.fn(
      () =>
        new Promise<typeof result>((resolve) => {
          finishRefresh = resolve;
        })
    );
    const action = vi.fn(
      (_request: unknown) =>
        new Promise<typeof result>((resolve) => {
          finishSave = resolve;
        })
    );
    const client = {
      operations: {
        'generative-ui.get': vi.fn().mockResolvedValue({
          messages: [
            {
              version: 'v0.9',
              createSurface: {
                surfaceId: 'surface',
                catalogId: 'urn:openkit:a2ui:catalog:native:v1',
                sendDataModel: false,
              },
            },
            {
              version: 'v0.9',
              updateComponents: {
                surfaceId: 'surface',
                components: [
                  { id: 'root', component: 'Column', children: ['note', 'refresh', 'save'] },
                  {
                    id: 'note',
                    component: 'TextField',
                    label: 'Draft note',
                    value: { path: '/records/0/data/note' },
                  },
                  {
                    id: 'refresh',
                    component: 'Button',
                    child: 'refresh-label',
                    action: { event: { name: 'refresh' } },
                  },
                  { id: 'refresh-label', component: 'Text', text: 'Refresh proof' },
                  {
                    id: 'save',
                    component: 'Button',
                    child: 'save-label',
                    action: {
                      event: {
                        name: 'save',
                        context: {
                          expectedRecordRevision: { path: '/records/0/revision' },
                          values: { path: '/records/0/data' },
                        },
                      },
                    },
                  },
                  { id: 'save-label', component: 'Text', text: 'Save proof' },
                ],
              },
            },
            modelMessage,
          ],
          actions: [
            { name: 'refresh', componentId: 'refresh', kind: 'refresh' },
            { name: 'save', componentId: 'save', kind: 'kernel-record-update' },
          ],
        }),
        'generative-ui.refresh': refresh,
        'generative-ui.action': action,
      },
    } as unknown as CoreClient;
    render(
      <Providers client={client}>
        <GenerativePresentationView item={ITEM} />
      </Providers>
    );
    const note = await screen.findByRole('textbox', { name: 'Draft note' });
    fireEvent.change(note, { target: { value: 'Unsaved draft' } });
    expect(modelMessage.updateDataModel.value.records[0]!.data.note).toBe('Saved');
    fireEvent.click(screen.getByRole('button', { name: 'Refresh proof' }));
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: 'Save proof' }));
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
    expect(action.mock.calls[0][0]).toMatchObject({
      action: { context: { expectedRecordRevision: 1, values: { note: 'Unsaved draft' } } },
    });
    await act(async () => {
      finishRefresh(result);
    });
    await waitFor(() =>
      expect(queryClient.getMutationCache().findAll({ status: 'success' })).toHaveLength(1)
    );
    const updated = structuredClone(result);
    updated.messages[0].updateDataModel.value.records[0] = {
      revision: 2,
      data: { note: 'Unsaved draft' },
    };
    updated.observedAt = '2026-10-03T00:00:01.000Z';
    await act(async () => {
      finishSave(updated);
    });
    await waitFor(() =>
      expect(queryClient.getMutationCache().findAll({ status: 'success' })).toHaveLength(2)
    );
    const current = screen.getByRole('textbox', { name: 'Draft note' });
    fireEvent.change(current, { target: { value: 'Next edit' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save proof' }));
    await waitFor(() => expect(action).toHaveBeenCalledTimes(2));
    expect(action.mock.calls[1][0]).toMatchObject({
      action: { context: { expectedRecordRevision: 2, values: { note: 'Next edit' } } },
    });
  });
});
