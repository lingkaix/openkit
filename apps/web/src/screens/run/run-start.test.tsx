import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { RunStartScreen } from './RunStartScreen';

const digest = (letter: string) => `sha256:${letter.repeat(64)}`;

const START = {
  snapshotId: 'aepsnap_first',
  workspaceId: 'ws_1',
  threadId: 'th_1',
  turnId: 'tu_1',
  launchId: 'launch_1',
  agentId: 'agent_pi',
  packageId: 'aepkg_1',
  runtimeKind: 'pi',
  backendKind: 'openshell',
  contentDigest: digest('d'),
  createdAt: '2026-12-20T08:00:00.000Z',
  snapshot: {
    agent: { displayName: 'Pi Agent', runtimeVersion: '0.9.1' },
    runtime: {
      image: { kind: 'reference', ref: 'registry.test/worker:one' },
      environment: { imageDigest: digest('a'), values: { LANG: 'unpublished-value' } },
      command: { argv: ['unpublished-command'] },
    },
    supply: {
      skills: [
        {
          id: 'admissions',
          integrity: { sha256: digest('b') },
          selectionSource: 'pin',
          target: '/unpublished/path',
        },
      ],
    },
  },
};

function open(list: ReturnType<typeof vi.fn>) {
  const client = {
    operations: {
      'environment.snapshot-list': list,
      'conversation.navigation': vi.fn().mockResolvedValue({
        items: [{ thread: { id: 'th_1', name: 'Launch notes' }, activity: 'task' }],
      }),
      'turn.read': vi.fn().mockResolvedValue({ startedAt: null }),
    },
  } as unknown as CoreClient;
  render(
    <MemoryRouter initialEntries={['/w/ws_1/t/th_1/runs/tu_1/environment']}>
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <CoreClientProvider client={client}>
          <RunStartScreen />
        </CoreClientProvider>
      </QueryClientProvider>
    </MemoryRouter>
  );
}

const startCalled = async (name: string) => within(await screen.findByRole('region', { name }));

it('shows each start of the run with its own facts, and leads back to the run', async () => {
  const second = {
    ...START,
    snapshotId: 'aepsnap_second',
    createdAt: '2026-12-20T09:00:00.000Z',
    snapshot: {
      ...START.snapshot,
      runtime: { image: { kind: 'build', input: { digest: digest('c') } } },
      supply: { skills: [] },
    },
  };
  const list = vi.fn().mockResolvedValue({ items: [START, second] });
  open(list);

  const first = await startCalled('Start 1 of 2');
  for (const text of ['Pi Agent', '0.9.1', 'registry.test/worker:one', digest('a')]) {
    expect(first.getByText(text)).toBeInTheDocument();
  }
  expect(first.getByText('admissions')).toBeInTheDocument();
  expect(first.getByText('Pinned in the Workspace')).toBeInTheDocument();
  const last = await startCalled('Start 2 of 2');
  expect(last.getByText(`Built from the Dockerfile ${digest('c')}`)).toBeInTheDocument();
  expect(last.getByText('None')).toBeInTheDocument();
  expect(document.body.textContent).not.toContain('unpublished');

  expect(await screen.findByRole('link', { name: 'From: Launch notes' })).toHaveAttribute(
    'href',
    '/w/ws_1/t/th_1?turn=tu_1&turnId=tu_1'
  );
  expect(list).toHaveBeenCalledWith({ workspaceId: 'ws_1', turnId: 'tu_1' });
});

it('opens a record that does not hold every fact, and says which are missing', async () => {
  open(vi.fn().mockResolvedValue({ items: [{ ...START, snapshot: {} }] }));

  const start = await startCalled('Start');
  expect(start.getByText('agent_pi')).toBeInTheDocument();
  // Runtime version, image, image digest and Skills.
  expect(start.getAllByText('Not recorded')).toHaveLength(4);
});

it('gives one same answer for a run without a record, of another Thread, or that is refused', async () => {
  const refusal = new ApiCallError(403, 'Workspace access denied.');
  for (const list of [
    vi.fn().mockResolvedValue({ items: [] }),
    vi.fn().mockResolvedValue({ items: [{ ...START, threadId: 'th_2' }] }),
    vi.fn().mockRejectedValue(refusal),
  ]) {
    document.body.replaceChildren();
    open(list);
    expect(await screen.findByText('Nothing to show for this run')).toBeInTheDocument();
    expect(screen.queryByRole('region')).not.toBeInTheDocument();
  }
});

it('says that a record could not be read, and reads it again on request', async () => {
  const list = vi
    .fn()
    .mockRejectedValueOnce(new ApiCallError(404, 'The retained record could not be read.'))
    .mockResolvedValue({ items: [START] });
  open(list);

  expect(await screen.findByText("Couldn't read what was recorded for this run.")).toBeVisible();
  expect(screen.queryByText('Nothing to show for this run')).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: /try again|retry/i }));
  expect((await startCalled('Start')).getByText('Pi Agent')).toBeInTheDocument();
});
