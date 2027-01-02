import type { CoreClient } from '@openkit/core-client';
import { allocateEntityId } from '@openkit/protocol';
import {
  LIGHT_APP_CAPABILITIES,
  LIGHT_APP_KERNEL_FORMAT_VERSION,
  LightAppSchemaInputSchema,
} from '@openkit/protocol/retained';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { deferred } from '../../test/deferred';
import { coreFailure } from '../../test/operation-failure';
import { CatalogScreen } from './CatalogScreen';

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

import { MemoryRouter } from 'react-router-dom';
import { checkForms, type FormCheck, renderForm } from '../../test/form-check';
import {
  failedResultRead,
  leaveChange,
  lookAgain,
  repeatLabel,
  retryResultRead,
} from '../../test/sent-change';
import { useWorkspaceStore } from '../workspace-store';

const otherWorkspace = allocateEntityId('ws');
const versions = [version, { ...version, digest: earlier, parentDigest: null }];
const history = { schemaVersion: 1, entry, versions, pin: { entryId: 'notes', digest: earlier } };
const live = {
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
};
const apps = [
  live,
  { ...live, appId: '3c88387c-6540-4502-a9db-a68d910b8761', title: 'Other notes' },
];
const entries = [entry, { ...entry, id: 'diary', displayName: 'Diary' }];
const bytes = 'Skill contents that must disappear';
const skillVersion = {
  digest,
  entryId: 'research',
  contentState: 'retained',
  createdAt: version.createdAt,
  provenance: {
    sourceLocator: 'owner/repo',
    sourceCommit: '1234',
    sourceSubpath: 'skills/research',
  },
  inventory: [{ kind: 'file', path: 'SKILL.md', executable: false, size: bytes.length }],
};
const shared = {
  id: 'shared-example',
  availability: 'available',
  displayName: 'Shared example',
  enabled: true,
  disabled: false,
  shadowed: false,
  allowedTools: ['read'],
};
const binding = {
  bindingRevision: 1,
  enabled: true,
  allowedTools: ['echo'],
  schemaPolicy: 'tracking',
  timeoutMs: 60000,
};
const command = (name: string) =>
  vi.fn().mockName(name).mockRejectedValue(new TypeError('Reply lost'));

