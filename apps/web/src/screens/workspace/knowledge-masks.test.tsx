import { operationHttpPath } from '@openkit/app-api-schemas';
import { createCoreClient } from '@openkit/core-client';
import { allocateEntityId, PROTOCOL_VERSION } from '@openkit/protocol';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { useWorkspaceStore } from '../workspace-store';
import { KnowledgeScreen } from './KnowledgeScreen';
import { knowledgeNotebookPageFixture } from './knowledge-test-fixtures';

const WORKSPACE_ID = allocateEntityId('ws');
const KNOWLEDGE_BASE_ID = allocateEntityId('kb');
const OWNER_USER_ID = allocateEntityId('usr');
const ADMIN_USER_ID = allocateEntityId('usr');
const TIMESTAMP = '2026-12-25T16:00:00.000Z';
const REV_1 = '1'.repeat(64);
const REV_2 = '2'.repeat(64);
const REV_3 = '3'.repeat(64);
const REV_4 = '4'.repeat(64);
const CONFIRM_DIGEST = `sha256:${'a'.repeat(64)}`;
const QUOTED_NOTICE = 'Conversations that quoted this page keep the quoted text.';

interface MaskState {
  readonly suppressionId: string;
  readonly knowledgeBaseId: string;
  readonly pageId: string;
  readonly lastRevision: string;
  readonly actorId: string;
  readonly requestId: string;
  readonly reason: string;
  readonly createdAt: string;
  readonly liftedAt: string | null;
  readonly liftedBy: string | null;
  readonly liftedRequestId: string | null;
}

const queryClients: QueryClient[] = [];

afterEach(() => {
  for (const client of queryClients.splice(0)) client.clear();
  useWorkspaceStore.setState({ currentWorkspaceId: null, selectionUserKey: null });
});

