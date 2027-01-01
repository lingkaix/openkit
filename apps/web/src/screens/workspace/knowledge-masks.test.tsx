import { operationHttpPath } from '@openkit/app-api-schemas';
import { createCoreClient } from '@openkit/core-client';
import { allocateEntityId, PROTOCOL_VERSION } from '@openkit/protocol';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { renderForm } from '../../test/form-check';
import { knowledgeNotebookPageFixture } from '../../test/knowledge-fixtures';
import {
  leaveChange,
  lookAgain,
  repeatChange,
  repeatLabel,
  unknownOutcome,
} from '../../test/sent-change';
import { useWorkspaceStore } from '../workspace-store';
import { KnowledgeScreen } from './KnowledgeScreen';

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
  readonly loseMask?: boolean;
  readonly masksErrorStatus?: number;
  readonly masksPageSize?: number;
  readonly initialMasks?: MaskState[];
  readonly failFirstRestore?: 'conflict' | 'lost-after-commit' | 'conflict-already-present';
  readonly failFirstUnmask?: boolean;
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
  let masksRequests = 0;
  const maskCalls: Array<Record<string, unknown>> = [];
  const unmaskCalls: Array<Record<string, unknown>> = [];
  const restoreCalls: Array<Record<string, unknown>> = [];
  const appliedRestoreReceipts = new Map<
    string,
    { readonly baseRevision: string; readonly notebookRevision: string; readonly pageIds: string[] }
  >();
  let restoreAttempts = 0;
  let unmaskAttempts = 0;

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
      case operationHttpPath('knowledge.notebook.masks'): {
        masksRequests++;
        if (options.masksErrorStatus && masksRequests === 1) {
          return Response.json(
            {
              protocolVersion: PROTOCOL_VERSION,
              code: 'internal_error',
              message: 'Temporary storage failure.',
            },
            { status: options.masksErrorStatus }
          );
        }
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
        const allMasks = body.includeLifted
          ? masks
          : masks.filter((entry) => entry.liftedAt === null);
        if (options.masksPageSize) {
          const offset = body.cursor ? Number(body.cursor) : 0;
          const slice = allMasks.slice(offset, offset + options.masksPageSize);
          const nextOffset = offset + slice.length;
          return Response.json({
            workspaceId: WORKSPACE_ID,
            masks: slice,
            nextCursor: nextOffset < allMasks.length ? String(nextOffset) : null,
          });
        }
        return Response.json({
          workspaceId: WORKSPACE_ID,
          masks: allMasks,
          nextCursor: null,
        });
      }
      case operationHttpPath('knowledge.notebook.mask'):
        maskCalls.push({ ...body, requestId });
        if (options.loseMask && maskCalls.length === 1) throw new TypeError('Response lost');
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
        unmaskAttempts++;
        unmaskCalls.push({ ...body, requestId });
        {
          const liftedRecords: MaskState[] = [];
          masks = masks.map((entry) => {
            if (!(body.pageIds as string[]).includes(entry.pageId)) return entry;
            const updated: MaskState = {
              ...entry,
              liftedAt: entry.liftedAt ?? TIMESTAMP,
              liftedBy: entry.liftedBy ?? ADMIN_USER_ID,
              liftedRequestId:
                entry.liftedRequestId ?? requestId ?? '00000000-0000-4000-8000-000000000002',
            };
            liftedRecords.push(updated);
            return updated;
          });
          if (options.failFirstUnmask && unmaskAttempts === 1) {
            throw new TypeError('Network answer lost.');
          }
          return Response.json({
            workspaceId: WORKSPACE_ID,
            lifted: liftedRecords,
          });
        }
      case operationHttpPath('knowledge.notebook.restore'):
        restoreAttempts++;
        restoreCalls.push({ ...body, requestId });
        if (requestId && appliedRestoreReceipts.has(requestId)) {
          const receipt = appliedRestoreReceipts.get(requestId)!;
          return Response.json({
            outcome: 'published',
            ownerScope: { kind: 'workspace', workspaceId: WORKSPACE_ID },
            baseRevision: receipt.baseRevision,
            notebookRevision: receipt.notebookRevision,
            changedPageIds: receipt.pageIds,
            receiptRef: {
              operation: 'knowledge.notebook.restore',
              requestId,
              ownerScope: { kind: 'workspace', workspaceId: WORKSPACE_ID },
            },
          });
        }
        if (options.failFirstRestore === 'lost-after-commit' && restoreAttempts === 1) {
          notebookRevision = REV_3;
          for (const pageId of body.pageIds as string[]) {
            if (!pages.some((entry) => entry.id === pageId)) {
              pages = [
                ...pages,
                knowledgeNotebookPageFixture({
                  id: pageId,
                  title: `Restored ${pageId}`,
                  body: `Restored body for ${pageId}`,
                  workspaceId: WORKSPACE_ID,
                  timestamp: TIMESTAMP,
                  contentDigest: `sha256:${'c'.repeat(64)}`,
                }),
              ];
            }
          }
          if (requestId) {
            appliedRestoreReceipts.set(requestId, {
              baseRevision: body.baseRevision,
              notebookRevision,
              pageIds: body.pageIds,
            });
          }
          throw new TypeError('Response lost after commit.');
        }
        if (options.failFirstRestore === 'conflict-already-present' && restoreAttempts === 1) {
          notebookRevision = REV_3;
          for (const pageId of body.pageIds as string[]) {
            if (!pages.some((entry) => entry.id === pageId)) {
              pages = [
                ...pages,
                knowledgeNotebookPageFixture({
                  id: pageId,
                  title: `Restored ${pageId}`,
                  body: `Already back ${pageId}`,
                  workspaceId: WORKSPACE_ID,
                  timestamp: TIMESTAMP,
                  contentDigest: `sha256:${'d'.repeat(64)}`,
                }),
              ];
            }
          }
          return Response.json(
            {
              protocolVersion: PROTOCOL_VERSION,
              code: 'conflict',
              message: 'Page already changed.',
            },
            { status: 409 }
          );
        }
        if (body.baseRevision !== notebookRevision) {
          return Response.json(
            {
              protocolVersion: PROTOCOL_VERSION,
              code: 'conflict',
              message: 'Notebook base revision is out of date.',
            },
            { status: 409 }
          );
        }
        if (options.failFirstRestore === 'conflict' && restoreAttempts === 1) {
          return Response.json(
            { protocolVersion: PROTOCOL_VERSION, code: 'conflict', message: 'Restore failed.' },
            { status: 409 }
          );
        }
        notebookRevision = notebookRevision === REV_1 ? REV_3 : REV_4;
        for (const pageId of body.pageIds as string[]) {
          if (!pages.some((entry) => entry.id === pageId)) {
            pages = [
              ...pages,
              knowledgeNotebookPageFixture({
                id: pageId,
                title: `Restored ${pageId}`,
                body: `Restored body for ${pageId}`,
                workspaceId: WORKSPACE_ID,
                timestamp: TIMESTAMP,
                contentDigest: `sha256:${'e'.repeat(64)}`,
              }),
            ];
          }
        }
        if (requestId) {
          appliedRestoreReceipts.set(requestId, {
            baseRevision: body.baseRevision,
            notebookRevision,
            pageIds: body.pageIds,
          });
        }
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
  const mounted = renderForm(
    <QueryClientProvider client={queryClient}>
      <CoreClientProvider client={client}>
        <MemoryRouter initialEntries={['/knowledge']}>
          <KnowledgeScreen />
        </MemoryRouter>
      </CoreClientProvider>
    </QueryClientProvider>
  );

  return { user, mounted, maskReads: () => masksRequests, maskCalls, unmaskCalls, restoreCalls };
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

  it('keeps the mask reason through two page visits without bypassing review', async () => {
    const { user, mounted, maskCalls } = renderScreen({ isAdmin: true, loseMask: true });
    async function open() {
      const entry = await screen.findByRole('button', { name: 'Mask Secret note' });
      await waitFor(() => expect(entry).toBeEnabled());
      await user.click(entry);
      return screen.findByLabelText('Reason');
    }
    const reason = 'Remove the duplicated entry';
    const review = () => screen.getByRole('button', { name: 'Review mask impact' });
    await user.type(await open(), reason);
    await user.click(review());
    await screen.findByText("We don't know if the mask was applied to lessons/secret-note.");
    for (const held of [true, false]) {
      mounted.remountInSameSession();
      const input = await open();
      expect(input).toHaveValue(reason);
      expect(maskCalls).toHaveLength(1);
      if (held) {
        expect(input).toBeDisabled();
        await leaveChange(user);
      } else {
        expect(input).toBeEnabled();
        await user.click(review());
      }
    }
    await screen.findByRole('button', { name: 'Confirm mask' });
    expect(maskCalls).toHaveLength(2);
    expect(maskCalls[1]).toEqual({ ...maskCalls[0], requestId: expect.any(String) });
    expect(maskCalls[1]?.requestId).not.toBe(maskCalls[0]?.requestId);
    expect(maskCalls[1]).toMatchObject({
      pageId: 'lessons/secret-note',
      reason,
      baseRevision: REV_1,
    });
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
    expect(within(panel).getByText(new RegExp(ADMIN_USER_ID))).toBeVisible();
    const maskTime = panel.querySelector('time');
    expect(maskTime).not.toBeNull();
    expect(maskTime).toHaveAttribute('dateTime', TIMESTAMP);
    expect(maskTime?.textContent).not.toBe(TIMESTAMP);
    expect(within(panel).queryByText(/Contains restricted text/)).toBeNull();
  });

  it('shows a retryable alert instead of hiding mask controls when loading masks fails with 500', async () => {
    const { user } = renderScreen({ isAdmin: true, masksErrorStatus: 500 });
    expect(await screen.findByText('Secret note')).toBeVisible();
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/Couldn't load masked pages/i);
    expect(screen.queryByRole('button', { name: 'Mask Secret note' })).toBeNull();

    await user.click(within(alert).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('button', { name: 'Mask Secret note' })).toBeVisible();
  });

  it('replays the identical restore requestId after a lost response when Core already committed', async () => {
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
      failFirstRestore: 'lost-after-commit',
    });

    const panel = await screen.findByRole('region', { name: 'Masked pages' });
    await user.click(within(panel).getByRole('button', { name: 'Select all' }));
    await user.click(within(panel).getByRole('button', { name: 'Unmask and restore' }));

    const alert = await within(panel).findByRole('alert');
    expect(alert).toHaveTextContent(unknownOutcome.pagesRestore);
    expect(unmaskCalls).toHaveLength(1);
    expect(restoreCalls).toHaveLength(1);

    await repeatChange(user, within(panel));
    expect(restoreCalls[1]).toEqual(restoreCalls[0]);

    expect(await within(panel).findByText('Unmasked and restored 2 pages.')).toBeVisible();
    // Unmask was NOT called a second time; retry replayed the exact same restore requestId and baseRevision.
    expect(unmaskCalls).toHaveLength(1);
    expect(restoreCalls).toHaveLength(3);
    expect(restoreCalls[1]).toMatchObject({
      workspaceId: WORKSPACE_ID,
      requestId: restoreCalls[0]!.requestId,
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

  it('reads present notebook state on 409 conflict during restore and treats already-present pages as done', async () => {
    const initialMasks: MaskState[] = [
      {
        suppressionId: allocateEntityId('ksup'),
        knowledgeBaseId: KNOWLEDGE_BASE_ID,
        pageId: 'lessons/alpha',
        lastRevision: REV_1,
        actorId: ADMIN_USER_ID,
        requestId: '00000000-0000-4000-8000-000000000014',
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
        requestId: '00000000-0000-4000-8000-000000000015',
        reason: 'Masked at restore',
        createdAt: TIMESTAMP,
        liftedAt: null,
        liftedBy: null,
        liftedRequestId: null,
      },
    ];
    const { user, restoreCalls } = renderScreen({
      isAdmin: true,
      initialMasks,
      failFirstRestore: 'conflict-already-present',
    });

    const panel = await screen.findByRole('region', { name: 'Masked pages' });
    await user.click(within(panel).getByRole('button', { name: 'Select all' }));
    await user.click(within(panel).getByRole('button', { name: 'Unmask and restore' }));

    expect(
      await within(panel).findByText(
        'lessons/alpha: This page is already there. Unmasked and restored 1 page.'
      )
    ).toBeVisible();
    expect(restoreCalls).toHaveLength(2);
    expect(restoreCalls[0]).toMatchObject({ pageIds: ['lessons/alpha'], baseRevision: REV_1 });
    expect(restoreCalls[1]).toMatchObject({ pageIds: ['lessons/beta'], baseRevision: REV_3 });
  });

  it('reads the lifted mask after a lost reply and holds Restore until Leave it', async () => {
    const initialMasks: MaskState[] = [
      {
        suppressionId: allocateEntityId('ksup'),
        knowledgeBaseId: KNOWLEDGE_BASE_ID,
        pageId: 'lessons/delta',
        lastRevision: REV_1,
        actorId: ADMIN_USER_ID,
        requestId: '00000000-0000-4000-8000-000000000016',
        reason: 'Policy check',
        createdAt: TIMESTAMP,
        liftedAt: null,
        liftedBy: null,
        liftedRequestId: null,
      },
    ];
    const { user, unmaskCalls, maskReads } = renderScreen({
      isAdmin: true,
      initialMasks,
      failFirstUnmask: true,
    });

    const panel = await screen.findByRole('region', { name: 'Masked pages' });
    await user.click(within(panel).getByRole('button', { name: 'Select all' }));
    await user.click(within(panel).getByRole('button', { name: 'Unmask selected' }));

    const alert = await within(panel).findByRole('alert');
    expect(unmaskCalls).toHaveLength(1);
    expect(alert).toHaveTextContent(unknownOutcome.masksLift);
    expect(within(panel).queryByRole('button', { name: repeatLabel })).toBeNull();
    const before = maskReads();
    await lookAgain(user, within(panel));
    await waitFor(() => expect(maskReads()).toBeGreaterThan(before));
    const restore = { name: 'Restore lessons/delta' };
    expect(await within(panel).findByRole('button', restore)).toBeDisabled();
    await leaveChange(user, within(panel));
    expect(within(panel).getByRole('button', restore)).toBeEnabled();
    expect(unmaskCalls).toHaveLength(1);
  });

  it('explains unmask-without-restore before and after clicking, and keeps lifted absent pages restorable', async () => {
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
    expect(
      within(panel).getByText(
        /Unmask selected lifts the mask without putting the page back in the notebook/i
      )
    ).toBeVisible();
    await user.click(within(panel).getByRole('button', { name: 'Select all' }));
    await user.click(within(panel).getByRole('button', { name: 'Unmask selected' }));

    expect(
      await within(panel).findByText(/Unmasked 1 page\. Restore it below or from Notebook history/i)
    ).toBeVisible();
    expect(unmaskCalls).toHaveLength(1);
    expect(restoreCalls).toHaveLength(0);

    // Lifted page not yet in the notebook stays available to restore directly.
    const restoreButton = await within(panel).findByRole('button', {
      name: 'Restore lessons/gamma',
    });
    await user.click(restoreButton);
    expect(await within(panel).findByText('Restored lessons/gamma.')).toBeVisible();
    expect(restoreCalls).toHaveLength(1);
    expect(restoreCalls[0]).toMatchObject({
      workspaceId: WORKSPACE_ID,
      baseRevision: REV_1,
      fromRevision: REV_1,
      pageIds: ['lessons/gamma'],
    });
  });

  it('follows nextCursor across mask pages so active and restorable masks on later pages stay visible', async () => {
    const initialMasks: MaskState[] = [
      {
        suppressionId: allocateEntityId('ksup'),
        knowledgeBaseId: KNOWLEDGE_BASE_ID,
        pageId: 'lessons/old-lifted-1',
        lastRevision: REV_1,
        actorId: ADMIN_USER_ID,
        requestId: '00000000-0000-4000-8000-000000000021',
        reason: 'Old lifted 1',
        createdAt: TIMESTAMP,
        liftedAt: TIMESTAMP,
        liftedBy: ADMIN_USER_ID,
        liftedRequestId: '00000000-0000-4000-8000-000000000022',
      },
      {
        suppressionId: allocateEntityId('ksup'),
        knowledgeBaseId: KNOWLEDGE_BASE_ID,
        pageId: 'lessons/old-lifted-2',
        lastRevision: REV_1,
        actorId: ADMIN_USER_ID,
        requestId: '00000000-0000-4000-8000-000000000023',
        reason: 'Old lifted 2',
        createdAt: TIMESTAMP,
        liftedAt: TIMESTAMP,
        liftedBy: ADMIN_USER_ID,
        liftedRequestId: '00000000-0000-4000-8000-000000000024',
      },
      {
        suppressionId: allocateEntityId('ksup'),
        knowledgeBaseId: KNOWLEDGE_BASE_ID,
        pageId: 'lessons/latest-active',
        lastRevision: REV_2,
        actorId: ADMIN_USER_ID,
        requestId: '00000000-0000-4000-8000-000000000025',
        reason: 'Active mask on last page',
        createdAt: TIMESTAMP,
        liftedAt: null,
        liftedBy: null,
        liftedRequestId: null,
      },
    ];
    renderScreen({ isAdmin: true, initialMasks, masksPageSize: 2 });

    const panel = await screen.findByRole('region', { name: 'Masked pages' });
    expect(await within(panel).findByText('lessons/latest-active')).toBeVisible();
    expect(within(panel).getByText('Active mask on last page')).toBeVisible();
    expect(within(panel).getByText(/Unmasked \(not in notebook\)/i)).toBeVisible();
    expect(
      within(panel).getByText(/Restore brings back the text from before the mask/i)
    ).toBeVisible();
    expect(within(panel).queryByText(/Recently unmasked/i)).toBeNull();
  });
});
