import { createCoreClient } from '@openkit/core-client';
import { allocateEntityId } from '@openkit/protocol';
import {
  LIGHT_APP_CAPABILITIES,
  LIGHT_APP_KERNEL_FORMAT_VERSION,
  LightAppSchemaInputSchema,
} from '@openkit/protocol/retained';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { coreFailure } from '../../test/operation-failure';
import { LightAppDefinitions } from './LightAppDefinitions';

vi.mock('../../app/core-client', async (original) => ({
  ...(await original<typeof import('../../app/core-client')>()),
  useConnection: () => ({ checking: false, failed: false }),
}));

const workspaceId = allocateEntityId('ws');
const listSet = {
  expectedRevision: `sha256:${'7'.repeat(64)}`,
  targetGeneration: `sha256:${'f'.repeat(64)}`,
  dependencies: [],
};
const detailSet = { ...listSet, expectedRevision: `sha256:${'d'.repeat(64)}` };
const digest = `sha256:${'a'.repeat(64)}`;
const earlier = `sha256:${'b'.repeat(64)}`;
const appId = '1c88387c-6540-4502-a9db-a68d910b8761';
const snapshotId = '2c88387c-6540-4502-a9db-a68d910b8761';
const definition = LightAppSchemaInputSchema.parse({
  format: 'openkit.light-app',
  schemaVersion: 1,
  title: 'Notes',
  purpose: 'Keep notes',
  collections: [
    {
      name: 'notes',
      type: 'base',
      description: '',
      indexes: [],
      fields: [{ name: 'note', type: 'text', required: true, description: '' }],
    },
  ],
});
const entry = {
  id: 'notes',
  displayName: 'Notes',
  availability: 'available' as const,
  currentDigest: digest,
};
const version = {
  entryId: 'notes',
  digest,
  parentDigest: earlier,
  producer: { id: 'author', kind: 'user' as const },
  createdAt: '2026-10-17T00:00:00Z',
  definitionJson: JSON.stringify(definition),
};

/** Uses the real typed client methods as the mock boundary; no alternate API shape is introduced. */
function fixture(id = 'notes') {
  const client = createCoreClient({ baseUrl: 'http://unused.invalid' });
  const operations = client.operations;
  vi.spyOn(operations, 'catalog.light-app-list').mockResolvedValue({
    revision: 7,
    readSet: listSet,
    entries: [{ ...entry, id }],
  });
  vi.spyOn(operations, 'catalog.light-app-read').mockResolvedValue({
    revision: 7,
    readSet: detailSet,
    entry: { ...entry, id },
    versions: [
      { ...version, entryId: id },
      { ...version, entryId: id, digest: earlier, parentDigest: null },
    ],
    pin: null,
  });
  vi.spyOn(operations, 'kernel.apps.list').mockResolvedValue({
    page: 1,
    perPage: 100,
    totalItems: 1,
    totalPages: 1,
    items: [
      {
        appId,
        title: 'Live notes',
        purpose: '',
        lifecycle: 'active',
        appRevision: 8,
        schemaRevision: 3,
        schemaDigest: digest,
        definitionVersion: digest,
        definitionSource: { entryId: 'notes', digest },
        kernelFormatVersion: LIGHT_APP_KERNEL_FORMAT_VERSION,
      },
    ],
  });
  vi.spyOn(operations, 'kernel.apps.get').mockResolvedValue({
    ...liveAppFixture(),
    schema: null,
    capabilities: {
      ...LIGHT_APP_CAPABILITIES,
      fieldTypes: [],
      filterOperators: [],
    },
  });
  vi.spyOn(operations, 'kernel.snapshots.list').mockResolvedValue({
    snapshots: [
      {
        snapshotId,
        createdAt: '2026-10-16T00:00:00Z',
        reason: 'definition-migration',
        appRevision: 5,
        schemaRevision: 2,
        definitionVersion: earlier,
        kernelFormatVersion: LIGHT_APP_KERNEL_FORMAT_VERSION,
        digest,
      },
    ],
  });
  const imported = vi
    .spyOn(operations, 'catalog.light-app-import')
    .mockResolvedValue({ revision: 8, version });
  const select = vi
    .spyOn(operations, 'catalog.light-app-select')
    .mockResolvedValue({ revision: 8 });
  const activate = vi
    .spyOn(operations, 'kernel.schema.activate')
    .mockRejectedValue(new Error('refused'));
  const restore = vi
    .spyOn(operations, 'kernel.snapshots.rollback')
    .mockRejectedValue(new Error('refused'));
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <CoreClientProvider client={client}>
        <LightAppDefinitions key={workspaceId} workspaceId={workspaceId} blocked={false} />
      </CoreClientProvider>
    </QueryClientProvider>
  );
  return { ...view, client, queryClient, imported, select, activate, restore };
}