function renderScreen(options: {
  readonly isAdmin: boolean;
  readonly initialMasks?: MaskState[];
  readonly failFirstRestore?: boolean;
}) {
  const user = userEvent.setup();
  let notebookRevision = REV_1;
  let pages = [
    knowledgeNotebookPageFixture({
      id: 'lessons/secret-note',
      title: 'Secret note',
      body: 'Contains restricted text that must be masked.',
      workspaceId: WORKSPACE_ID,
      timestamp: TIMESTAMP,
      contentDigest: `sha256:${'b'.repeat(64)}`,
    }),
  ];
  let masks: MaskState[] = [...(options.initialMasks ?? [])];
  const maskCalls: unknown[] = [];
  const unmaskCalls: unknown[] = [];
  const restoreCalls: unknown[] = [];
  let restoreAttempts = 0;

  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path === '/api/meta') {
      return Response.json({
        protocolVersion: PROTOCOL_VERSION,
        capabilities: [],
        eventFamilies: [],
      });
    }
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    const requestId = new Headers(init?.headers).get('x-openkit-request-id') ?? undefined;
    switch (path) {
      case operationHttpPath('workspace.list'):
        return Response.json({
          items: [
            {
              workspace: {
                id: WORKSPACE_ID,
                name: 'Alpha Workspace',
                kind: 'general',
                status: 'active',
                counts: { threadCount: 0, artifactCount: 0, knowledgeEntryCount: pages.length },
                createdAt: TIMESTAMP,
                updatedAt: TIMESTAMP,
              },
              membershipStatus: 'active',
              accessCause: 'membership',
              isOwner: true,
              membershipRevision: 1,
              ownerUserId: OWNER_USER_ID,
              registryRevision: 1,
            },
          ],
        });
      case operationHttpPath('knowledge.notebook.list'):
        return Response.json({
          knowledgeBaseId: KNOWLEDGE_BASE_ID,
          notebookRevision,
          pages,
        });
      case operationHttpPath('knowledge.indexes'):
        return Response.json({
          linkGraph: { schemaVersion: 1, workspaceId: WORKSPACE_ID, rebuiltAt: null, edges: [] },
          validation: { schemaVersion: 1, workspaceId: WORKSPACE_ID, rebuiltAt: null, records: [] },
          sourceReferences: {
            schemaVersion: 1,
            workspaceId: WORKSPACE_ID,
            rebuiltAt: null,
            references: [],
          },
        });
      case operationHttpPath('knowledge.source.list'):
      case operationHttpPath('attention.list'):
        return Response.json({ items: [] });
      case operationHttpPath('knowledge.notebook.masks'):
        if (!options.isAdmin) {
          return Response.json(
            {
              protocolVersion: PROTOCOL_VERSION,
              code: 'workspace_access_denied',
              message: 'Access denied.',
            },
            { status: 403 }
          );
        }
        return Response.json({
          workspaceId: WORKSPACE_ID,
          masks: masks.filter((entry) => entry.liftedAt === null),
          nextCursor: null,
        });
      case operationHttpPath('knowledge.notebook.mask'):
        maskCalls.push({ ...body, requestId });
        if (!body.confirmationDigest) {
          return Response.json(
            {
              protocolVersion: PROTOCOL_VERSION,
              code: 'cascade_confirmation_required',
              message:
                'This also affects other work or pages. Look at what is affected and confirm.',
              details: {
                action: 'knowledge.notebook.mask',
                affected: {
                  citingPageIds: ['lessons/summary'],
                  overviewEntriesRemoved: 1,
                  logEntriesRemoved: 2,
                },
                notice: QUOTED_NOTICE,
                confirmationDigest: CONFIRM_DIGEST,
              },
            },
            { status: 409 }
          );
        }
        expect(body.confirmationDigest).toBe(CONFIRM_DIGEST);
        pages = pages.filter((entry) => entry.id !== body.pageId);
        notebookRevision = REV_2;
        {
          const createdMask: MaskState = {
            suppressionId: allocateEntityId('ksup'),
            knowledgeBaseId: KNOWLEDGE_BASE_ID,
            pageId: body.pageId,
            lastRevision: REV_1,
            actorId: ADMIN_USER_ID,
            requestId: requestId ?? '00000000-0000-4000-8000-000000000001',
            reason: body.reason,
            createdAt: TIMESTAMP,
            liftedAt: null,
            liftedBy: null,
            liftedRequestId: null,
          };
          masks = [...masks, createdMask];
          return Response.json({
            workspaceId: WORKSPACE_ID,
            notebookRevision,
            mask: createdMask,
          });
        }
      case operationHttpPath('knowledge.notebook.unmask'):
        unmaskCalls.push({ ...body, requestId });
        {
          const liftedRecords: MaskState[] = [];
          masks = masks.map((entry) => {
            if (!(body.pageIds as string[]).includes(entry.pageId)) return entry;
            const updated: MaskState = {
              ...entry,
              liftedAt: TIMESTAMP,
              liftedBy: ADMIN_USER_ID,
              liftedRequestId: requestId ?? '00000000-0000-4000-8000-000000000002',
            };
            liftedRecords.push(updated);
            return updated;
          });
          return Response.json({
            workspaceId: WORKSPACE_ID,
            lifted: liftedRecords,
          });
        }
      case operationHttpPath('knowledge.notebook.restore'):
        restoreAttempts++;
        restoreCalls.push({ ...body, requestId });
        if (options.failFirstRestore && restoreAttempts === 1) {
          return Response.json(
            { protocolVersion: PROTOCOL_VERSION, code: 'conflict', message: 'Restore failed.' },
            { status: 409 }
          );
        }
        notebookRevision = notebookRevision === REV_1 ? REV_3 : REV_4;
        return Response.json({
          outcome: 'published',
          ownerScope: { kind: 'workspace', workspaceId: WORKSPACE_ID },
          baseRevision: body.baseRevision,
          notebookRevision,
          changedPageIds: body.pageIds,
          receiptRef: {
            operation: 'knowledge.notebook.restore',
            requestId: requestId ?? '00000000-0000-4000-8000-000000000003',
            ownerScope: { kind: 'workspace', workspaceId: WORKSPACE_ID },
          },
        });
      default:
        throw new Error(`Unexpected HTTP request: ${path}`);
    }
  });

  const client = createCoreClient({ baseUrl: 'http://openkit.invalid', fetch });
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  queryClients.push(queryClient);
  useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE_ID, selectionUserKey: null });
  render(
    <QueryClientProvider client={queryClient}>
      <CoreClientProvider client={client}>
        <MemoryRouter initialEntries={['/knowledge']}>
          <KnowledgeScreen />
        </MemoryRouter>
      </CoreClientProvider>
    </QueryClientProvider>
  );

  return { user, maskCalls, unmaskCalls, restoreCalls };
}

