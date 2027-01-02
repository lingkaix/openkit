import { ApiCallError } from '@openkit/core-client';
import { ArtifactSchema } from '@openkit/protocol';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkForms, type FormCheck, renderForm, textField } from '../../test/form-check';
import { coreFailure } from '../../test/operation-failure';
import { lookAgain, repeatChange, repeatLabel, unknownOutcome } from '../../test/sent-change';
import { ArtifactVersionHistory } from './ArtifactVersionHistory';

const { list, read, headRead, commit, commitFile, threads } = vi.hoisted(() => ({
  list: vi.fn(),
  read: vi.fn(),
  headRead: vi.fn(),
  commit: vi.fn(),
  commitFile: vi.fn(),
  threads: vi.fn(),
}));
const useCoreClient = vi.hoisted(() => vi.fn());
vi.mock('../../app/core-client', () => ({ useCoreClient }));

const recordedAt = '2026-10-17T01:00:00.000Z';
const actor = { kind: 'user' as const, id: 'usr_00000000-0000-7000-8000-000000000001' };
const first = ArtifactSchema.parse({
  id: 'ar_00000000-0000-7000-8000-000000000002',
  workspaceId: 'ws_00000000-0000-7000-8000-000000000003',
  threadId: null,
  turnId: null,
  kind: 'file',
  title: 'Retained report',
  status: 'ready',
  summary: null,
  version: 1,
  content: { format: 'markdown', body: '# Exact first version\n' },
  contentDigest: `sha256:${'a'.repeat(64)}`,
  lastMutationRequestId: 'req_first',
  origin: {
    kind: 'imported',
    sourceKind: 'direct-import',
    sourceId: 'req_first',
    sourceDigest: `sha256:${'a'.repeat(64)}`,
    actor,
    requestId: 'req_first',
    recordedAt,
  },
  createdAt: recordedAt,
  updatedAt: recordedAt,
});
const current = ArtifactSchema.parse({
  ...first,
  version: 2,
  content: { format: 'markdown', body: '# Exact second version\n' },
  contentDigest: `sha256:${'b'.repeat(64)}`,
  lastMutationRequestId: 'req_second',
});
const firstVersion = {
  workspaceId: first.workspaceId,
  artifactId: first.id,
  artifactVersion: 1,
  parentVersion: null,
  contentDigest: first.contentDigest,
  title: first.title,
  summary: first.summary,
  actor,
  threadId: null,
  turnId: null,
  requestId: 'req_first',
  recordedAt,
};
const secondVersion = {
  ...firstVersion,
  artifactVersion: 2,
  parentVersion: 1,
  contentDigest: current.contentDigest,
  threadId: 'th_00000000-0000-7000-8000-000000000004',
  turnId: 'tu_00000000-0000-7000-8000-000000000005',
  requestId: 'req_second',
};
const clients: QueryClient[] = [];

afterEach(() => {
  for (const client of clients.splice(0)) client.clear();
});
beforeEach(() => {
  vi.clearAllMocks();
  useCoreClient.mockReturnValue({
    operations: {
      'artifact.version-list': list,
      'artifact.version-read': read,
      'artifact.read': headRead,
      'artifact.version-commit': commit,
      'thread.list': threads,
    },
    artifactFiles: {
      commitVersion: commitFile,
      browserDownloadUrl: (input: { artifactId: string; artifactVersion: number }) =>
        `/download/${input.artifactId}/${input.artifactVersion}`,
    },
  });
  list.mockResolvedValue({ items: [firstVersion, secondVersion] });
  read.mockResolvedValue({ artifact: first, version: firstVersion });
  headRead.mockResolvedValue(current);
  threads.mockResolvedValue({
    items: [
      {
        id: secondVersion.threadId,
        name: 'Report discussion',
        visibility: 'workspace',
        status: 'active',
      },
    ],
  });
  commit.mockRejectedValue(new TypeError('uncertain private transport failure'));
  commitFile.mockRejectedValue(new Error('uncertain private transport failure'));
});