/** Live revisions differ from the definition revision so the command precondition is observable. */
function liveAppFixture() {
  return {
    appId,
    title: 'Live notes',
    purpose: '',
    lifecycle: 'active' as const,
    appRevision: 8,
    schemaRevision: 3,
    schemaDigest: digest,
    definitionVersion: digest,
    definitionSource: { entryId: 'notes', digest },
    kernelFormatVersion: LIGHT_APP_KERNEL_FORMAT_VERSION,
  };
}

describe('Light App definitions in the Workspace Catalog', () => {
  it('keeps a definition named list separate from the catalog list', async () => {
    const { client } = fixture('list');
    const user = userEvent.setup();
    const inspect = { name: 'Inspect definition Notes' };
    await user.click(await screen.findByRole('button', inspect));
    await user.click(await screen.findByRole('button', { name: 'Choose version ' + earlier }));
    expect(await screen.findByText('Actor: user author')).toBeVisible();
    expect(screen.getByRole('button', inspect)).toBeVisible();
    expect(client.operations['catalog.light-app-read']).toHaveBeenCalledWith({
      workspaceId,
      entryId: 'list',
    });
    expect(client.operations['catalog.light-app-list']).toHaveBeenCalledWith({ workspaceId });
  });

  it('imports only on explicit submission, preserves the entered ID, and selects an earlier default without activation', async () => {
    const user = userEvent.setup();
    const { imported, select, activate } = fixture();
    const id = await screen.findByRole('textbox', { name: 'Light App catalog ID' });
    await waitFor(() => expect(id).toBeEnabled());
    expect(id).toHaveValue('');
    expect(screen.getByRole('textbox', { name: 'Light App display name' })).toHaveValue('');
    await user.type(id, 'my-notes');
    await user.type(screen.getByRole('textbox', { name: 'Light App display name' }), 'My notes');
    await user.upload(
      screen.getByLabelText('Definition JSON file'),
      new File([JSON.stringify(definition)], 'notes.json', { type: 'application/json' })
    );
    expect(imported).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Import definition' }));
    await waitFor(() =>
      expect(imported).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceId,
          entryId: 'my-notes',
          displayName: 'My notes',
          definition,
          expectedReadSet: { ...listSet },
          selectDefault: false,
        })
      )
    );
    await user.click(screen.getByRole('button', { name: 'Inspect definition Notes' }));
    await user.click(await screen.findByRole('button', { name: `Choose version ${earlier}` }));
    expect(await screen.findByText('Actor: user author')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Use as default' }));
    await waitFor(() =>
      expect(select).toHaveBeenCalledWith(
        expect.objectContaining({
          entryId: 'notes',
          digest: earlier,
          expectedCurrentDigest: digest,
          expectedReadSet: { ...detailSet },
        })
      )
    );
    expect(activate).not.toHaveBeenCalled();
  });

  it('uses the inspected version as an explicit parent for a later import with no selected default', async () => {
    const user = userEvent.setup();
    const { client, imported, select, activate } = fixture();
    vi.mocked(client.operations['catalog.light-app-read']).mockResolvedValue({
      revision: 7,
      readSet: detailSet,
      entry: { ...entry, currentDigest: null },
      versions: [version, { ...version, digest: earlier, parentDigest: null }],
      pin: null,
    });
    await user.click(await screen.findByRole('button', { name: 'Inspect definition Notes' }));
    await user.click(await screen.findByRole('button', { name: `Choose version ${earlier}` }));
    expect(screen.getByText(/Default: None/)).toBeInTheDocument();
    await user.type(screen.getByRole('textbox', { name: 'Light App catalog ID' }), 'notes');
    await user.type(
      screen.getByRole('textbox', { name: 'Light App display name' }),
      'Notes update'
    );
    expect(screen.getByText(`Parent version for notes: ${earlier}`)).toBeInTheDocument();
    await user.upload(
      screen.getByLabelText('Definition JSON file'),
      new File([JSON.stringify(definition)], 'update.json', { type: 'application/json' })
    );
    await user.click(screen.getByRole('button', { name: 'Import definition' }));
    await waitFor(() =>
      expect(imported).toHaveBeenCalledWith(
        expect.objectContaining({ entryId: 'notes', parentDigest: earlier, selectDefault: false })
      )
    );
    expect(select).not.toHaveBeenCalled();
    expect(activate).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: 'Light App catalog ID' })).toBeEnabled()
    );
    await user.type(screen.getByRole('textbox', { name: 'Light App catalog ID' }), 'another-notes');
    await user.type(
      screen.getByRole('textbox', { name: 'Light App display name' }),
      'Another notes'
    );
    await user.upload(
      screen.getByLabelText('Definition JSON file'),
      new File([JSON.stringify(definition)], 'another.json', { type: 'application/json' })
    );
    await user.click(screen.getByRole('button', { name: 'Import definition' }));
    await waitFor(() => expect(imported).toHaveBeenCalledTimes(2));
    expect(imported.mock.calls[1]![0]).not.toHaveProperty('parentDigest');
  });

  it('pins and creates the exact chosen definition, then applies it with the selected app revisions', async () => {
    const user = userEvent.setup();
    const { client, activate } = fixture();
    const pin = vi
      .spyOn(client.operations, 'catalog.light-app-pin')
      .mockResolvedValue({ revision: 8 });
    const instantiate = vi
      .spyOn(client.operations, 'kernel.apps.instantiate')
      .mockRejectedValue(new Error('refused'));
    await user.click(await screen.findByRole('button', { name: 'Inspect definition Notes' }));
    await user.click(await screen.findByRole('button', { name: `Choose version ${earlier}` }));
    expect(activate).not.toHaveBeenCalled();
    expect(instantiate).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Pin exact version' }));
    await waitFor(() =>
      expect(pin).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceId,
          entryId: 'notes',
          digest: earlier,
          expectedPinDigest: null,
          expectedReadSet: { ...detailSet },
        })
      )
    );
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Create Light App' })).toBeEnabled()
    );
    await user.click(screen.getByRole('button', { name: 'Create Light App' }));
    await waitFor(() =>
      expect(instantiate).toHaveBeenCalledWith(
        expect.objectContaining({ workspaceId, entryId: 'notes', digest: earlier })
      )
    );
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Inspect app Live notes' })).toBeEnabled()
    );
    await user.click(screen.getByRole('button', { name: 'Inspect app Live notes' }));
    const apply = await screen.findByRole('button', { name: 'Apply definition to this app' });
    await waitFor(() => expect(apply).toBeEnabled());
    await user.click(apply);
    await waitFor(() =>
      expect(activate).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceId,
          appId,
          entryId: 'notes',
          digest: earlier,
          expectedAppRevision: 8,
          expectedSchemaRevision: 3,
        })
      )
    );
  });

  // A-web-late-answer-D5
  it('reads the page of live apps that is shown after a Light App was created', async () => {
    const user = userEvent.setup();
    const { client } = fixture();
    const list = vi.mocked(client.operations['kernel.apps.list']);
    const first = await client.operations['kernel.apps.list']({
      workspaceId,
      page: 1,
      perPage: 100,
    });
    let created = false;
    list.mockImplementation(async ({ page }) => ({
      ...first,
      page: page ?? 1,
      totalItems: 101,
      totalPages: 2,
      items: [{ ...first.items[0]!, title: page === 2 && created ? 'New notes' : `Page ${page}` }],
    }));
    vi.spyOn(client.operations, 'kernel.apps.instantiate').mockImplementation(async () => {
      created = true;
      return {
        ...liveAppFixture(),
        schema: { ...definition, references: [], collections: [], appId, schemaRevision: 3 },
        capabilities: LIGHT_APP_CAPABILITIES,
      };
    });
    await user.click(await screen.findByRole('button', { name: 'Inspect definition Notes' }));
    await user.click(await screen.findByRole('button', { name: 'Choose version ' + earlier }));
    await user.click(await screen.findByRole('button', { name: 'Next apps' }));
    await screen.findByRole('button', { name: 'Inspect app Page 2' });
    const create = () => screen.getByRole('button', { name: 'Create Light App' });
    await waitFor(() => expect(create()).toBeEnabled());
    await user.click(create());
    expect(await screen.findByRole('button', { name: 'Inspect app New notes' })).toBeVisible();
    await waitFor(() => expect(create()).toBeEnabled());
    expect(client.operations['kernel.apps.instantiate']).toHaveBeenCalledOnce();
  });

  it('imports historical facts without applying exported selections or live data', async () => {
    const user = userEvent.setup();
    const { client, select, activate } = fixture();
    const historyImport = vi
      .spyOn(client.operations, 'catalog.light-app-history-import')
      .mockResolvedValue({ revision: 8, entry });
    const pin = vi.spyOn(client.operations, 'catalog.light-app-pin');
    const history = {
      schemaVersion: 1,
      entry,
      versions: [version, { ...version, digest: earlier, parentDigest: null }],
      pin: { entryId: 'notes', digest: earlier },
    };
    const historyFile = await screen.findByLabelText('Definition history JSON file');
    await waitFor(() => expect(historyFile).toBeEnabled());
    await user.upload(
      historyFile,
      new File([JSON.stringify(history)], 'history.json', { type: 'application/json' })
    );
    expect(historyImport).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Import definition history' }));
    await waitFor(() =>
      expect(historyImport).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceId,
          expectedReadSet: { ...listSet },
          export: history,
        })
      )
    );
    expect(select).not.toHaveBeenCalled();
    expect(pin).not.toHaveBeenCalled();
    expect(activate).not.toHaveBeenCalled();
  });

  it('keeps the import file and name after refusal and refresh, and blocks writes during a failed read', async () => {
    const user = userEvent.setup();
    const { imported, client, queryClient } = fixture();
    imported.mockRejectedValue(await coreFailure(403, 'forbidden', 'secret server detail'));
    const id = await screen.findByRole('textbox', { name: 'Light App catalog ID' });
    await waitFor(() => expect(id).toBeEnabled());
    await user.type(id, 'my-notes');
    await user.type(
      screen.getByRole('textbox', { name: 'Light App display name' }),
      'Unsaved notes'
    );
    await user.upload(
      screen.getByLabelText('Definition JSON file'),
      new File([JSON.stringify(definition)], 'unsaved.json', { type: 'application/json' })
    );
    await user.click(screen.getByRole('button', { name: 'Import definition' }));
    expect(
      await screen.findByText(
        "Couldn't complete that Light App change. Refresh and inspect the current state before trying again."
      )
    ).toBeInTheDocument();
    expect(screen.queryByText('secret server detail')).not.toBeInTheDocument();
    expect(screen.getByText('Selected file: unsaved.json')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Light App display name' })).toHaveValue(
      'Unsaved notes'
    );
    vi.mocked(client.operations['catalog.light-app-list']).mockRejectedValue(
      new Error('read failed')
    );
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['light-app-definitions', workspaceId] });
    });
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Import definition' })).toBeDisabled()
    );
    expect(screen.getByText('Selected file: unsaved.json')).toBeInTheDocument();
  });

  it.each([
    ['current', LIGHT_APP_KERNEL_FORMAT_VERSION],
    ['unsupported', 2],
    ['unknown', null],
  ] as const)(
    'offers no upgrade for an unavailable app with a %s format',
    async (_format, kernelFormatVersion) => {
      const user = userEvent.setup();
      const { client } = fixture();
      const current = await client.operations['kernel.apps.get']({ workspaceId, appId });
      vi.mocked(client.operations['kernel.apps.get']).mockResolvedValue({
        ...current,
        lifecycle: 'unavailable',
        kernelFormatVersion,
        definitionVersion: kernelFormatVersion === null ? null : current.definitionVersion,
      });
      const upgrade = vi
        .spyOn(client.operations, 'kernel.format.upgrade')
        .mockRejectedValue(new Error('refused'));
      await user.click(await screen.findByRole('button', { name: 'Inspect definition Notes' }));
      await user.click(await screen.findByRole('button', { name: `Choose version ${digest}` }));
      await user.click(await screen.findByRole('button', { name: 'Inspect app Live notes' }));
      const definitionVersion = kernelFormatVersion === null ? 'Unknown' : digest;
      expect(
        await screen.findByText(
          new RegExp(
            `Format ${kernelFormatVersion ?? 'Unknown'} · Active definition ${definitionVersion}`
          )
        )
      ).toBeVisible();
      expect(screen.getByRole('button', { name: 'Apply definition to this app' })).toBeDisabled();
      expect(screen.queryByRole('button', { name: /Upgrade app format/i })).not.toBeInTheDocument();
      expect(upgrade).not.toHaveBeenCalled();
    }
  );

  it('shows unknown revisions and blocks mutating commands when app revision facts are missing', async () => {
    const user = userEvent.setup();
    const { client, activate, restore } = fixture();
    const current = await client.operations['kernel.apps.get']({ workspaceId, appId });
    vi.mocked(client.operations['kernel.apps.get']).mockResolvedValue({
      ...current,
      appRevision: null,
      schemaRevision: null,
      schemaDigest: null,
    });
    await user.click(await screen.findByRole('button', { name: 'Inspect definition Notes' }));
    await user.click(await screen.findByRole('button', { name: `Choose version ${digest}` }));
    await user.click(await screen.findByRole('button', { name: 'Inspect app Live notes' }));
    expect(
      await screen.findByText(/App revision Unknown · Schema revision Unknown/)
    ).toBeInTheDocument();
    expect(
      screen.getByText("This app's revision is unknown. Refresh before changing it.")
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Apply definition to this app' })).toBeDisabled();
    expect(screen.getByRole('button', { name: `Restore snapshot ${snapshotId}` })).toBeDisabled();
    expect(activate).not.toHaveBeenCalled();
    expect(restore).not.toHaveBeenCalled();
  });

  it('requires deliberate snapshot confirmation and drops it when the definition target changes', async () => {
    const user = userEvent.setup();
    const { restore } = fixture();
    await user.click(await screen.findByRole('button', { name: 'Inspect definition Notes' }));
    await user.click(await screen.findByRole('button', { name: `Choose version ${digest}` }));
    await user.click(await screen.findByRole('button', { name: 'Inspect app Live notes' }));
    await user.click(await screen.findByRole('button', { name: `Restore snapshot ${snapshotId}` }));
    expect(
      screen.getByText(/All data changes after this snapshot will be discarded/)
    ).toBeInTheDocument();
    expect(restore).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: `Choose version ${earlier}` }));
    expect(
      screen.queryByRole('button', { name: 'Confirm restore and discard later data' })
    ).not.toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: 'Inspect app Live notes' }));
    await user.click(await screen.findByRole('button', { name: `Restore snapshot ${snapshotId}` }));
    await user.click(
      screen.getByRole('button', { name: 'Confirm restore and discard later data' })
    );
    await waitFor(() =>
      expect(restore).toHaveBeenCalledWith(
        expect.objectContaining({ workspaceId, appId, snapshotId, expectedAppRevision: 8 })
      )
    );
  });
});
