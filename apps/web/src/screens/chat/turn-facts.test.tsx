import type { CoreClient } from '@openkit/core-client';
import { allocateEntityId } from '@openkit/protocol';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { configRead, REV_1 } from '../settings/__fixtures__/provider-test-support';
import { Inspector } from './timeline/Inspector';

async function details(facts: object, status = 'completed', enabled = false) {
  const workspaceId = allocateEntityId('ws');
  const threadId = allocateEntityId('th');
  const turnId = allocateEntityId('tu');
  const read = vi.fn().mockResolvedValue({
    id: turnId,
    owner: { kind: 'workspace', workspaceId },
    threadId,
    status,
    agentId: 'maps',
    ...facts,
  });
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const client = {
    core: { meta: async () => ({}) },
    operations: {
      'turn.read': read,
      'sync.turn-changes': async () => ({ status: 'unavailable', unavailableCause: null }),
      'catalog.read': async () => ({
        mcp: [
          {
            id: 'atlas',
            displayName: 'Map service',
            enabled,
            usedByAgents: enabled ? [] : undefined,
          },
        ],
      }),
      'catalog.shared-mcp-list': async () => ({ items: [] }),
      'config.read': async () =>
        configRead(
          {
            scopeKind: 'workspace',
            ownerId: workspaceId,
            kind: 'workspace.settings',
            instanceId: 'default',
          },
          REV_1,
          { schemaVersion: 2, defaultAgentId: 'writer', agents: [] }
        ),
      'workspace.resources': async () => ({
        agents: [
          { id: 'maps', name: 'Mapper' },
          { id: 'writer', name: 'Writer' },
        ],
      }),
    },
  } as unknown as CoreClient;
  render(
    <QueryClientProvider client={cache}>
      <CoreClientProvider client={client}>
        <MemoryRouter>
          <Inspector
            workspaceId={workspaceId}
            threadId={threadId}
            turnId={turnId}
            actorName="Mapper"
            items={[]}
            onClose={vi.fn()}
          />
        </MemoryRouter>
      </CoreClientProvider>
    </QueryClientProvider>
  );
  await waitFor(() => expect(read.mock.calls[0]?.[0]).toEqual({ workspaceId, threadId, turnId }));
  await waitFor(() => expect(cache.isFetching()).toBe(0));
  return workspaceId;
}

it('opens the submitted version and points to the existing changes for this run', async () => {
  const artifactId = allocateEntityId('ar');
  const workspaceId = await details({
    deliveredFiles: {
      submitted: [{ artifactId, artifactVersion: 3, title: 'Map draft' }],
      changedByTurn: { status: 'changed', count: 2 },
    },
  });
  expect(await screen.findByRole('link', { name: 'Map draft' })).toHaveAttribute(
    'href',
    `/artifacts?workspaceId=${workspaceId}&artifact=${artifactId}&version=3`
  );
  await userEvent.click(screen.getByRole('link', { name: /This run changed 2 files/ }));
  expect(document.activeElement).toContainElement(
    screen.getByRole('region', { name: 'Changed files' })
  );
});

it.each(['none', 'unchanged'])(
  'reports no recorded delivery only for a completed run with visible empty submissions (%s)',
  async (status) => {
    await details({ deliveredFiles: { submitted: [], changedByTurn: { status, count: 0 } } });
    expect(await screen.findByText('No delivery was recorded for this run.')).toBeVisible();
  }
);

it.each(['completed', 'failed', 'interrupted'])(
  'does not infer missing files for %s',
  async (status) => {
    await details(
      {
        deliveredFiles: {
          ...(status === 'completed' ? {} : { submitted: [] }),
          changedByTurn: { status: 'none', count: null },
        },
      },
      status
    );
    expect(screen.queryByText(/No delivery|Files delivered/)).toBeNull();
  }
);

it('keeps unknown changes distinct from visible empty submissions', async () => {
  await details({
    deliveredFiles: { submitted: [], changedByTurn: { status: 'unavailable', count: null } },
  });
  expect(await screen.findByText("We can't tell which files this run changed.")).toBeVisible();
  expect(screen.queryByText(/No delivery/)).toBeNull();
});

it('only offers the Agent of this run even when another Agent is the default', async () => {
  await details({ toolServersNotSupplied: ['atlas'] }, 'completed', true);
  expect(
    await screen.findByRole('button', { name: 'Add it to Mapper for everyone here' })
  ).toBeEnabled();
  expect(screen.queryByRole('button', { name: /Writer/ })).toBeNull();
});

it('rejects deliveries from a different conversation', async () => {
  await details({
    threadId: allocateEntityId('th'),
    deliveredFiles: {
      submitted: [
        { artifactId: allocateEntityId('ar'), artifactVersion: 1, title: 'Other report' },
      ],
      changedByTurn: { status: 'none', count: null },
    },
  });
  expect(await screen.findByText("Couldn't read the details of this run.")).toBeVisible();
  expect(screen.queryByText('Other report')).toBeNull();
});

it('keeps past availability distinct from a server that is now off', async () => {
  await details({ toolServersNotSupplied: ['atlas'] });
  expect(
    await screen.findByText(
      'Map service was on in this Workspace when this run started, but Mapper did not have it.'
    )
  ).toBeVisible();
  expect(screen.getByText(/Switch it on first/)).toBeVisible();
  expect(screen.queryByRole('button', { name: /Add it/ })).toBeNull();
});