function mount(action = '') {
  const pinned = action.endsWith('unpin');
  const skills = ['research', 'writing'].map((id) => ({
    id,
    displayName: id,
    availability: 'available',
    currentDigest: digest,
    pinDigest: pinned ? digest : null,
    description: null,
    versions: [skillVersion, { ...skillVersion, digest: earlier }],
  }));
  const catalog = {
    revision: 7,
    readSet: listSet,
    skills,
    plugins: [],
    candidates: skills.map(({ id }) => ({
      id: 'proposal-' + id,
      entryId: id,
      baseDigest: digest,
      candidateDigest: earlier,
      summary: 'Review ' + id,
      createdAt: version.createdAt,
      disposition: 'proposed',
      decision: null,
      producer: { kind: 'agent', id: 'agent_scout' },
    })),
    mcp: ['Echo', 'Other'].map((displayName) => ({
      ...binding,
      id: displayName.toLowerCase(),
      displayName,
      availability: 'available',
      currentVersionDigest: digest,
      enabled: action !== 'MCP enable',
      transportKind: 'http',
      versions: [digest, earlier].map((d) => ({
        digest: d,
        createdAt: version.createdAt,
        transportKind: 'http',
      })),
    })),
  };
  const supply = {
    revision: 7,
    readSet: listSet,
    items: [shared, { ...shared, id: 'shared-other', displayName: 'Shared other' }].map((item) => ({
      ...item,
      disabled: action === 'shared MCP enable',
    })),
  };
  const appList = { page: 1, perPage: 100, totalPages: 1, totalItems: 2, items: apps };
  const reply = (value: unknown) => vi.fn().mockResolvedValue(value);
  const reads = {
    'workspace.list': reply({
      items: [workspaceId, otherWorkspace].map((id) => ({
        workspace: {
          id,
          name: id,
          kind: 'general',
          status: 'active',
          createdAt: version.createdAt,
          updatedAt: version.createdAt,
          counts: { artifactCount: 0, knowledgeEntryCount: 0, threadCount: 1 },
        },
        isOwner: true,
        membershipStatus: 'active',
        accessCause: 'membership',
        membershipRevision: 1,
        ownerUserId: 'user_creator',
        registryRevision: 1,
      })),
    }),
    'catalog.read': reply(catalog),
    'catalog.shared-mcp-list': reply(supply),
    'catalog.skill-version-list': reply({
      items: [skillVersion, { ...skillVersion, digest: earlier }],
    }),
    'catalog.skill-version-read': reply({ version: skillVersion }),
    'catalog.skill-content-read': reply({ digest, path: 'SKILL.md', contentBase64: btoa(bytes) }),
    'catalog.light-app-list': reply({ revision: 7, readSet: listSet, entries }),
    'catalog.light-app-read': vi.fn(async ({ entryId }) => ({
      revision: 7,
      readSet: detailSet,
      entry: entries.find((e) => e.id === entryId),
      versions: versions.map((v) => ({ ...v, entryId })),
      pin: pinned ? { entryId, digest } : null,
    })),
    'kernel.apps.list': reply(appList),
    'kernel.apps.get': vi.fn(async ({ appId: id }) => ({
      ...apps.find((a) => a.appId === id),
      schema: null,
      capabilities: { ...LIGHT_APP_CAPABILITIES, fieldTypes: [], filterOperators: [] },
    })),
    'kernel.snapshots.list': reply({
      snapshots: [
        {
          snapshotId,
          createdAt: version.createdAt,
          reason: 'definition-migration',
          appRevision: 5,
          schemaRevision: 2,
          definitionVersion: earlier,
          kernelFormatVersion: LIGHT_APP_KERNEL_FORMAT_VERSION,
          digest,
        },
      ],
    }),
  };
  const calls = new Map<string, ReturnType<typeof vi.fn>>();
  function write(op: string) {
    if (!calls.has(op)) calls.set(op, command(op));
    return calls.get(op)!;
  }
  const operations = {
    ...reads,
    ...Object.fromEntries(
      [...commands, ...forms].map((row) => [row.operation, write(row.operation)])
    ),
  };
  const client = { operations } as unknown as CoreClient;
  const cache = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  useWorkspaceStore.setState({ currentWorkspaceId: workspaceId, selectionUserKey: null });
  const mounted = renderForm(
    <MemoryRouter>
      <QueryClientProvider client={cache}>
        <CoreClientProvider client={client}>
          <CatalogScreen />
        </CoreClientProvider>
      </QueryClientProvider>
    </MemoryRouter>
  );
  return { mounted, cache, write, reads, catalog, supply, appList };
}
afterEach(cleanup);
type User = ReturnType<typeof userEvent.setup>;
const button = (name: string | RegExp, index = 0) =>
  screen.getAllByRole('button', { name })[index]!;
