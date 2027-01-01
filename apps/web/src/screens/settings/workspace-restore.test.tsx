import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { PROTOCOL_VERSION } from '@openkit/protocol';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { coreFailure } from '../../test/operation-failure';
import { leaveChange, repeatLabel, unknownOutcome } from '../../test/sent-change';
import { useWorkspaceStore } from '../workspace-store';
import { WorkspaceRestoreScreen } from './WorkspaceRestoreScreen';
import {
  BACKUP_ID as backupId,
  DAMAGE_DIGEST,
  makeExample1Preview,
  makeExample1Result,
  WORKSPACE_ID as workspaceId,
} from './workspace-restore.fixtures';

// ENG-RESTORE-WORDS-FP-1227, examples 1 and 2. Both clients must preserve each labelled fact.
const garden = {
  name: 'Garden',
  savedSecrets: 'Saved secrets stay as they are now. Since the copy: 1 withdrawn.',
  capturedAt: '2026-12-20T10:00:00.000Z',
  heading: 'Garden · copy from 20 Dec 2026 10:00 UTC · 7 days old · checked',
  before: {
    'Comes back': 'work, a deleted conversation, collected files and a link.',
    'Will be lost': 'two tasks, edits to the planting guide and the decision to hide a page.',
    'Who can see it':
      'when Garden reopens, Jo regains access and Lee loses it. Members can read the hidden page again.',
    'Not in this copy': 'one work drive, and the file behind the link.',
    'Will be reset': 'schedules pause. Permissions to use saved secrets end.',
    Kept: "today's Garden is saved as a backup.",
  },
  acknowledgement: null,
  replace: 'Replace Garden and lose later changes',
  after: {
    State: 'Garden is ready.',
    'Came back':
      'the conversation, the page, collected files and the link. Jo has access again, Lee does not.',
    'Not restored':
      'later work, the work drive and the linked file. The drive and the file may still exist elsewhere.',
    Reset: 'schedules are paused. Permissions to use saved secrets ended.',
    'Next step': 'administrator, check the page and the schedules before restarting work.',
  },
};

const studio = {
  name: 'Studio',
  savedSecrets: null,
  capturedAt: '2026-12-25T10:00:00.000Z',
  heading: 'Studio · copy from 25 Dec 2026 10:00 UTC · 2 days old · checked',
  before: {
    'Comes back': "Studio's work and encrypted secrets. The secrets need their separate key.",
    'Will be lost':
      'file “Studio-notes.txt” and any later decision to hide or forget a page. Note what matters now. This list cannot be shown again after the damaged original is sealed.',
    'Who can see it':
      'Jo and Sam can open Studio when it reopens. We cannot compare this with the present access list.',
    'Not in this copy': 'one work drive.',
    'Not known':
      'the present settings and the history of secrets cannot be read, so there may be other losses.',
    'Will be reset':
      'messaging with outside services stays blocked. Schedules pause. Permissions to use saved secrets end.',
    Kept: 'the damaged original is sealed.',
  },
  acknowledgement: 'I understand that nobody can open, download or restore the damaged original.',
  replace: 'Replace Studio and accept unknown losses',
  after: {
    State: 'Studio is ready. The damaged original is sealed.',
    'Came back': 'the saved work, for Jo and Sam.',
    'Not restored':
      'Anything newer than the copy. The damaged original is sealed, so later files can no longer be listed.',
    Reset:
      'messaging with outside services is blocked. Schedules are paused. Permissions to use saved secrets ended.',
    'Next step':
      'the owner, signed in, or an administrator reviews the secrets. We cannot tell which permissions were withdrawn since 25 Dec 10:00 UTC. The review itself gives nobody access.',
  },
};

type Example = typeof garden | typeof studio;
const requestId = '00000000-0000-4000-8000-000000000001';
const preview = 'workspace.backup-restore-preview';
const replace = 'workspace.backup-restore';
const inspect = 'workspace.recovery-inspect';
const meta = { protocolVersion: PROTOCOL_VERSION, capabilities: [], eventFamilies: [] };