/** Mounts real query state around controlled exact-version operations. */
function mount(artifact = current) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(client);
  const onVersionChange = vi.fn();
  const content = (artifact: typeof current) => (
    <QueryClientProvider client={client}>
      <ArtifactVersionHistory
        currentArtifact={artifact}
        disabled={false}
        onVersionChange={onVersionChange}
      />
    </QueryClientProvider>
  );
  const view = renderForm(content(artifact));
  return {
    ...view,
    client,
    onVersionChange,
    showHead: (next: typeof current) => view.rerender(content(next)),
  };
}

function supplyFileReader() {
  // JSDOM needs FileReader to supply the browser Blob byte-read method.
  Object.defineProperty(Blob.prototype, 'arrayBuffer', {
    configurable: true,
    value: function (this: Blob) {
      return new Promise<ArrayBuffer>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as ArrayBuffer);
        reader.onerror = () => reject(reader.error);
        reader.readAsArrayBuffer(this);
      });
    },
  });
}
function advanceHead() {
  const advanced = ArtifactSchema.parse({
    ...current,
    version: 3,
    content: { format: 'markdown', body: '# Another committed version' },
    contentDigest: `sha256:${'c'.repeat(64)}`,
    lastMutationRequestId: 'req_third',
  });
  list.mockResolvedValue({
    items: [
      firstVersion,
      secondVersion,
      {
        ...secondVersion,
        artifactVersion: 3,
        parentVersion: 2,
        contentDigest: advanced.contentDigest,
        requestId: 'req_third',
      },
    ],
  });
  headRead.mockResolvedValue(advanced);
  return advanced;
}