async function press(user: User, name: string | RegExp, index = 0) {
  await waitFor(() => expect(button(name, index)).toBeEnabled());
  await user.click(button(name, index));
}
const skill = { skillId: 'research', expectedReadSet: listSet };
const proposal = { candidateId: 'proposal-research', expectedReadSet: listSet };
const light = { entryId: 'notes', expectedReadSet: detailSet };
const server = { mcpId: 'echo', expectedReadSet: listSet };
const local = { mcpId: shared.id, expectedReadSet: listSet };
const active = { appId, expectedAppRevision: 8 };
const remove = 'Remove Skill from future selection';
const purge = 'Delete retained version bytes';
const apply = 'Apply definition to this app';
const restore = 'Restore snapshot ' + snapshotId;
type Command = {
  action: string;
  operation: string;
  label: string;
  clause: string;
  input: object;
  read: keyof ReturnType<typeof mount>['reads'];
  confirm?: string;
};
function row(
  action: string,
  operation: string,
  label: string,
  clause: string,
  input: object,
  read: Command['read'] = 'catalog.read',
  confirm?: string
): Command {
  return { action, operation, label, clause, input, read, confirm };
}
const commands: Command[] = [
  row(
    'Skill select',
    'catalog.skill-select',
    'Use bbbbbbbb',
    'the default version of research was changed',
    { ...skill, digest: earlier, expectedCurrentDigest: digest }
  ),
  row('Skill pin', 'catalog.skill-pin', 'Pin current', 'research was pinned', {
    ...skill,
    digest,
    expectedPinDigest: null,
  }),
  row('Skill unpin', 'catalog.skill-pin', 'Unpin', 'research was unpinned', {
    ...skill,
    digest: null,
    expectedPinDigest: digest,
  }),
  row(
    'Skill withdraw',
    'catalog.skill-candidate-withdraw',
    'Withdraw proposal',
    'the proposal for research was withdrawn',
    proposal
  ),
  row(
    'Skill promote',
    'catalog.skill-candidate-decide',
    'Promote',
    'the proposal for research was promoted',
    { ...proposal, decision: 'promoted', expectedCurrentDigest: digest }
  ),
  row(
    'Skill reject',
    'catalog.skill-candidate-decide',
    'Reject',
    'the proposal for research was rejected',
    { ...proposal, decision: 'rejected', expectedCurrentDigest: digest }
  ),
  row(
    'Skill remove',
    'catalog.skill-remove',
    remove,
    'research was removed from future selection',
    skill,
    'catalog.skill-version-list'
  ),
  row(
    'Skill purge',
    'catalog.skill-purge',
    purge,
    'the selected version of research was purged',
    { ...skill, digest },
    'catalog.skill-version-list',
    'Confirm permanent deletion'
  ),
  row(
    'MCP select',
    'catalog.mcp-select',
    'Select bbbbbbbb',
    'the default version of echo was changed',
    { ...server, digest: earlier, expectedCurrentDigest: digest }
  ),
  row('MCP enable', 'catalog.mcp-binding', 'Enable', 'echo was enabled', { ...server, ...binding }),
  row('MCP disable', 'catalog.mcp-binding', 'Disable', 'echo was disabled', {
    ...server,
    ...binding,
    enabled: false,
  }),
  row(
    'shared MCP enable',
    'catalog.shared-mcp-set-disabled',
    'Restore Shared example here',
    'Shared example was restored here',
    { ...local, disabled: false },
    'catalog.shared-mcp-list'
  ),
  row(
    'shared MCP disable',
    'catalog.shared-mcp-set-disabled',
    'Disable Shared example here',
    'Shared example was disabled here',
    { ...local, disabled: true },
    'catalog.shared-mcp-list'
  ),
  row(
    'Light App select',
    'catalog.light-app-select',
    'Use as default',
    'the default version of notes was changed',
    { ...light, digest: earlier, expectedCurrentDigest: digest },
    'catalog.light-app-read'
  ),
  row(
    'Light App pin',
    'catalog.light-app-pin',
    'Pin exact version',
    'notes was pinned',
    { ...light, digest: earlier, expectedPinDigest: null },
    'catalog.light-app-read'
  ),
  row(
    'Light App unpin',
    'catalog.light-app-pin',
    'Unpin definition',
    'notes was unpinned',
    { ...light, digest: null, expectedPinDigest: digest },
    'catalog.light-app-read'
  ),
  row(
    'Light App create',
    'kernel.apps.instantiate',
    'Create Light App',
    'a Light App was created from notes',
    { entryId: 'notes', digest: earlier },
    'kernel.apps.list'
  ),
  row(
    'Light App apply',
    'kernel.schema.activate',
    apply,
    'the definition was applied to Live notes',
    { ...active, entryId: 'notes', digest: earlier, expectedSchemaRevision: 3 },
    'kernel.apps.get'
  ),
  row(
    'Light App restore',
    'kernel.snapshots.rollback',
    restore,
    'the snapshot was restored for Live notes',
    { ...active, snapshotId },
    'kernel.apps.get',
    'Confirm restore and discard later data'
  ),
];