// Map the approved lines to the operation replies in one place. Neither client computes losses.
function replies(example: Example) {
  const comparison = makeExample1Preview();
  const selected = comparison.selected!;
  const completed = makeExample1Result();
  const damaged = Boolean(example.acknowledgement);
  const before = example.before;
  const after = example.after;
  const digest = (digit: string) => `sha256:${digit.repeat(64)}`;
  const canonicalChoice = {
    scope: 'workspace',
    workspaceId,
    backupId,
    sourceManifestDigest: digest('a'),
    backupCapturedAt: example.capturedAt,
    targetGeneration: 1,
    targetRegistryRevision: 6,
    predecessorStatus: example.acknowledgement ? 'damaged' : 'sound',
    lossesDigest: digest('b'),
    accessChangesDigest: digest('c'),
    unknownsDigest: digest('d'),
    resetsDigest: digest('e'),
  };
  return {
    [preview]: {
      ...comparison,
      workspaceName: example.name,
      selected: {
        ...selected,
        backup: { ...selected.backup, capturedAt: example.capturedAt },
        canonicalChoice,
        ...(damaged
          ? {
              live: { ...selected.live, readable: false },
              comesBack: [
                {
                  kind: 'vault-secrets' as const,
                  change: 'returns' as const,
                  label: 'encrypted secrets',
                },
              ],
              willBeLost: [
                {
                  kind: 'file' as const,
                  change: 'lost' as const,
                  label: 'file “Studio-notes.txt”',
                },
                {
                  kind: 'knowledge-mask' as const,
                  change: 'mask-lost' as const,
                  label: 'any later decision to hide or forget a page',
                },
              ],
              access: {
                ...selected.access,
                gainedMembers: null,
                lostMembers: null,
                lostLaterMaskPageIds: null,
                restoredMaskPageIds: null,
              },
            }
          : {}),
        kept: damaged
          ? {
              kind: 'sealed_damaged_original',
              damageDigest: DAMAGE_DIGEST,
              failedChecks: ['database'],
              requiresDamageAcceptance: true,
              damageAcceptanceLabel: example.acknowledgement,
            }
          : selected.kept,
        canRestore: !damaged,
        blockers: damaged
          ? [{ code: 'live_damage_unaccepted', message: 'Accept damage separately.' }]
          : [],
        presentation: {
          header: example.heading,
          comesBack: before['Comes back'],
          willBeLost: before['Will be lost'],
          whoCanSeeIt: before['Who can see it'],
          notInThisCopy: before['Not in this copy'],
          notKnown: 'Not known' in before ? before['Not known'] : null,
          willBeReset: before['Will be reset'],
          kept: before.Kept,
          savedSecrets: example.savedSecrets,
          damageConfirmationPrompt: example.acknowledgement,
          cancelButtonLabel: 'Cancel',
          confirmButtonLabel: example.replace,
        },
      },
    },
    [inspect]: {
      ...completed,
      command: 'inspect',
      workspaceName: example.name,
      source: { ...completed.source, capturedAt: example.capturedAt },
      predecessor: damaged ? { ...completed.predecessor, kind: 'as_found' } : completed.predecessor,
      presentation: {
        header: example.heading,
        state: after.State,
        cameBack: after['Came back'],
        notRestored: after['Not restored'],
        reset: after.Reset,
        savedSecrets: example.savedSecrets,
        nextStep: after['Next step'],
      },
      nextStep: { ...completed.nextStep, summary: after['Next step'] },
    },
  };
}