describe('Knowledge masking and unmask-and-restore Web UI', () => {
  it('hides mask controls and active masks without alerting when the caller lacks mask access', async () => {
    renderScreen({ isAdmin: false });
    expect(await screen.findByText('Secret note')).toBeVisible();
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Mask Secret note' })).toBeNull();
    });
    expect(screen.queryByRole('region', { name: 'Masked pages' })).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows impact and quoted-text notice before confirming a mask, then displays metadata only', async () => {
    const { user, maskCalls } = renderScreen({ isAdmin: true });
    const maskButton = await screen.findByRole('button', { name: 'Mask Secret note' });
    await user.click(maskButton);

    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Reason'), 'Accidental customer export');
    await user.click(within(dialog).getByRole('button', { name: 'Review mask impact' }));

    expect(
      await within(dialog).findByText('Pages citing this page: lessons/summary')
    ).toBeVisible();
    expect(
      within(dialog).getByText('Overview entries removed: 1. Log entries removed: 2.')
    ).toBeVisible();
    expect(within(dialog).getByText(QUOTED_NOTICE)).toBeVisible();

    await user.click(within(dialog).getByRole('button', { name: 'Confirm mask' }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect(maskCalls).toHaveLength(2);
    expect(maskCalls[0]).toMatchObject({
      workspaceId: WORKSPACE_ID,
      pageId: 'lessons/secret-note',
      baseRevision: REV_1,
      reason: 'Accidental customer export',
    });
    expect(maskCalls[0]).not.toHaveProperty('confirmationDigest');
    expect(maskCalls[1]).toMatchObject({
      workspaceId: WORKSPACE_ID,
      pageId: 'lessons/secret-note',
      baseRevision: REV_1,
      reason: 'Accidental customer export',
      confirmationDigest: CONFIRM_DIGEST,
    });

    const panel = await screen.findByRole('region', { name: 'Masked pages' });
    expect(within(panel).getByText('lessons/secret-note')).toBeVisible();
    expect(within(panel).getByText('Accidental customer export')).toBeVisible();
    expect(within(panel).queryByText(/Contains restricted text/)).toBeNull();
  });

  it('supports bulk unmasking and one-button unmask-and-restore across distinct revisions with retry on restore failure', async () => {
    const initialMasks: MaskState[] = [
      {
        suppressionId: allocateEntityId('ksup'),
        knowledgeBaseId: KNOWLEDGE_BASE_ID,
        pageId: 'lessons/alpha',
        lastRevision: REV_1,
        actorId: ADMIN_USER_ID,
        requestId: '00000000-0000-4000-8000-000000000011',
        reason: 'Masked at restore',
        createdAt: TIMESTAMP,
        liftedAt: null,
        liftedBy: null,
        liftedRequestId: null,
      },
      {
        suppressionId: allocateEntityId('ksup'),
        knowledgeBaseId: KNOWLEDGE_BASE_ID,
        pageId: 'lessons/beta',
        lastRevision: REV_2,
        actorId: ADMIN_USER_ID,
        requestId: '00000000-0000-4000-8000-000000000012',
        reason: 'Masked at restore',
        createdAt: TIMESTAMP,
        liftedAt: null,
        liftedBy: null,
        liftedRequestId: null,
      },
    ];
    const { user, unmaskCalls, restoreCalls } = renderScreen({
      isAdmin: true,
      initialMasks,
      failFirstRestore: true,
    });

    const panel = await screen.findByRole('region', { name: 'Masked pages' });
    await user.click(within(panel).getByRole('button', { name: 'Select all' }));
    await user.click(within(panel).getByRole('button', { name: 'Unmask and restore' }));

    const alert = await within(panel).findByRole('alert');
    expect(alert).toHaveTextContent(/Masks were lifted, but restoring the pages failed/i);
    expect(unmaskCalls).toHaveLength(1);
    expect(unmaskCalls[0]).toMatchObject({
      workspaceId: WORKSPACE_ID,
      pageIds: ['lessons/alpha', 'lessons/beta'],
    });
    expect(restoreCalls).toHaveLength(1);

    await user.click(within(panel).getByRole('button', { name: 'Retry restore' }));

    expect(await within(panel).findByText('Unmasked and restored 2 pages.')).toBeVisible();
    // Unmask was NOT called a second time; restore retried group 1 then chained baseRevision into group 2.
    expect(unmaskCalls).toHaveLength(1);
    expect(restoreCalls).toHaveLength(3);
    expect(restoreCalls[1]).toMatchObject({
      workspaceId: WORKSPACE_ID,
      baseRevision: REV_1,
      fromRevision: REV_1,
      pageIds: ['lessons/alpha'],
    });
    expect(restoreCalls[2]).toMatchObject({
      workspaceId: WORKSPACE_ID,
      baseRevision: REV_3,
      fromRevision: REV_2,
      pageIds: ['lessons/beta'],
    });
  });

  it('unmasks selected pages without restoring when Unmask selected is chosen', async () => {
    const initialMasks: MaskState[] = [
      {
        suppressionId: allocateEntityId('ksup'),
        knowledgeBaseId: KNOWLEDGE_BASE_ID,
        pageId: 'lessons/gamma',
        lastRevision: REV_1,
        actorId: ADMIN_USER_ID,
        requestId: '00000000-0000-4000-8000-000000000013',
        reason: 'Policy check',
        createdAt: TIMESTAMP,
        liftedAt: null,
        liftedBy: null,
        liftedRequestId: null,
      },
    ];
    const { user, unmaskCalls, restoreCalls } = renderScreen({ isAdmin: true, initialMasks });
    const panel = await screen.findByRole('region', { name: 'Masked pages' });
    await user.click(within(panel).getByRole('button', { name: 'Select all' }));
    await user.click(within(panel).getByRole('button', { name: 'Unmask selected' }));

    expect(await within(panel).findByText('Unmasked 1 page.')).toBeVisible();
    expect(unmaskCalls).toHaveLength(1);
    expect(restoreCalls).toHaveLength(0);
  });
});