async function inspect(user: User, label: string, peer = false) {
  if (label === remove || label === purge) {
    await press(user, 'Inspect Skill history');
    await press(user, /Inspect sha256:aaaa/);
    await screen.findByText('owner/repo');
  } else if (label === apply || label === restore) {
    if (!peer && !screen.queryByText('Inspect app Live notes'))
      await inspect(user, 'Create Light App');
    await press(user, peer ? 'Inspect app Other notes' : 'Inspect app Live notes');
  } else if (
    ['Use as default', 'Pin exact version', 'Unpin definition', 'Create Light App'].includes(label)
  ) {
    await press(user, peer ? 'Inspect definition Diary' : 'Inspect definition Notes');
    await press(user, 'Choose version ' + earlier);
  }
}
const unknown = (clause: string) => "We don't know if " + clause + '.';
it.each(commands)(
  'sends $action once while its answer is missing',
  async ({ action, operation, input, label, clause, read, confirm }) => {
    const user = userEvent.setup();
    const { write, reads } = mount(action);
    const send = write(operation);
    await inspect(user, label);
    async function submit(n: number) {
      await press(user, label);
      if (confirm) {
        expect(send).toHaveBeenCalledTimes(n - 1);
        await press(user, confirm);
      }
      await waitFor(() => expect(send).toHaveBeenCalledTimes(n));
      expect(send.mock.calls[n - 1]).toEqual([
        { workspaceId, ...input, requestId: expect.any(String) },
      ]);
    }
    await submit(1);
    await screen.findByText(unknown(clause));
    expect(button(label)).toBeDisabled();
    expect(screen.queryByRole('button', { name: repeatLabel })).toBeNull();
    const before = reads[read].mock.calls.length;
    await lookAgain(user);
    await waitFor(() => expect(reads[read].mock.calls.length).toBeGreaterThan(before));
    expect(button(label)).toBeDisabled();
    const inspectPeer = label === remove || label === purge || action.startsWith('Light App');
    if (inspectPeer) await inspect(user, label, true);
    await waitFor(() =>
      expect(
        button(
          label.replace('Shared example', 'Shared other'),
          inspectPeer || action.startsWith('shared') ? 0 : 1
        )
      ).toBeEnabled()
    );
    if (inspectPeer) await inspect(user, label);
    expect(send).toHaveBeenCalledTimes(1);
    await leaveChange(user);
    expect(screen.queryByRole('button', { name: repeatLabel })).toBeNull();
    if (confirm) expect(screen.queryByRole('button', { name: confirm })).toBeNull();
    await submit(2);
    expect(send.mock.calls[1]![0].requestId).not.toEqual(send.mock.calls[0]![0].requestId);
  }
);

const base = { workspaceId, expectedReadSet: listSet };
const field = (name: string, index = 0) =>
  screen.getAllByRole('textbox', { name })[index] as HTMLInputElement;