function settings(example: Example, listed = true) {
  const answer = replies(example);
  const workspace = {
    id: workspaceId,
    name: example.name,
    status: 'archived',
    kind: 'general',
    counts: { threadCount: 1, artifactCount: 1, knowledgeEntryCount: 1 },
    createdAt: example.capturedAt,
    updatedAt: example.capturedAt,
  };
  const compare = vi.fn().mockResolvedValue(answer[preview]);
  const submit = vi.fn().mockResolvedValue({ ...answer[inspect], command: 'restore' });
  const client = {
    core: { meta: vi.fn().mockResolvedValue(meta) },
    operations: {
      'workspace.list': vi.fn().mockResolvedValue({
        items: listed
          ? [
              {
                workspace,
                isOwner: true,
                accessCause: 'membership',
                membershipStatus: 'active',
                registryRevision: 6,
              },
            ]
          : [],
      }),
      'workspace.read': vi.fn().mockResolvedValue(workspace),
      'credential.list': vi.fn().mockResolvedValue({ items: [], canManageServerCredentials: true }),
      [preview]: (input: { backupId?: string }) =>
        input.backupId ? compare(input) : Promise.resolve({ ...answer[preview], selected: null }),
      [replace]: submit,
      [inspect]: vi.fn().mockResolvedValue(answer[inspect]),
    },
  } as unknown as CoreClient;
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  useWorkspaceStore.getState().setCurrentWorkspaceId(workspaceId);
  render(
    <QueryClientProvider client={queryClient}>
      <CoreClientProvider client={client}>
        <MemoryRouter initialEntries={['/settings/workspace-restore']}>
          <WorkspaceRestoreScreen />
        </MemoryRouter>
      </CoreClientProvider>
    </QueryClientProvider>
  );
  const user = userEvent.setup();
  async function open() {
    if (!screen.queryByRole('button', { name: /Verified backup/ })) {
      await user.click(await screen.findByRole('button', { name: /Workspace(?! not listed)/ }));
      await user.click(
        await screen.findByRole('option', { name: `${example.name} (${workspaceId})` })
      );
    }
    await user.click(await screen.findByRole('button', { name: /Verified backup/ }));
    await user.click(await screen.findByRole('option', { name: /daily/ }));
  }
  return {
    user,
    open,
    submit,
    compare,
    queryClient,
    client,
    answer: { [preview]: answer[preview].selected },
  };
}

afterEach(() => useWorkspaceStore.setState({ currentWorkspaceId: null, selectionUserKey: null }));

function visibleLines(facts: Record<string, string>) {
  for (const [label, text] of Object.entries(facts)) {
    expect(screen.getByText(new RegExp(`^${label}:?$`))).toBeVisible();
    expect(screen.getByText(text)).toBeVisible();
  }
  expect(screen.queryByText(/^(none|no action)\.?$/i)).not.toBeInTheDocument();
}

function visibleSecrets(example: Example) {
  if (example.savedSecrets === null) {
    expect(screen.queryByText(/Saved secrets stay/)).not.toBeInTheDocument();
  } else {
    expect(screen.getByText(example.savedSecrets)).toBeVisible();
    expect(screen.queryByText(/separate key/)).not.toBeInTheDocument();
  }
}

describe.each([garden, studio])('$name restore', (example) => {
  it('defaults to Cancel, submits only the compared choice and shows who acts next', async () => {
    const { user, open, submit, compare, answer } = settings(example);
    await open();
    expect(await screen.findByText(example.heading)).toBeVisible();
    expect(compare.mock.calls[0]?.[0]).toMatchObject({ workspaceId, backupId });
    visibleLines(example.before);
    visibleSecrets(example);
    if (!example.acknowledgement) expect(screen.queryByText(/^Not known:?$/)).toBeNull();
    const cancel = screen.getByRole('button', { name: 'Cancel' });
    expect(cancel).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(submit).not.toHaveBeenCalled();
    expect(screen.queryByText(example.heading)).toBeNull();
    await open();
    const confirm = await screen.findByRole('button', { name: example.replace });
    if (example.acknowledgement) {
      expect(confirm).toBeDisabled();
      const tick = screen.getByRole('switch', { name: example.acknowledgement });
      expect(tick).not.toBeChecked();
      await user.click(tick);
    }
    expect(confirm).toBeEnabled();
    await user.click(confirm);
    expect(submit).toHaveBeenCalledTimes(1);
    const input = submit.mock.calls[0]?.[0];
    expect(input).toMatchObject({ workspaceId, backupId, requestId: expect.any(String) });
    expect(input.confirmedChoice).toEqual(answer[preview].canonicalChoice);
    expect(input).not.toHaveProperty('acknowledgeLostSafety');
    expect(await screen.findByText(example.after.State)).toBeVisible();
    visibleLines(example.after);
    visibleSecrets(example);
  });
});