describe('Artifact version history', () => {
  it('keeps an unknown commit frozen when another version becomes the current head', async () => {
    const view = mount();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Create next version' }));
    await user.click(await screen.findByRole('button', { name: /Publishing conversation/ }));
    await user.click(await screen.findByRole('option', { name: 'Report discussion' }));
    await user.click(screen.getByRole('button', { name: 'Save new version' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(unknownOutcome.version);
    const attempted = structuredClone(commit.mock.calls[0]);
    const advanced = advanceHead();
    view.showHead(advanced);
    await user.click(await screen.findByRole('button', { name: 'View version 3' }));
    const headReads = headRead.mock.calls.length;
    await lookAgain(user);
    await screen.findByText('Current version: 3.');
    expect(commit).toHaveBeenCalledOnce();
    await waitFor(() => expect(headRead.mock.calls.length).toBeGreaterThan(headReads));
    expect(
      screen.queryByRole('button', { name: 'Use version 3 as parent' })
    ).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save new version' })).toBeDisabled();
    await repeatChange(user);
    await waitFor(() => expect(commit).toHaveBeenCalledTimes(2));
    expect(commit.mock.calls[1]).toEqual(attempted);
    expect(commit.mock.calls[1][0].expectedArtifactVersion).toBe(2);
  });

  it('streams exact selected replacement bytes with their digest under the retained parent', async () => {
    supplyFileReader();
    mount();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Create next version' }));
    await user.click(await screen.findByRole('button', { name: /Publishing conversation/ }));
    await user.click(await screen.findByRole('option', { name: 'Report discussion' }));
    const file = new File([new Uint8Array([0, 255, 128, 13, 10])], 'replacement.bin', {
      type: 'application/octet-stream',
    });
    await user.upload(document.querySelector('input[type="file"]') as HTMLInputElement, file);
    await user.click(screen.getByRole('button', { name: 'Save new version' }));
    await waitFor(() => expect(commitFile).toHaveBeenCalledTimes(1));
    expect(commitFile.mock.calls[0]).toEqual([
      expect.objectContaining({
        workspaceId: current.workspaceId,
        artifactId: current.id,
        threadId: secondVersion.threadId,
        expectedArtifactVersion: 2,
        byteLength: 5,
        mediaType: 'application/octet-stream',
        contentDigest: 'sha256:6171db06a1c89b1ff8ab77e479d5df976ccd88a7b63567b4b18f413649e12ff3',
      }),
      file,
    ]);
    expect(commit).not.toHaveBeenCalled();
  });

  it('renders binary originals as metadata and exact downloads without a text preview', async () => {
    mount(
      ArtifactSchema.parse({
        ...current,
        content: { format: 'file', mediaType: 'application/octet-stream', byteLength: 5 },
      })
    );
    expect(await screen.findByText('5 bytes')).toBeInTheDocument();
    expect(screen.queryByText('application/octet-stream')).not.toBeInTheDocument();
    expect(screen.queryByText('# Exact second version')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Download original' })).toHaveAttribute(
      'href',
      `/download/${current.id}/2`
    );
    await userEvent.click(screen.getByRole('button', { name: /^details$/i }));
    expect(screen.getByText('application/octet-stream')).toBeInTheDocument();
  });

  it('requires a current read and explicit parent choice after a version conflict', async () => {
    commit.mockRejectedValue(await coreFailure(409, 'conflict', 'private conflict'));
    mount();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Create next version' }));
    await user.click(await screen.findByRole('button', { name: /Publishing conversation/ }));
    await user.click(await screen.findByRole('option', { name: 'Report discussion' }));
    await user.click(screen.getByRole('button', { name: 'Save new version' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The artifact changed.');
    expect(screen.queryByRole('button', { name: repeatLabel })).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Use version 2 as parent' })
    ).not.toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Version content' })).toHaveValue(
      current.content.format === 'file' ? '' : current.content.body
    );
    await user.click(screen.getByRole('button', { name: 'Refresh current version' }));
    await user.click(await screen.findByRole('button', { name: 'Use version 2 as parent' }));
    expect(screen.getByRole('button', { name: 'Save new version' })).toBeEnabled();
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it('sends pasted Version content with blank lines and a trailing newline', async () => {
    mount();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Create next version' }));
    await user.clear(await screen.findByRole('textbox', { name: 'Version content' }));
    const body = '# Summary\n\n  Ready.\n';
    await user.paste(body);
    await user.click(screen.getByRole('button', { name: /Publishing conversation/ }));
    await user.click(await screen.findByRole('option', { name: 'Report discussion' }));
    await user.click(screen.getByRole('button', { name: 'Save new version' }));
    await waitFor(() => expect(commit).toHaveBeenCalledOnce());
    expect(commit.mock.calls[0][0].content.body).toBe(body);
  });

  it('retains the edited next-version draft and retries an uncertain commit with the same request', async () => {
    mount();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Create next version' }));
    const content = await screen.findByRole('textbox', { name: 'Version content' });
    await user.clear(content);
    await user.type(content, '# Explicit next version');
    await user.click(screen.getByRole('button', { name: /Publishing conversation/ }));
    await user.click(await screen.findByRole('option', { name: 'Report discussion' }));
    await user.click(screen.getByRole('button', { name: 'Save new version' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(unknownOutcome.version);
    const attempted = structuredClone(commit.mock.calls[0]);
    expect(alert).not.toHaveTextContent('private transport');
    expect(content).toHaveValue('# Explicit next version');
    expect(screen.getByRole('button', { name: 'Save new version' })).toBeDisabled();
    await repeatChange(user);
    await waitFor(() => expect(commit).toHaveBeenCalledTimes(2));
    expect(commit.mock.calls[1]).toEqual(attempted);
    expect(commit.mock.calls[0][0]).toMatchObject({
      workspaceId: current.workspaceId,
      artifactId: current.id,
      threadId: secondVersion.threadId,
      expectedArtifactVersion: 2,
      content: { format: 'markdown', body: '# Explicit next version' },
    });
  });

  it('inspects exact retained content and provenance without changing the current head', async () => {
    const view = mount();
    expect(await screen.findByText('Current head: version 2')).toBeInTheDocument();
    expect(await screen.findByText('# Exact second version')).toBeInTheDocument();
    expect(screen.getByText('Version 1', { exact: true })).toBeInTheDocument();
    expect(screen.getByText(actor.id)).toBeInTheDocument();
    expect(screen.getByText(secondVersion.turnId)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'View version 1' }));
    expect(await screen.findByText('# Exact first version')).toBeInTheDocument();
    expect(screen.queryByText('# Exact second version')).not.toBeInTheDocument();
    expect(screen.getByText('No parent')).toBeInTheDocument();
    expect(screen.queryByText(first.contentDigest)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /^details$/i }));
    expect(screen.getByText(first.contentDigest)).toBeInTheDocument();
    expect(screen.getByText(recordedAt)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Download original' })).toHaveAttribute(
      'href',
      `/download/${first.id}/1`
    );
    expect(read).toHaveBeenCalledWith({
      workspaceId: first.workspaceId,
      artifactId: first.id,
      artifactVersion: 1,
    });
    expect(view.onVersionChange).toHaveBeenLastCalledWith(1, true);
    expect(screen.getByText('Current head: version 2')).toBeInTheDocument();
  });

  it('does not let a late historical read replace a newly selected version', async () => {
    let settle!: (value: { artifact: typeof first; version: typeof firstVersion }) => void;
    read.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          settle = resolve;
        })
    );
    mount();
    await userEvent.click(await screen.findByRole('button', { name: 'View version 1' }));
    await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    expect(screen.queryByText('# Exact second version')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'View version 2' }));
    expect(await screen.findByText('# Exact second version')).toBeInTheDocument();
    await act(async () => settle({ artifact: first, version: firstVersion }));
    expect(screen.queryByText('# Exact first version')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Download original' })).toHaveAttribute(
      'href',
      `/download/${current.id}/2`
    );
  });

  it('hides retained bytes and download when current history access fails, then retries the read', async () => {
    const view = mount();
    await userEvent.click(await screen.findByRole('button', { name: 'View version 1' }));
    expect(await screen.findByText('# Exact first version')).toBeInTheDocument();
    list.mockRejectedValue(
      new ApiCallError(403, 'private denial', { code: 'workspace_access_denied' })
    );
    await act(async () => {
      await view.client.invalidateQueries({ queryKey: ['artifact-versions'] });
    });
    expect(await screen.findByRole('alert')).toHaveTextContent('Access denied.');
    expect(screen.queryByText('# Exact first version')).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Download original' })).not.toBeInTheDocument();
    expect(screen.queryByText('private denial')).not.toBeInTheDocument();
    list.mockResolvedValue({ items: [firstVersion, secondVersion] });
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('# Exact first version')).toBeInTheDocument();
  });

  it('refuses a current-head substitution for a requested historical version', async () => {
    read.mockResolvedValue({ artifact: current, version: secondVersion });
    mount();
    await userEvent.click(await screen.findByRole('button', { name: 'View version 1' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load that version.");
    expect(screen.queryByText('# Exact second version')).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Download original' })).not.toBeInTheDocument();
  });

  it('withholds inline text over 1 MB and keeps the exact download action', async () => {
    const large = 'x'.repeat(1_000_001);
    mount(
      ArtifactSchema.parse({
        ...current,
        content: { format: 'markdown', body: large },
      })
    );
    expect(await screen.findByRole('link', { name: 'Open output' })).toHaveAttribute(
      'href',
      `/download/${current.id}/2`
    );
    expect(screen.queryByText(large)).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Download original' })).toHaveAttribute(
      'href',
      `/download/${current.id}/2`
    );
  });

  it('withholds an image over 1 MB and keeps the exact download action', async () => {
    mount(
      ArtifactSchema.parse({
        ...current,
        content: { format: 'file', mediaType: 'image/png', byteLength: 1_000_001 },
      })
    );
    expect(await screen.findByRole('link', { name: 'Open output' })).toHaveAttribute(
      'href',
      `/download/${current.id}/2`
    );
    expect(screen.queryByRole('img', { name: current.title })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Download original' })).toHaveAttribute(
      'href',
      `/download/${current.id}/2`
    );
  });
});

it.each(['text', 'file'])(
  'shows the sent version while its answer is missing, also after coming back (%s)',
  async (kind) => {
    const user = userEvent.setup();
    const view = mount();
    await user.click(await screen.findByRole('button', { name: 'Create next version' }));
    await user.click(await screen.findByRole('button', { name: /Publishing conversation/ }));
    await user.click(await screen.findByRole('option', { name: 'Report discussion' }));
    const chosen = kind === 'file';
    const write = chosen ? commitFile : commit;
    const file = new File([new Uint8Array([0, 255, 128, 13, 10])], 'field-notes.bin', {
      type: 'application/octet-stream',
    });
    const text = 'Edited from the second version';
    if (chosen) {
      supplyFileReader();
      await user.upload(document.querySelector('input[type=file]') as HTMLInputElement, file);
    } else {
      const content = screen.getByLabelText('Version content');
      await user.clear(content);
      await user.type(content, text);
    }
    await user.click(screen.getByRole('button', { name: 'Save new version' }));
    await screen.findByText(unknownOutcome.version);
    const original = structuredClone(write.mock.calls[0]![0]);
    expect(original).toMatchObject({
      artifactId: current.id,
      expectedArtifactVersion: 2,
      threadId: secondVersion.threadId,
      requestId: expect.any(String),
    });
    if (chosen) expect(write.mock.calls[0]![1]).toBe(file);
    else expect(original.content.body).toBe(text);
    view.unmount();
    mount(advanceHead());
    await user.click(await screen.findByRole('button', { name: 'Create next version' }));
    expect(await screen.findByText(unknownOutcome.version)).toBeVisible();
    expect(screen.getByText(/^Parent: version 2\./)).toBeVisible();
    const conversation = screen.getByRole('button', { name: /Publishing conversation/ });
    expect(conversation).toHaveTextContent('Report discussion');
    expect(conversation).toBeDisabled();
    if (chosen) {
      expect(screen.getByText(/field-notes\.bin/)).toBeVisible();
      for (const button of screen.queryAllByRole('button', { name: 'Remove replacement file' }))
        expect(button).toBeDisabled();
    } else {
      expect(screen.getByLabelText('Version content')).toHaveValue(text);
      expect(screen.getByLabelText('Version content')).toBeDisabled();
    }
    expect(screen.getByRole('button', { name: 'Save new version' })).toBeDisabled();
    expect(write).toHaveBeenCalledOnce();
    await repeatChange(user);
    await waitFor(() => expect(write).toHaveBeenCalledTimes(2));
    expect(write.mock.calls[1]).toEqual(chosen ? [original, file] : [original]);
    if (chosen) expect(write.mock.calls[1]![1]).toBe(file);
  }
);

checkForms(
  [true, false].map(
    (file): FormCheck => ({
      id: file ? 'File version' : 'Text version',
      operation: file ? 'artifact.version-file-commit' : 'artifact.version-commit',
      oneField: true,
      async open(user, oneField) {
        const write = file ? commitFile : commit;
        write.mockImplementation(async (input) => {
          const version = input.expectedArtifactVersion + 1;
          const { workspaceId, contentDigest = current.contentDigest } = input;
          return {
            artifact: { workspaceId, id: input.artifactId, version, contentDigest },
            version: {
              workspaceId,
              artifactId: input.artifactId,
              artifactVersion: version,
              parentVersion: input.expectedArtifactVersion,
              requestId: input.requestId,
              threadId: input.threadId,
              contentDigest,
            },
          };
        });
        const other = 'th_00000000-0000-7000-8000-000000000005';
        threads.mockResolvedValue({
          items: [
            {
              id: secondVersion.threadId,
              name: 'Report discussion',
              visibility: 'workspace',
              status: 'active',
            },
            { id: other, name: 'Editorial notes', visibility: 'workspace', status: 'active' },
          ],
        });
        if (file) supplyFileReader();
        const mounted = mount();
        await user.click(await screen.findByRole('button', { name: 'Create next version' }));
        const title = textField(user, 'Version title');
        const summary = textField(user, 'Version summary');
        const body = textField(user, 'Version content');
        const picker = () => screen.getByRole('button', { name: /Publishing conversation/ });
        const format = () => screen.getByRole('button', { name: /Version format/ });
        let parent = 2;
        let supplied: File | undefined;
        return {
          visit: {
            mounted,
            fields: () => [
              title.field(),
              summary.field(),
              picker(),
              ...(file ? [] : [body.field(), format()]),
            ],
            async reopen() {
              if (!screen.queryByLabelText('Version title'))
                await user.click(
                  await screen.findByRole('button', { name: 'Create next version' })
                );
            },
            check() {
              if (file) expect(screen.getByText(/alpha\.txt/)).toBeVisible();
            },
          },
          calls: write.mock.calls,
          write: write,
          async after(lost) {
            if (oneField) {
              mounted.showHead(advanceHead());
              await user.click(await screen.findByRole('button', { name: 'View version 3' }));
              const refresh = await screen.findByRole('button', {
                name: 'Refresh current version',
              });
              await waitFor(() => expect(refresh).toBeEnabled());
              await user.click(refresh);
              await waitFor(() => expect(headRead.mock.calls.length).toBeGreaterThan(1));
              const choose = await screen.findByRole('button', { name: 'Use version 3 as parent' });
              expect(screen.getByRole('button', { name: 'Save new version' })).toBeDisabled();
              expect(write).toHaveBeenCalledTimes(1);
              await user.click(choose);
              parent = 3;
              expect(title.read()).toBe('Initial version');
            } else if (!lost) {
              await user.click(
                await screen.findByRole('button', { name: 'Refresh current version' })
              );
              await user.click(
                await screen.findByRole('button', { name: 'Use version 2 as parent' })
              );
            }
          },
          async fill(pass) {
            await title.fill(pass === 1 ? 'Initial version' : 'Later version');
            if (oneField && pass === 2) {
              expect(summary.read()).toBe('Initial summary');
              if (!file) expect(body.read()).toBe('First report');
            }
            if (!oneField || pass === 1) {
              await summary.fill(pass === 1 ? 'Initial summary' : 'Later summary');
              await user.click(picker());
              await user.click(
                await screen.findByRole('option', {
                  name: pass === 1 ? 'Report discussion' : 'Editorial notes',
                })
              );
              if (file) {
                supplied = new File(
                  [pass === 1 ? 'alpha' : 'beta'],
                  pass === 1 ? 'alpha.txt' : 'beta.txt',
                  { type: 'text/plain' }
                );
                await user.upload(
                  document.querySelector('input[type=file]') as HTMLInputElement,
                  supplied
                );
              } else {
                await user.click(format());
                await user.click(
                  await screen.findByRole('option', {
                    name: pass === 1 ? 'Plain text' : 'Markdown',
                  })
                );
                await body.fill(pass === 1 ? 'First report' : '# Later report');
              }
            }
            expect(picker()).toHaveTextContent(
              pass === 1 || oneField ? 'Report discussion' : 'Editorial notes'
            );
            if (file)
              expect(
                screen.getByText(pass === 1 || oneField ? /alpha\.txt/ : /beta\.txt/)
              ).toBeVisible();
            else
              expect(format()).toHaveTextContent(
                pass === 1 || oneField ? 'Plain text' : 'Markdown'
              );
          },
          read() {
            const common = {
              workspaceId: current.workspaceId,
              artifactId: current.id,
              expectedArtifactVersion: parent,
              title: title.read(),
              summary: summary.read(),
              threadId: picker().textContent?.includes('Editorial notes')
                ? other
                : secondVersion.threadId,
            };
            if (!file)
              return {
                ...common,
                content: {
                  format: format().textContent?.includes('Plain text') ? 'text' : 'markdown',
                  body: body.read(),
                },
              };
            const alpha = !!screen.queryByText(/alpha\.txt/);
            return {
              ...common,
              byteLength: alpha ? 5 : 4,
              mediaType: 'text/plain',
              contentDigest: alpha
                ? 'sha256:8ed3f6ad685b959ead7022518e1af76cd816f8e8ec7ccdda1ed4018e8f2223f8'
                : 'sha256:f44e64e75f3948e9f73f8dfa94721c4ce8cbb4f265c4790c702b2d41cfbf2753',
            };
          },
          request([command, upload]) {
            if (file) expect(upload).toBe(supplied);
            const { requestId, ...input } = command as { requestId: string };
            return { requestId, input };
          },
          press: () => user.click(screen.getByRole('button', { name: 'Save new version' })),
        };
      },
    })
  ),
  { revisit: true }
);