const mcpAdd = 'Add inactive configuration';
const rules = 'Save Echo configured tools';
const mcpFields = ['Id', 'Display name', 'Endpoint', 'Configured tools'];
const sourceFields = ['Display name', 'Skill source', 'Skill name in source'];
const appFields = ['Light App catalog ID', 'Light App display name'];
const proposalFields = ['Candidate summary'];
const mcpValues = ['local', 'Local server', 'https://example.test/mcp', 'inspect'];
const fileLabel = 'Skill candidate markdown file';
const fileName = 'SKILL.md';
const plugin = 'plugin.json';
function file(name: string, text: string) {
  const data = new File([text], name, {
    type: name.endsWith('.json') ? 'application/json' : 'text/markdown',
  });
  if (name === plugin)
    Object.defineProperty(data, 'webkitRelativePath', { value: 'package/' + plugin });
  return data;
}
function tree(name: string, text: string) {
  return [{ kind: 'file', path: name, contentBase64: btoa(text) }];
}
type Draft = {
  id: string;
  operation: string;
  label: string;
  names: string[];
  values: string[];
  upload?: [input: string, name: string, text: string];
  body: (...shown: string[]) => object;
};
const drafts: Draft[] = [
  {
    id: 'Skill source',
    operation: 'catalog.skill-import',
    label: 'Load Skill',
    names: sourceFields,
    values: ['Research notes', 'owner/repo', 'research'],
    body: (displayName, source, sourceSkillName) => ({
      ...base,
      activate: false,
      displayName,
      source,
      sourceSkillName,
    }),
  },
  {
    id: 'Skill file',
    operation: 'catalog.skill-import',
    label: 'Import SKILL.md',
    names: ['Display name'],
    values: ['Notes'],
    upload: ['Skill markdown file', fileName, bytes],
    body: (displayName) => ({ ...base, activate: true, displayName, tree: tree(fileName, bytes) }),
  },
  {
    id: 'Skill update',
    operation: 'catalog.skill-candidate-submit',
    label: 'Propose update',
    names: proposalFields,
    values: ['Improve search'],
    upload: [fileLabel, fileName, bytes],
    body: (summary) => ({
      ...base,
      skillId: 'research',
      baseDigest: digest,
      summary,
      tree: tree(fileName, bytes),
    }),
  },
  {
    id: 'Plugin',
    operation: 'catalog.plugin-import',
    label: 'Import plugin package',
    names: [],
    values: [],
    upload: ['Plugin package files', plugin, '{"name":"demo"}'],
    body: () => ({ ...base, install: true, tree: tree(plugin, '{"name":"demo"}') }),
  },
  {
    id: 'MCP server',
    operation: 'catalog.mcp-create',
    label: mcpAdd,
    names: mcpFields,
    values: mcpValues,
    body: (id, displayName, endpoint, tool) => ({
      ...base,
      id,
      displayName,
      declaration: { kind: 'http', endpoint },
      allowedTools: [tool],
    }),
  },
  {
    id: 'MCP rules',
    operation: 'catalog.mcp-binding',
    label: rules,
    names: ['Echo configured tools'],
    values: ['search'],
    body: (tool) => ({ ...base, ...server, ...binding, allowedTools: [tool] }),
  },
  {
    id: 'Light App',
    operation: 'catalog.light-app-import',
    label: 'Import definition',
    names: appFields,
    values: ['new-notes', 'New notes'],
    upload: ['Definition JSON file', 'notes.json', JSON.stringify(definition)],
    body: (entryId, displayName) => ({
      ...base,
      entryId,
      displayName,
      definition,
      selectDefault: false,
    }),
  },
  {
    id: 'Light App history',
    operation: 'catalog.light-app-history-import',
    label: 'Import definition history',
    names: [],
    values: [],
    upload: ['Definition history JSON file', 'history.json', JSON.stringify(history)],
    body: () => ({ ...base, export: history }),
  },
];
function inputs(names: string[]) {
  return names.map((name) => field(name, names === mcpFields && name === 'Display name' ? 1 : 0));
}
async function enter(user: User, names: string[], values: string[]) {
  for (const [i, input] of inputs(names).entries()) {
    await waitFor(() => expect(input).toBeEnabled());
    await user.clear(input);
    await user.type(input, values[i]!);
    expect(input).toHaveValue(values[i]);
  }
}
const forms: FormCheck[] = drafts.map(({ id, operation, label, names, values, upload, body }) => ({
  id,
  operation,
  compare: label === rules,
  async open(user) {
    const { write, cache, catalog, reads, mounted } = mount();
    const send = write(operation).mockResolvedValue({ revision: 8 });
    await screen.findByText('research');
    const auto = upload && !label.startsWith('Import definition');
    let next = false;
    const filename = () => {
      if (upload)
        expect(
          screen.getByText(
            (_, element) =>
              element?.childElementCount === 0 &&
              (element.textContent === upload[1] ||
                element.textContent === 'Selected file: ' + upload[1] ||
                element.textContent === 'Selected history file: ' + upload[1])
          )
        ).toBeVisible();
    };
    return {
      calls: send.mock.calls,
      write: send,
      async fill(pass) {
        if (pass === 2) {
          expect(inputs(names).map((input) => input.value)).toEqual(values);
          filename();
          return;
        }
        await enter(user, names, values);
        if (upload && !auto) {
          await waitFor(() => expect(screen.getByLabelText(upload[0])).toBeEnabled());
          await user.upload(screen.getByLabelText(upload[0]), file(upload[1], upload[2]));
        }
      },
      read() {
        const request = body(...inputs(names).map((input) => input.value));
        return next ? { ...request, expectedReadSet: detailSet, bindingRevision: 2 } : request;
      },
      async press() {
        await press(user, label);
        if (auto && upload && !send.mock.calls.length)
          await user.upload(screen.getByLabelText(upload[0]), file(upload[1], upload[2]));
      },
      visit: {
        mounted,
        fields: () => (names.length ? inputs(names) : [button(label)]),
        check: filename,
      },
      newer: {
        async refresh() {
          reads['catalog.read'].mockResolvedValue({
            ...catalog,
            readSet: detailSet,
            revision: 8,
            mcp: catalog.mcp.map((item) => ({
              ...item,
              bindingRevision: 2,
              allowedTools: ['other'],
            })),
          });
          await act(() => cache.invalidateQueries({ queryKey: ['catalog', workspaceId] }));
          next = true;
        },
        check() {
          expect(field('Echo configured tools')).toHaveValue('search');
        },
      },
    };
  },
}));
checkForms(forms, { revisit: true });

