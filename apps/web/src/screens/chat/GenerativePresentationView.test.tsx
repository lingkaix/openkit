import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { GenerativeUiReferenceItemSchema, ToolCallItemSchema } from '@openkit/protocol';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { type ReactNode, StrictMode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { deferred } from '../../test/deferred';
import { deniedCommands } from '../../test/observed-commands';
import { coreFailure } from '../../test/operation-failure';
import { leaveChange, repeatLabel, unknownOutcome } from '../../test/sent-change';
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

function presentationQueries() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

function Providers({
  children,
  client,
  queryClient = presentationQueries(),
}: {
  children: ReactNode;
  client: CoreClient;
  queryClient?: QueryClient;
}) {
  return (
    <QueryClientProvider client={queryClient}>
      <CoreClientProvider client={client}>
        <StrictMode>{children}</StrictMode>
      </CoreClientProvider>
    </QueryClientProvider>
  );
}

describe('GenerativePresentationView', () => {
  it('renders admitted native Text from a published presentation', async () => {
    const getGenerativePresentation = vi.fn().mockResolvedValue({
      id: ITEM.presentationId,
      protocolVersion: 'v0.9',
      catalogId: 'urn:openkit:a2ui:catalog:native:v1',
      messages: [
        {
          version: 'v0.9',
          createSurface: {
            surfaceId: 'surface-item',
            catalogId: 'urn:openkit:a2ui:catalog:native:v1',
            sendDataModel: false,
          },
        },
        {
          version: 'v0.9',
          updateComponents: {
            surfaceId: 'surface-item',
            components: [
              {
                id: 'root',
                component: 'Text',
                text: 'Membership mem_1 maps to crm_1',
              },
            ],
          },
        },
      ],
      actions: [],
    });
    const client = {
      operations: { 'generative-ui.get': getGenerativePresentation },
    } as unknown as CoreClient;
    render(
      <Providers client={client}>
        <GenerativePresentationView item={ITEM} />
      </Providers>
    );
    expect(await screen.findByText('Membership mem_1 maps to crm_1')).toBeInTheDocument();
    expect(getGenerativePresentation).toHaveBeenCalledWith({
      workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
      presentationId: ITEM.presentationId,
    });
  });

  function renderDraft() {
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
    const refresh = vi.fn().mockResolvedValue(result);
    const action = vi.fn().mockResolvedValue(result);
    const queryClient = presentationQueries();
    const read = vi.fn().mockResolvedValue({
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
    });
    const client = {
      operations: {
        'generative-ui.get': read,
        'generative-ui.refresh': refresh,
        'generative-ui.action': action,
      },
    } as unknown as CoreClient;
    const open = () =>
      render(
        <Providers client={client} queryClient={queryClient}>
          <GenerativePresentationView item={ITEM} />
        </Providers>
      );
    const view = open();
    return { action, refresh, result, modelMessage, queryClient, open, close: view.unmount };
  }

  it('passes complete refresh and action selectors and preserves the unsaved draft during refresh', async () => {
    const { action, refresh, modelMessage } = renderDraft();
    const note = await screen.findByRole('textbox', { name: 'Draft note' });
    fireEvent.change(note, { target: { value: 'Unsaved draft' } });
    expect(modelMessage.updateDataModel.value.records[0]!.data.note).toBe('Saved');
    fireEvent.click(await screen.findByRole('button', { name: 'Refresh proof' }));
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('textbox', { name: 'Draft note' })).toHaveValue('Unsaved draft');
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
    expect(refresh.mock.calls[0][0]).toMatchObject({
      workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
      presentationId: ITEM.presentationId,
      version: 'v0.9',
      action: {
        name: 'refresh',
        surfaceId: 'surface',
        sourceComponentId: 'refresh',
        timestamp: expect.any(String),
      },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save proof' }));
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
    expect(action.mock.calls[0][0]).toMatchObject({
      workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
      presentationId: ITEM.presentationId,
      requestId: expect.any(String),
      version: 'v0.9',
      action: {
        name: 'save',
        surfaceId: 'surface',
        sourceComponentId: 'save',
        context: { expectedRecordRevision: 1, values: { note: 'Unsaved draft' } },
      },
    });
  });

  it('uses the committed revision for the next edit after overlapping Refresh and Save', async () => {
    const { action, refresh, result, modelMessage } = renderDraft();
    let finishRefresh!: (reply: typeof result) => void;
    let finishSave!: (reply: typeof result) => void;
    refresh.mockImplementation(
      () =>
        new Promise<typeof result>((resolve) => {
          finishRefresh = resolve;
        })
    );
    action.mockImplementation(
      () =>
        new Promise<typeof result>((resolve) => {
          finishSave = resolve;
        })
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
    const updated = structuredClone(result);
    updated.messages[0].updateDataModel.value.records[0] = {
      revision: 2,
      data: { note: 'Unsaved draft' },
    };
    updated.observedAt = '2026-10-03T00:00:01.000Z';
    await act(async () => {
      finishSave(updated);
    });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save proof' })).toBeEnabled());
    expect(screen.getByRole('textbox', { name: 'Draft note' })).toHaveValue('Unsaved draft');
    expect(screen.queryByText('Unsaved changes')).not.toBeInTheDocument();
    const current = screen.getByRole('textbox', { name: 'Draft note' });
    fireEvent.change(current, { target: { value: 'Next edit' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save proof' }));
    await waitFor(() => expect(action).toHaveBeenCalledTimes(2));
    expect(action.mock.calls[1][0]).toMatchObject({
      action: { context: { expectedRecordRevision: 2, values: { note: 'Next edit' } } },
    });
  });

  // A-web-late-answer-D6
  it('shows the saved record and claims only the save when the records could not be read after it', async () => {
    const { action, result } = renderDraft();
    const saved = structuredClone(result);
    saved.messages[0]!.updateDataModel.value.records[0] = {
      revision: 2,
      data: { note: 'As the server saved it' },
    };
    action.mockResolvedValueOnce({ ...saved, refreshUnavailable: true });
    const note = await screen.findByRole('textbox', { name: 'Draft note' });
    fireEvent.change(note, { target: { value: 'My edit' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save proof' }));
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: 'Draft note' })).toHaveValue(
        'As the server saved it'
      )
    );
    expect(screen.queryByText('Unsaved changes')).not.toBeInTheDocument();
    expect(screen.queryByText('Refreshed')).not.toBeInTheDocument();
    expect(screen.getByText(/\bsaved\b/i)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Save proof' }));
    await waitFor(() => expect(action).toHaveBeenCalledTimes(2));
    expect(action.mock.calls[1][0]).toMatchObject({
      action: { context: { expectedRecordRevision: 2 } },
    });
  });

  // A-web-late-answer-D6
  it('says that the change was saved when the person comes back after leaving the page during Save', async () => {
    const { action, result, open, close } = renderDraft();
    const late = deferred<typeof result>();
    action.mockReturnValueOnce(late.promise);
    const note = await screen.findByRole('textbox', { name: 'Draft note' });
    fireEvent.change(note, { target: { value: 'My edit' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save proof' }));
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
    close();
    await act(async () => late.resolve(result));
    open();
    const saved = await screen.findByText(/change was saved/i);
    expect(screen.getByText('Historical')).toBeVisible();
    // A-web-late-answer-P2
    const notice = within(saved.closest<HTMLElement>('[role="alert"],[role="status"]')!);
    expect(notice.queryByRole('button', { name: 'Read again' })).toBeNull();
    fireEvent.click(notice.getByRole('button', { name: 'Dismiss' }));
    expect(saved).not.toBeInTheDocument();
    expect(action).toHaveBeenCalledTimes(1);
  });

  it.each(['revision_conflict', 'conflict'])(
    'says that the record changed, keeps the text and sends it as a new request (%s)',
    async (code) => {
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
      const action = vi
        .fn()
        .mockRejectedValueOnce(await coreFailure(409, code, 'Revision conflict'))
        .mockResolvedValue(result);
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
                    { id: 'root', component: 'Column', children: ['note', 'save'] },
                    {
                      id: 'note',
                      component: 'TextField',
                      label: 'Draft note',
                      value: { path: '/records/0/data/note' },
                    },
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
            actions: [{ name: 'save', componentId: 'save', kind: 'kernel-record-update' }],
          }),
          'generative-ui.action': action,
        },
      } as unknown as CoreClient;
      const getPresentation = vi.mocked(client.operations['generative-ui.get']);
      const queryClient = presentationQueries();
      const rendered = render(
        <Providers client={client} queryClient={queryClient}>
          <GenerativePresentationView item={ITEM} />
        </Providers>
      );
      const note = await screen.findByRole('textbox', { name: 'Draft note' });
      fireEvent.change(note, { target: { value: 'Corrected draft' } });
      fireEvent.click(await screen.findByRole('button', { name: 'Save proof' }));
      expect(
        await screen.findByText('This record changed. Check the latest version.')
      ).toBeVisible();
      expect(screen.queryByText(/Revision conflict/)).not.toBeInTheDocument();
      expect(note).toHaveValue('Corrected draft');
      fireEvent.click(screen.getByRole('button', { name: 'Save proof' }));
      await waitFor(() => expect(action).toHaveBeenCalledTimes(2));
      expect(action.mock.calls[0][0].requestId).toBeTruthy();
      expect(action.mock.calls[1][0].requestId).toBeTruthy();
      expect(action.mock.calls[1][0].requestId).not.toBe(action.mock.calls[0][0].requestId);

      // The command starts verification; deny that read so the owner remains denied.
      getPresentation.mockRejectedValueOnce(new ApiCallError(403, 'private read denial'));
      action.mockImplementationOnce(
        deniedCommands(
          queryClient,
          coreFailure(403, 'workspace_access_denied', 'private submit denial')
        )['generative-ui.action']
      );
      fireEvent.click(screen.getByRole('button', { name: 'Save proof' }));
      await waitFor(() =>
        expect(screen.queryByRole('textbox', { name: 'Draft note' })).not.toBeInTheDocument()
      );
      expect(within(rendered.container).queryByText('Fresh')).not.toBeInTheDocument();
      expect(within(rendered.container).queryByText('Retained')).not.toBeInTheDocument();
      expect(
        within(rendered.container).queryByText(/private submit denial/)
      ).not.toBeInTheDocument();
    }
  );

  it('holds an unanswered Save until the person leaves it and makes a new change', async () => {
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
    const action = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValue(result);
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
                  { id: 'root', component: 'Column', children: ['note', 'save'] },
                  {
                    id: 'note',
                    component: 'TextField',
                    label: 'Draft note',
                    value: { path: '/records/0/data/note' },
                  },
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
          actions: [{ name: 'save', componentId: 'save', kind: 'kernel-record-update' }],
        }),
        'generative-ui.action': action,
      },
    } as unknown as CoreClient;
    render(
      <Providers client={client}>
        <GenerativePresentationView item={ITEM} />
      </Providers>
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Save proof' }));
    expect(await screen.findByText(unknownOutcome.save)).toBeVisible();
    expect(screen.queryByText(/Failed to fetch/)).toBeNull();
    expect(screen.queryByRole('button', { name: repeatLabel })).toBeNull();
    const save = screen.getByRole('button', { name: 'Save proof' });
    expect(save).toBeDisabled();
    fireEvent.click(save);
    expect(action).toHaveBeenCalledTimes(1);
    const first = action.mock.calls[0][0].requestId;
    expect(first).toEqual(expect.any(String));
    await leaveChange(userEvent);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save proof' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Save proof' }));
    await waitFor(() => expect(action).toHaveBeenCalledTimes(2));
    expect(action.mock.calls[1][0]).toMatchObject({
      requestId: expect.any(String),
      action: { context: { expectedRecordRevision: 1 } },
    });
    expect(action.mock.calls[1][0].requestId).not.toBe(first);
  });

  it('keeps exact grouped Tool text visible when native rendering fails', async () => {
    const source = ToolCallItemSchema.parse({
      ...ITEM,
      id: 'it_00000000-0000-7000-8000-000000000059',
      type: 'tool-call',
      tool: 'query',
      server: null,
      arguments: {},
      result: 'Exact retained Tool observation.',
      error: null,
      durationMs: 1,
    });
    const client = {
      operations: { 'generative-ui.get': vi.fn().mockResolvedValue({ messages: [], actions: [] }) },
    } as unknown as CoreClient;
    render(
      <Providers client={client}>
        <GenerativePresentationView item={ITEM} source={source} />
      </Providers>
    );
    expect(await screen.findByText('Exact retained Tool observation.')).toBeInTheDocument();
    expect(screen.queryByText(ITEM.fallbackText)).not.toBeInTheDocument();
  });

  it('retains a failed refresh observation, then clears it after authority denial', async () => {
    const modelMessage = {
      version: 'v0.9',
      updateDataModel: { surfaceId: 'surface', path: '/', value: { records: [] } },
    };
    const refresh = vi
      .fn()
      .mockRejectedValueOnce(new ApiCallError(500, 'private refresh failure'))
      .mockRejectedValueOnce(new ApiCallError(403, 'private refresh denial'));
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
                  { id: 'root', component: 'Column', children: ['text', 'refresh'] },
                  { id: 'text', component: 'Text', text: 'Observed generated value' },
                  {
                    id: 'refresh',
                    component: 'Button',
                    child: 'refresh-label',
                    action: { event: { name: 'refresh' } },
                  },
                  { id: 'refresh-label', component: 'Text', text: 'Refresh generated view' },
                ],
              },
            },
            modelMessage,
          ],
          actions: [{ name: 'refresh', componentId: 'refresh', kind: 'refresh' }],
          observedAt: '2026-10-03T00:00:00.000Z',
        }),
        'generative-ui.refresh': refresh,
      },
    } as unknown as CoreClient;
    render(
      <Providers client={client}>
        <GenerativePresentationView item={ITEM} />
      </Providers>
    );
    await screen.findByText('Observed generated value');
    fireEvent.click(screen.getByRole('button', { name: 'Refresh generated view' }));
    expect(await screen.findByText('The view could not be refreshed.')).toBeInTheDocument();
    expect(screen.getByText('Observed generated value')).toBeInTheDocument();
    expect(screen.getByText('Retained')).toBeInTheDocument();
    expect(screen.queryByText(/Current/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Refresh generated view' }));
    await waitFor(() =>
      expect(screen.queryByText('Observed generated value')).not.toBeInTheDocument()
    );
    expect(screen.queryByText('Retained')).not.toBeInTheDocument();
    expect(screen.queryByText(/Observed at/)).not.toBeInTheDocument();
    expect(screen.queryByText(/private refresh/)).not.toBeInTheDocument();
  });

  it.each([false, true])(
    'does not republish a pre-denial presentation when an older refresh resolves in the same turn=%s',
    async (sameTurn) => {
      const modelMessage = {
        version: 'v0.9',
        updateDataModel: {
          surfaceId: 'surface',
          path: '/',
          value: { records: [] as Array<{ revision: number; data: { note: string } }> },
        },
      };
      modelMessage.updateDataModel.value.records.push({ revision: 1, data: { note: 'Saved' } });
      const result = { messages: [modelMessage], observedAt: '2026-10-03T00:00:00.000Z' };
      let resolveOldRefresh!: (value: typeof result) => void;
      const oldRefresh = {
        promise: new Promise<typeof result>((resolve) => {
          resolveOldRefresh = resolve;
        }),
        resolve: (value: typeof result) => resolveOldRefresh(value),
      };
      const refresh = vi.fn().mockImplementation(() => oldRefresh.promise);
      const read = vi
        .fn()
        .mockResolvedValueOnce({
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
                  { id: 'root', component: 'Column', children: ['text', 'refresh', 'save'] },
                  { id: 'text', component: 'Text', text: 'Observed generated value' },
                  {
                    id: 'refresh',
                    component: 'Button',
                    child: 'refresh-label',
                    action: { event: { name: 'refresh' } },
                  },
                  { id: 'refresh-label', component: 'Text', text: 'Refresh generated view' },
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
                  { id: 'save-label', component: 'Text', text: 'Save generated view' },
                ],
              },
            },
            modelMessage,
          ],
          actions: [
            { name: 'refresh', componentId: 'refresh', kind: 'refresh' },
            { name: 'save', componentId: 'save', kind: 'kernel-record-update' },
          ],
        })
        .mockImplementation(async () => {
          if (sameTurn) oldRefresh.resolve(result);
          throw new ApiCallError(503, 'verification unavailable');
        });
      const queryClient = presentationQueries();
      const action = vi.fn(
        deniedCommands(queryClient, new ApiCallError(403, 'denied'))['generative-ui.action']
      );
      const client = {
        operations: {
          'generative-ui.get': read,
          'generative-ui.refresh': refresh,
          'generative-ui.action': action,
        },
      } as unknown as CoreClient;
      render(
        <QueryClientProvider client={queryClient}>
          <CoreClientProvider client={client}>
            <GenerativePresentationView item={ITEM} />
          </CoreClientProvider>
        </QueryClientProvider>
      );
      await screen.findByText('Observed generated value');
      fireEvent.click(screen.getByRole('button', { name: 'Refresh generated view' }));
      await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
      const key = [
        'generative-presentation',
        ITEM.owner.kind === 'workspace' && ITEM.owner.workspaceId,
        ITEM.presentationId,
      ];
      const evidence: { data: unknown; error: unknown }[] = [];
      const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
        if (event.type === 'updated' && event.query.queryKey[0] === 'generative-presentation')
          evidence.push({ data: event.query.state.data, error: event.query.state.error });
      });
      try {
        fireEvent.click(screen.getByRole('button', { name: 'Save generated view' }));
        await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
        await waitFor(() => expect(read.mock.calls.length).toBeGreaterThan(1));
        if (!sameTurn) await screen.findByText(ITEM.fallbackText);
        await act(async () => {
          oldRefresh.resolve(result);
          await new Promise((resolve) => setTimeout(resolve, 20));
        });
        expect(
          evidence.some(({ error }) => error instanceof ApiCallError && error.status === 503)
        ).toBe(true);
        expect(evidence.some(({ data }) => data === undefined)).toBe(true);
        expect({
          transitions: evidence.map(({ data, error }) => [
            data !== undefined,
            error instanceof ApiCallError ? error.status : null,
          ]),
          cached: queryClient.getQueryData(key) !== undefined,
          rendered: screen.queryByText('Observed generated value') !== null,
        }).toMatchObject({ cached: false, rendered: false });
      } finally {
        unsubscribe();
      }
    }
  );

  it('falls back to plain content when the presentation cannot load', async () => {
    const client = {
      operations: {
        'generative-ui.get': vi.fn().mockRejectedValue(new Error('unavailable')),
      },
    } as unknown as CoreClient;
    render(
      <Providers client={client}>
        <GenerativePresentationView item={ITEM} />
      </Providers>
    );
    expect(await screen.findByText('CRM mapping view')).toBeInTheDocument();
  });

  it('withholds an over-1 MB plain fallback instead of rendering it inline', async () => {
    const large = 'x'.repeat(1_000_001);
    const client = {
      operations: {
        'generative-ui.get': vi.fn().mockRejectedValue(new Error('unavailable')),
      },
    } as unknown as CoreClient;
    render(
      <Providers client={client}>
        <GenerativePresentationView item={{ ...ITEM, fallbackText: large }} />
      </Providers>
    );
    expect(await screen.findByText('This output is over 1 MB.')).toBeInTheDocument();
    expect(screen.queryByText(large)).not.toBeInTheDocument();
  });
});