it('discards a late comparison after leaving the Workspace', async () => {
  const { compare, open, submit } = settings(garden);
  let finish!: (value: ReturnType<typeof replies>[typeof preview]) => void;
  compare.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    })
  );
  await open();
  await waitFor(() => expect(compare).toHaveBeenCalled());
  act(() => useWorkspaceStore.setState({ currentWorkspaceId: null, selectionUserKey: null }));
  await act(async () => finish(replies(garden)[preview]));
  expect(screen.queryByText(garden.heading)).toBeNull();
  expect(screen.queryByText(garden.before['Who can see it'])).toBeNull();
  expect(submit).not.toHaveBeenCalled();
});

it('removes every compared fact if the administrator loses access before replacement', async () => {
  const { submit, open, user } = settings(garden);
  submit.mockRejectedValueOnce(
    new ApiCallError(403, 'Administrator access required.', { code: 'deployment_admin_required' })
  );
  await open();
  await user.click(await screen.findByRole('button', { name: garden.replace }));
  await waitFor(() => expect(screen.queryByText(garden.heading)).toBeNull());
  for (const text of Object.values(garden.before)) expect(screen.queryByText(text)).toBeNull();
  expect(screen.queryByRole('button', { name: garden.replace })).toBeNull();
  expect(screen.queryByText(garden.after.State)).toBeNull();
  expect(submit).toHaveBeenCalledTimes(1);
});

it('keeps proved facts after a failed inspection and retries only the comparison', async () => {
  const { user, open, submit, compare } = settings(studio);
  const response = replies(studio)[preview];
  const { selected } = response;
  const message = 'The present Workspace could not be inspected. Nothing was changed. Try again.';
  compare.mockResolvedValueOnce({
    ...response,
    selected: {
      ...selected,
      kept: { ...makeExample1Preview().selected!.kept, kind: 'unknown' },
      canonicalChoice: null,
      canRestore: false,
      blockers: [
        { code: 'damage_inspection_failed', message },
        {
          code: 'saved_secrets_unknown',
          message: 'Cannot establish which saved secrets would be used.',
        },
      ],
      comesBack: [],
      presentation: {
        ...selected.presentation,
        comesBack: "Studio's work.",
        kept: 'Not known.',
        savedSecrets: 'Not known.',
        damageConfirmationPrompt: null,
      },
    },
  });
  await open();
  expect(await screen.findByText(message)).toBeVisible();
  expect(screen.getByText("Studio's work.")).toBeVisible();
  expect(screen.queryByText(/separate key|Saved secrets stay/)).not.toBeInTheDocument();
  const unknowns = screen.getAllByText('Not known.');
  expect(unknowns).toHaveLength(2);
  for (const unknown of unknowns) expect(unknown).toBeVisible();
  expect(screen.queryByRole('switch')).toBeNull();
  expect(screen.getByRole('button', { name: studio.replace })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
  await user.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByRole('switch', { name: studio.acknowledgement })).not.toBeChecked();
  expect(screen.getByText(studio.before['Comes back'])).toBeVisible();
  expect(screen.queryByText('Not known.')).toBeNull();
  expect(compare.mock.calls).toEqual([[{ workspaceId, backupId }], [{ workspaceId, backupId }]]);
  expect(submit).not.toHaveBeenCalled();
});

it('releases a stale confirmation and compares again before another replacement', async () => {
  const { user, open, submit, compare } = settings(garden);
  submit.mockRejectedValueOnce(
    await coreFailure(409, 'conflict', 'stale', { reason: 'restore_choice_changed' })
  );
  await open();
  await user.click(await screen.findByRole('button', { name: garden.replace }));
  expect(await screen.findByText(/changed after review/)).toBeVisible();
  expect(screen.queryByText('Restoring Workspace…')).toBeNull();
  expect(screen.queryByText(garden.heading)).toBeNull();
  await user.click(screen.getByRole('button', { name: /try again|retry/i }));
  expect(await screen.findByText(garden.heading)).toBeVisible();
  expect(compare).toHaveBeenCalledTimes(2);
  expect(submit).toHaveBeenCalledOnce();
});