it('never sends a file checked for research as an update to writing', async () => {
  const user = userEvent.setup();
  const { write } = mount();
  const send = write('catalog.skill-candidate-submit');
  let finish!: (data: ArrayBuffer) => void;
  const pending = new Promise<ArrayBuffer>((resolve) => {
    finish = resolve;
  });
  const first = file(fileName, bytes);
  const read = vi.spyOn(first, 'arrayBuffer').mockReturnValue(pending);
  await press(user, 'Propose update');
  await user.upload(screen.getByLabelText(fileLabel), first);
  await waitFor(() => expect(read).toHaveBeenCalled());
  await press(user, 'Propose update', 1);
  await act(async () => {
    finish(new TextEncoder().encode(bytes).buffer);
    await pending;
  });
  for (const [input] of send.mock.calls)
    expect(input).toMatchObject({ skillId: 'research', tree: tree(fileName, bytes) });
  const second = 'Only for writing';
  await user.upload(screen.getByLabelText(fileLabel), file(fileName, second));
  await waitFor(() =>
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ skillId: 'writing', tree: tree(fileName, second) })
    )
  );
  expect(send.mock.calls.filter(([input]) => input.skillId === 'writing')).toHaveLength(1);
});

it.each(['enable', 'rules', 'shared restore'])(
  'allows Disable while %s is unresolved',
  async (action) => {
    const user = userEvent.setup();
    const { cache, reads, write, catalog, supply } = mount(
      action === 'enable' ? 'MCP enable' : 'shared MCP enable'
    );
    const isShared = action === 'shared restore';
    const send = write(isShared ? 'catalog.shared-mcp-set-disabled' : 'catalog.mcp-binding');
    if (action === 'rules') {
      await screen.findByText('research');
      await enter(user, ['Echo configured tools'], ['search']);
    }
    await press(
      user,
      isShared ? 'Restore Shared example here' : action === 'rules' ? rules : 'Enable'
    );
    const notice = unknown(
      isShared
        ? 'Shared example was restored here'
        : action === 'rules'
          ? 'the rules for echo were saved'
          : 'echo was enabled'
    );
    await screen.findByText(notice);
    if (isShared)
      reads['catalog.shared-mcp-list'].mockResolvedValue({
        ...supply,
        items: supply.items.map((item) => ({ ...item, disabled: false })),
      });
    else
      reads['catalog.read'].mockResolvedValue({
        ...catalog,
        mcp: catalog.mcp.map((item) => ({ ...item, enabled: true })),
      });
    await act(() => cache.invalidateQueries({ queryKey: ['catalog'] }));
    await press(user, isShared ? 'Disable Shared example here' : 'Disable');
    await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(send.mock.calls[1]).toEqual([
      {
        workspaceId,
        ...(isShared ? { ...local, disabled: true } : { ...server, ...binding, enabled: false }),
        requestId: expect.any(String),
      },
    ]);
    expect(send.mock.calls[1]![0].requestId).not.toEqual(send.mock.calls[0]![0].requestId);
    expect(screen.getByText(notice)).toBeVisible();
  }
);

it.each(['mcp_config_saved_activation_failed', 'mcp_config_saved_activation_unknown'])(
  'keeps the saved configuration and runtime warning through a denied catalog read (%s)',
  async (code) => {
    const user = userEvent.setup();
    const { write, reads } = mount();
    const save = write('catalog.mcp-binding');
    save.mockRejectedValueOnce(await coreFailure(409, code, 'Check the running version.'));
    await screen.findByText('research');
    const pending = deferred<never>();
    const list = reads['catalog.read'];
    const before = list.mock.calls.length;
    list.mockReturnValueOnce(pending.promise);
    await press(user, 'Disable');
    const warning =
      'The MCP configuration was saved. Check runtime status before making another change. This version may not be active.';
    expect(await screen.findByText(warning)).toBeVisible();
    await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(before));
    expect(button('Disable')).toBeDisabled();
    expect(save).toHaveBeenCalledOnce();
    pending.reject(await coreFailure(403, 'workspace_access_denied', 'Access denied.'));
    expect(await screen.findByText(failedResultRead + ' Check your access.')).toBeVisible();
    expect(screen.getByText(warning)).toBeVisible();
    expect(screen.queryByText(unknown('echo was disabled'))).toBeNull();
    expect(button('Disable')).toBeDisabled();
    expect(save).toHaveBeenCalledOnce();
  }
);

it('disables with the saved tools and leaves the unsaved tools in the field', async () => {
  const user = userEvent.setup();
  const { write } = mount();
  await screen.findByText('research');
  await enter(user, ['Echo configured tools'], ['pending']);
  await press(user, 'Disable');
  await waitFor(() =>
    expect(write('catalog.mcp-binding')).toHaveBeenCalledWith({
      ...base,
      ...server,
      ...binding,
      enabled: false,
      requestId: expect.any(String),
    })
  );
  expect(field('Echo configured tools')).toHaveValue('pending');
});