it.each([
  { code: 'workspace_damaged', message: 'Changed damage', details: undefined },
  ...[
    'saved_secrets_unknown',
    'running_work_active',
    'owner_not_active_in_captured_membership',
    'owner_inactive_on_server',
    'access_reference_invalid',
  ].map((reason) => ({ code: 'conflict', message: reason, details: { reason } })),
  {
    code: 'recovery_required',
    message: 'Inspection failed',
    details: { reason: 'live_damage_inspection_failed' },
  },
])('discards consent and compares again after $message', async ({ code, message, details }) => {
  const { user, open, submit, compare } = settings(studio);
  submit.mockRejectedValueOnce(await coreFailure(409, code, message, details));
  await open();
  await user.click(await screen.findByRole('switch', { name: studio.acknowledgement }));
  await user.click(screen.getByRole('button', { name: studio.replace }));
  if (code === 'recovery_required') {
    expect(await screen.findByText(unknownOutcome.restoreWorkspace)).toBeVisible();
    expect(screen.queryByRole('switch', { name: studio.acknowledgement })).toBeNull();
    await leaveChange(user);
    await open();
  } else {
    await screen.findByRole('alert');
    expect(screen.queryByRole('button', { name: studio.replace })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
  }
  expect(await screen.findByRole('switch', { name: studio.acknowledgement })).not.toBeChecked();
  expect(screen.getByRole('button', { name: studio.replace })).toBeDisabled();
  expect(compare).toHaveBeenCalledTimes(2);
  expect(submit).toHaveBeenCalledOnce();
});

it('requires a fresh comparison and consent to replace a damaged Workspace after a lost reply', async () => {
  const { user, open, submit, compare, answer } = settings(studio);
  submit.mockRejectedValueOnce(new TypeError('Response lost'));
  const expected = {
    workspaceId,
    backupId,
    requestId: expect.any(String),
    confirmedChoice: structuredClone(answer[preview].canonicalChoice),
    acceptDamagedState: DAMAGE_DIGEST,
  };
  await open();
  await user.click(await screen.findByRole('switch', { name: studio.acknowledgement }));
  await user.click(screen.getByRole('button', { name: studio.replace }));
  expect(await screen.findByText(unknownOutcome.restoreWorkspace)).toBeVisible();
  expect(screen.queryByText(/Response lost/)).toBeNull();
  expect(screen.queryByRole('button', { name: repeatLabel })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  expect(submit).toHaveBeenCalledExactlyOnceWith(expected);
  const firstId = submit.mock.calls[0]![0].requestId;
  await leaveChange(user);
  expect(screen.queryByText(studio.heading)).toBeNull();
  expect(screen.queryByRole('switch', { name: studio.acknowledgement })).toBeNull();
  await open();
  const tick = await screen.findByRole('switch', { name: studio.acknowledgement });
  expect(compare).toHaveBeenCalledTimes(2);
  expect(tick).not.toBeChecked();
  const replace = screen.getByRole('button', { name: studio.replace });
  expect(replace).toBeDisabled();
  await user.click(tick);
  await user.click(replace);
  expect(await screen.findByText(studio.after.State)).toBeVisible();
  expect(submit).toHaveBeenCalledTimes(2);
  expect(submit.mock.calls[1]![0]).toEqual(expected);
  expect(submit.mock.calls[1]![0].requestId).not.toBe(firstId);
});

it('discards a pending comparison when a fresh administration check denies access', async () => {
  const { compare, open, client, queryClient } = settings(garden);
  let finish!: (response: ReturnType<typeof replies>[typeof preview]) => void;
  compare.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    })
  );
  await open();
  expect(compare).toHaveBeenCalledOnce();
  vi.mocked(client.operations['credential.list']).mockRejectedValueOnce(
    new ApiCallError(403, 'Denied')
  );
  await act(async () => {
    await queryClient.refetchQueries();
  });
  expect(await screen.findByText('Access denied')).toBeVisible();
  await act(async () => finish(replies(garden)[preview]));
  expect(screen.queryByText(garden.heading)).toBeNull();
  expect(screen.queryByText(garden.before['Who can see it'])).toBeNull();
});

it('compares an unlisted Workspace by ID and forgets damage consent when the ID changes', async () => {
  const { user, compare, submit } = settings(studio, false);
  await user.click(await screen.findByRole('button', { name: 'Workspace not listed?' }));
  const field = screen.getByRole('textbox', { name: 'Workspace ID' });
  await user.type(field, workspaceId);
  await user.click(screen.getByRole('button', { name: 'Show backups' }));
  await user.click(await screen.findByRole('button', { name: /Verified backup/ }));
  await user.click(await screen.findByRole('option', { name: /daily/ }));
  expect(compare).toHaveBeenCalledWith({ workspaceId, backupId });
  expect(await screen.findByRole('button', { name: 'Cancel' })).toHaveFocus();
  await user.click(screen.getByRole('switch', { name: studio.acknowledgement }));
  await user.clear(field);
  expect(screen.queryByText(studio.heading)).toBeNull();
  expect(screen.queryByRole('switch')).toBeNull();
  expect(submit).not.toHaveBeenCalled();
});

// Exercise the real administrator command with the same two operation replies as Web.
async function command(operation: typeof preview | typeof inspect, example: Example) {
  const answer = replies(example);
  let observed = false;
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'application/json');
    if (request.url === '/api/meta') return response.end(JSON.stringify(meta));
    if (request.url !== `/api/app/operations/${operation}` || request.method !== 'POST') {
      response.writeHead(404);
      return response.end();
    }
    observed = true;
    response.end(JSON.stringify(answer[operation]));
  });
  await new Promise<void>((ready, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', ready);
  });
  try {
    const address = server.address();
    if (!address || typeof address === 'string')
      throw new Error('Missing operation server address');
    const input =
      operation === preview
        ? { workspaceId, backupId }
        : { workspaceId, selection: { kind: 'admission', requestId } };
    const args = [
      resolve(
        dirname(fileURLToPath(import.meta.url)),
        '../../../../../skills/openkit-ops/scripts/openkit'
      ),
      'ops',
      'call',
      operation,
      '--input',
      '-',
    ];
    const result = await new Promise<{
      ok: boolean;
      data: ReturnType<typeof replies>[typeof preview | typeof inspect];
      error?: { code: string };
    }>((done, reject) => {
      const child = execFile(
        process.execPath,
        args,
        {
          timeout: 10000,
          env: {
            HOME: tmpdir(),
            OPENKIT_NANOCORE_URL: `http://127.0.0.1:${address.port}`,
            OPENKIT_NANOCORE_TOKEN: `okt_${randomUUID()}`,
          },
        },
        (error, stdout) => {
          try {
            done(JSON.parse(stdout));
          } catch {
            reject(new Error(`No command reply for ${operation} (exit ${error?.code})`));
          }
        }
      );
      child.stdin!.end(JSON.stringify(input));
    });
    expect(observed, result.error?.code).toBe(true);
    expect(result.ok, result.error?.code).toBe(true);
    const data = result.data;
    const fields = 'selected' in data ? data.selected.presentation : data.presentation;
    const facts =
      'comesBack' in fields
        ? {
            'Comes back': fields.comesBack,
            'Will be lost': fields.willBeLost,
            'Who can see it': fields.whoCanSeeIt,
            'Not in this copy': fields.notInThisCopy,
            'Not known': fields.notKnown,
            'Will be reset': fields.willBeReset,
            Kept: fields.kept,
          }
        : {
            State: fields.state,
            'Came back': fields.cameBack,
            'Not restored': fields.notRestored,
            Reset: fields.reset,
            'Next step': fields.nextStep,
          };
    return {
      heading: fields.header,
      savedSecrets: fields.savedSecrets,
      lines: Object.entries(facts)
        .filter(([, text]) => text !== null)
        .map(([label, text]) => ({ label, text })),
    };
  } finally {
    server.closeAllConnections();
    await new Promise<void>((closed) => server.close(() => closed()));
  }
}

describe.each([garden, studio])('administrator command for $name', (example) => {
  it.each([preview, inspect] as const)('keeps the approved lines of %s', async (operation) => {
    const data = await command(operation, example);
    if (operation === preview) expect(data.heading).toBe(example.heading);
    expect(data.savedSecrets).toBe(example.savedSecrets);
    const expected = operation === preview ? example.before : example.after;
    expect(data.lines).toHaveLength(Object.keys(expected).length);
    expect(Object.fromEntries(data.lines.map(({ label, text }) => [label, text]))).toEqual(
      expected
    );
  });
});