it('keeps one new MCP server until the person leaves it', async () => {
  const user = userEvent.setup();
  const { write, mounted } = mount();
  const create = write('catalog.mcp-create');
  await screen.findByText('research');
  await enter(user, mcpFields, mcpValues);
  await press(user, mcpAdd);
  const notice = unknown('the MCP server was created');
  await screen.findByText(notice);
  mounted.remountInSameSession();
  await screen.findByText('research');
  await screen.findByText(notice);
  expect(inputs(mcpFields).map((input) => input.value)).toEqual(mcpValues);
  for (const input of inputs(mcpFields)) expect(input).toBeDisabled();
  expect(button(mcpAdd)).toBeDisabled();
  expect(create).toHaveBeenCalledTimes(1);
  await leaveChange(user);
  await user.type(field('Id'), '2');
  expect(inputs(mcpFields).map((input) => input.value)).toEqual(['local2', ...mcpValues.slice(1)]);
  await press(user, mcpAdd);
  await waitFor(() => expect(create).toHaveBeenCalledTimes(2));
  for (const [index, id] of ['local', 'local2'].entries()) {
    expect(create.mock.calls[index]).toEqual([
      {
        ...base,
        id,
        displayName: mcpValues[1],
        declaration: { kind: 'http', endpoint: mcpValues[2] },
        allowedTools: [mcpValues[3]],
        requestId: expect.any(String),
      },
    ]);
  }
  expect(create.mock.calls[1]![0].requestId).not.toBe(create.mock.calls[0]![0].requestId);
});

it.each([apply, restore])('%s holds both app changes on only the selected app', async (label) => {
  const user = userEvent.setup();
  const { write } = mount();
  await inspect(user, label);
  await press(user, label);
  if (label === restore) await press(user, 'Confirm restore and discard later data');
  await screen.findByText(
    unknown(
      label === apply
        ? 'the definition was applied to Live notes'
        : 'the snapshot was restored for Live notes'
    )
  );
  for (const action of [apply, restore]) expect(button(action)).toBeDisabled();
  await inspect(user, label, true);
  for (const action of [apply, restore]) await waitFor(() => expect(button(action)).toBeEnabled());
  expect(write('kernel.schema.activate')).toHaveBeenCalledTimes(label === apply ? 1 : 0);
  expect(write('kernel.snapshots.rollback')).toHaveBeenCalledTimes(label === apply ? 0 : 1);
});

it.each(commands.filter(({ action }) => action !== 'Light App create'))(
  'reads the result of $action before it can be sent again',
  async ({ action, operation, label, confirm, read }) => {
    const user = userEvent.setup();
    const { write, reads } = mount(action);
    const send = write(operation).mockResolvedValue({ revision: 8 });
    await inspect(user, label);
    await waitFor(() => expect(button(label)).toBeEnabled());
    const pending = deferred<never>();
    const list = reads[read];
    const before = list.mock.calls.length;
    list.mockReturnValueOnce(pending.promise);
    await press(user, label);
    if (confirm) await press(user, confirm);
    await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(before));
    const held = () => {
      expect(send).toHaveBeenCalledTimes(1);
      const control = screen.queryAllByRole('button', { name: label })[0];
      if (control) expect(control).toBeDisabled();
    };
    held();
    await act(async () => pending.reject(new TypeError('Read failed')));
    await screen.findByText(failedResultRead);
    held();
    const failed = list.mock.calls.length;
    await retryResultRead(user);
    await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(failed));
    await waitFor(() => expect(screen.queryByText(failedResultRead)).toBeNull());
    if (label !== remove && label !== purge)
      await waitFor(() => expect(button(label)).toBeEnabled());
    expect(send).toHaveBeenCalledTimes(1);
  }
);

it.each(commands.filter(({ confirm }) => confirm))(
  '$action asks again when the version changed before the confirmation',
  async ({ action, label, confirm, operation, input }) => {
    const user = userEvent.setup();
    const { cache, write, reads, catalog } = mount(action);
    const send = write(operation);
    await inspect(user, label);
    await press(user, label);
    if (!confirm) throw new Error('Expected a confirmation');
    const question = confirm;
    await waitFor(() => expect(button(question)).toBeEnabled());
    const queryKey =
      label === purge ? ['catalog', workspaceId] : ['light-apps', workspaceId, appId];
    const reread = () => act(() => cache.refetchQueries({ queryKey, exact: true }));
    await reread();
    expect(button(question)).toBeEnabled();
    if (label === purge) {
      reads['catalog.read'].mockResolvedValue({ ...catalog, revision: 8, readSet: detailSet });
    } else {
      const get = reads['kernel.apps.get'];
      const current = await get.mock.results.at(-1)!.value;
      get.mockResolvedValue({ ...current, appRevision: 9 });
    }
    await reread();
    await screen.findByText(/\b(skill|catalog|app|snapshot)\b.*\bchanged\b/i);
    const stale = screen.queryByRole('button', { name: question });
    if (stale) expect(stale).toBeDisabled();
    expect(send).not.toHaveBeenCalled();
    await press(user, label);
    await press(user, question);
    await waitFor(() =>
      expect(send).toHaveBeenCalledExactlyOnceWith({
        workspaceId,
        ...input,
        ...(label === purge ? { expectedReadSet: detailSet } : { expectedAppRevision: 9 }),
        requestId: expect.any(String),
      })
    );
  }
);

it('retries opening the created Light App without creating a second app', async () => {
  const user = userEvent.setup();
  const { write, reads, appList } = mount();
  await inspect(user, 'Create Light App');
  await screen.findByText('Inspect app Live notes');
  const created = {
    ...live,
    appId: '4c88387c-6540-4502-a9db-a68d910b8761',
    title: 'Created notes',
    definitionVersion: earlier,
    definitionSource: { entryId: 'notes', digest: earlier },
  };
  const create = write('kernel.apps.instantiate').mockResolvedValue({
    ...created,
    schema: null,
    capabilities: LIGHT_APP_CAPABILITIES,
  });
  const list = reads['kernel.apps.list'];
  list
    .mockRejectedValueOnce(new TypeError('Unavailable'))
    .mockRejectedValueOnce(new TypeError('Still unavailable'))
    .mockResolvedValue({ ...appList, items: [created, ...apps], totalItems: 3 });
  await press(user, 'Create Light App');
  for (let failure = 0; failure < 2; failure++) {
    await screen.findByText(failedResultRead);
    expect(button('Create Light App')).toBeDisabled();
    expect(create).toHaveBeenCalledTimes(1);
    const before = list.mock.calls.length;
    await retryResultRead(user);
    await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(before));
  }
  await screen.findByRole('button', { name: 'Inspect app Created notes' });
  expect(create).toHaveBeenCalledTimes(1);
});

it('removes purged Skill content from the page and both caches', async () => {
  const user = userEvent.setup();
  const { cache, write, reads } = mount();
  await inspect(user, purge);
  await press(user, 'Read SKILL.md');
  await screen.findByText(bytes);
  const contents = () =>
    JSON.stringify([
      ...cache
        .getQueryCache()
        .getAll()
        .map((q) => q.state),
      ...cache
        .getMutationCache()
        .getAll()
        .map((m) => m.state),
    ]);
  expect(contents()).toContain(btoa(bytes));
  const send = write('catalog.skill-purge').mockResolvedValue({ revision: 8 });
  const empty = { ...skillVersion, contentState: 'purged', inventory: [] };
  reads['catalog.skill-version-read'].mockResolvedValue({ version: empty });
  reads['catalog.skill-version-list'].mockResolvedValue({ items: [empty] });
  reads['catalog.skill-content-read'].mockRejectedValue(new Error('Removed'));
  await press(user, purge);
  await press(user, 'Confirm permanent deletion');
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(screen.queryByText(bytes)).toBeNull());
  expect(contents()).not.toContain(bytes);
  expect(contents()).not.toContain(btoa(bytes));
});

it('keeps the same Skill usable in another Workspace after a lost pin', async () => {
  const user = userEvent.setup();
  const { write, reads } = mount();
  const send = write('catalog.skill-pin');
  await press(user, 'Pin current');
  await screen.findByText(unknown('research was pinned'));
  act(() => useWorkspaceStore.getState().setCurrentWorkspaceId(otherWorkspace));
  await waitFor(() =>
    expect(reads['catalog.read']).toHaveBeenCalledWith({ workspaceId: otherWorkspace })
  );
  await press(user, 'Pin current');
  await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  expect(send.mock.calls.map(([input]) => input.workspaceId)).toEqual([
    workspaceId,
    otherWorkspace,
  ]);
  expect(send.mock.calls[1]![0].requestId).not.toEqual(send.mock.calls[0]![0].requestId);
});
