import { ApiCallError } from '@openkit/core-client';
import { act, fireEvent, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import {
  DECLARATION_DIGEST,
  GRANT_ID,
  pasteAndCheck,
  samplePreview,
  sampleProposal,
  setup,
  WORKSPACE_A,
} from './outside-systems-test-support';

function pendingReply() {
  let resolve!: (value: unknown) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<unknown>((accept, refuse) => {
    resolve = accept;
    reject = refuse;
  });
  return { promise, resolve, reject };
}

const button = (name: string) => screen.getByRole('button', { name });
const publicPreview = () =>
  samplePreview({ authentication: { kind: 'none' }, versionHeadersToConfirm: [] });

async function review() {
  await pasteAndCheck(sampleProposal('none'));
  await userEvent.click(screen.getByRole('switch', { name: /compared https:/i }));
  await userEvent.click(screen.getByRole('switch', { name: /confirmed each Action marked read/i }));
  await userEvent.type(screen.getByLabelText('Account label'), 'team');
  expect(button('Turn on outside system')).toBeEnabled();
}

it('keeps the reviewed inputs with a pending save and its outcome', async () => {
  const stage = pendingReply();
  setup({
    'action.connector-check': vi.fn().mockResolvedValue(publicPreview()),
    'administration.connector-stage': vi.fn().mockReturnValue(stage.promise),
  });
  await review();
  await userEvent.click(button('Turn on outside system'));
  expect(button('Check proposal')).toBeDisabled();
  expect(button('Check current state')).toBeDisabled();
  expect(screen.getByLabelText('Proposal JSON')).toBeDisabled();
  await act(async () => stage.reject(new TypeError('Disconnected')));
  expect(screen.getByText('Outcome unknown')).toBeVisible();
  expect(button('Check proposal')).toBeDisabled();
});

it('ends an unanswered save with its original ID when the second delivery is refused', async () => {
  const stage = vi
    .fn()
    .mockRejectedValueOnce(new TypeError('Disconnected'))
    .mockRejectedValueOnce(new ApiCallError(403, 'Not authorized', { code: 'forbidden' }));
  const { operations } = setup({
    'action.connector-check': vi.fn().mockResolvedValue(publicPreview()),
    'administration.connector-stage': stage,
  });
  await review();
  await userEvent.click(button('Turn on outside system'));
  const original = structuredClone(stage.mock.calls[0]![0]);
  await userEvent.click(button('Check current state'));
  await userEvent.click(await screen.findByRole('button', { name: 'Send the same request again' }));
  expect(stage.mock.calls).toEqual([[original], [original]]);
  expect(screen.getByText('Outcome unknown')).toBeVisible();
  expect(screen.getByText(new RegExp(original.requestId))).toBeVisible();
  expect(
    screen.queryByRole('button', { name: 'Send the same request again' })
  ).not.toBeInTheDocument();
  await userEvent.click(button('Stop with outcome unknown'));
  expect(button('Check proposal')).toBeEnabled();
  expect(button('Turn on outside system')).toBeDisabled();
  expect(operations['administration.connector-select']).not.toHaveBeenCalled();
});

it.each(['recovery_required', 'idempotency_key_conflict', 'different version'])(
  'withholds selection without proof of the reviewed save (%s)',
  async (code) => {
    const stage =
      code === 'different version'
        ? vi.fn().mockResolvedValue({ revision: 3, versionDigest: `sha256:${'c'.repeat(64)}` })
        : vi.fn().mockRejectedValue(new ApiCallError(409, 'Cannot confirm', { code }));
    const { operations } = setup({
      'action.connector-check': vi.fn().mockResolvedValue(publicPreview()),
      'administration.connector-stage': stage,
    });
    await review();
    await userEvent.click(button('Turn on outside system'));
    await userEvent.click(button('Check current state'));
    expect(screen.getByText('Outcome unknown')).toBeVisible();
    expect(
      screen.queryByRole('button', { name: 'Send the same request again' })
    ).not.toBeInTheDocument();
    expect(button('Stop with outcome unknown')).toBeEnabled();
    expect(operations['administration.connector-select']).not.toHaveBeenCalled();
  }
);

it('waits for a new review before accepting another confirmation', async () => {
  const check = pendingReply();
  const { operations } = setup({
    'action.connector-check': vi
      .fn()
      .mockResolvedValueOnce(publicPreview())
      .mockReturnValue(check.promise),
  });
  await review();
  await userEvent.click(button('Check proposal'));
  expect(button('Turn on outside system')).toBeDisabled();
  expect(button('Check current state')).toBeDisabled();
  await act(async () => check.resolve(publicPreview()));
  expect(screen.getByRole('switch', { name: /compared https:/i })).not.toBeChecked();
  expect(operations['administration.connector-stage']).not.toHaveBeenCalled();
});

it('keeps a checked proposal and its source together when an earlier upload finishes', async () => {
  const text = pendingReply();
  const file = new File([], 'second.json');
  const read = vi.fn().mockReturnValue(text.promise);
  Object.defineProperty(file, 'text', { value: read });
  const { operations } = setup({
    'action.connector-check': vi.fn().mockResolvedValue(publicPreview()),
  });
  const proposal = sampleProposal('none');
  const source = await screen.findByLabelText('Proposal JSON');
  fireEvent.change(source, { target: { value: JSON.stringify(proposal) } });
  fireEvent.change(screen.getByLabelText('Upload proposal JSON file'), {
    target: { files: [file] },
  });
  expect(read).toHaveBeenCalledOnce();
  await userEvent.click(button('Check proposal'));
  await userEvent.click(await screen.findByRole('switch', { name: /compared https:/i }));
  await userEvent.click(screen.getByRole('switch', { name: /confirmed each Action marked read/i }));
  await userEvent.type(screen.getByLabelText('Account label'), 'team');
  expect(button('Turn on outside system')).toBeEnabled();
  await act(async () => text.resolve(JSON.stringify({ ...proposal, entryId: 'second' })));
  expect(source).toHaveValue(JSON.stringify(proposal));
  expect(screen.queryByText(/Loaded file second/)).not.toBeInTheDocument();
  await userEvent.click(button('Turn on outside system'));
  expect(operations['administration.connector-stage']).toHaveBeenCalledWith(
    expect.objectContaining({ entryId: proposal.entryId })
  );
});

it('allows a new check when an Artifact replaces an unfinished proposal check', async () => {
  const artifact = pendingReply();
  const check = pendingReply();
  setup(
    {
      'artifact.version-read': vi.fn().mockReturnValue(artifact.promise),
      'action.connector-check': vi
        .fn()
        .mockReturnValueOnce(check.promise)
        .mockResolvedValue(publicPreview()),
    },
    `/settings/outside-systems?workspaceId=${WORKSPACE_A.id}&artifactId=source&version=2`
  );
  fireEvent.change(await screen.findByLabelText('Proposal JSON'), {
    target: { value: JSON.stringify(sampleProposal()) },
  });
  await userEvent.click(button('Check proposal'));
  await act(async () =>
    artifact.resolve({ artifact: { content: JSON.stringify(sampleProposal('none')) } })
  );
  await act(async () => check.resolve(samplePreview({ entryId: 'earlier' })));
  expect(screen.queryByText(/What earlier/)).not.toBeInTheDocument();
  expect(button('Check proposal')).toBeEnabled();
  await userEvent.click(button('Check proposal'));
  expect(await screen.findByText(/What issue-tracker/)).toBeVisible();
});

function listedRead(version = DECLARATION_DIGEST, bindingRevision = 1) {
  return vi.fn().mockResolvedValue({
    revision: 2,
    entries: [
      {
        id: 'issue-tracker',
        currentDigest: version,
        removed: false,
        binding: {
          enabled: true,
          revision: bindingRevision,
          connection: {
            kind: 'http-openapi',
            endpoint: 'https://api.example.test',
            accountId: 'team',
            workspaceIds: [WORKSPACE_A.id],
            audiences: { people: true, workers: false },
            connectionId: 'issue-tracker-main',
            connectionValues: {},
            grants: {},
          },
        },
      },
    ],
  });
}

it.each(['version', 'binding'])(
  'withholds a read when the listed %s differs from the search result',
  async (change) => {
    const { operations } = setup({
      'action.connector-check': vi.fn().mockResolvedValue(publicPreview()),
      'administration.connector-list':
        change === 'version'
          ? listedRead(`sha256:${'c'.repeat(64)}`)
          : listedRead(DECLARATION_DIGEST, 2),
    });
    await pasteAndCheck(sampleProposal('none'));
    await userEvent.click(button('Find read Actions'));
    expect(await screen.findByText(/could not verify the read destination/i)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Run read' })).not.toBeInTheDocument();
    expect(operations['action.read']).not.toHaveBeenCalled();
  }
);

// A-POL-102/104 and A-MED-16/17. A decision to read one page cannot order the next.
async function runRead(read: ReturnType<typeof vi.fn>) {
  setup({
    'action.connector-check': vi.fn().mockResolvedValue(publicPreview()),
    'administration.connector-list': listedRead(),
    'action.read': read,
  });
  await review();
  await userEvent.click(button('Find read Actions'));
  fireEvent.change(await screen.findByLabelText('Read arguments (JSON)'), {
    target: { value: JSON.stringify({ projectId: 'east' }) },
  });
  await userEvent.click(button('Run read'));
  expect(read).toHaveBeenCalledTimes(1);
}

it('marks a partial outside read incomplete without requesting another page', async () => {
  const read = vi.fn().mockResolvedValue({
    result: { items: ['first ticket'] },
    incomplete: true,
    externallyInfluenced: true,
  });
  await runRead(read);
  expect(await screen.findByText(/incomplete result/i)).toBeVisible();
  expect(screen.getByText(/first ticket/)).toBeVisible();
  expect(read).toHaveBeenCalledTimes(1);
});

it('distinguishes a new outside read from an earlier request with identical values', async () => {
  const read = vi
    .fn()
    .mockResolvedValue({ result: { items: ['one'] }, externallyInfluenced: true });
  await runRead(read);
  await userEvent.click(button('Run read'));
  expect(read).toHaveBeenCalledTimes(2);
  const requests = read.mock.calls.map(([input]) => input);
  for (const input of requests) {
    expect(input).toMatchObject({
      workspaceId: WORKSPACE_A.id,
      key: { origin: 'connector', entryId: 'issue-tracker', actionId: 'list_tickets' },
      version: DECLARATION_DIGEST,
      bindingRevision: 1,
      arguments: { projectId: 'east' },
      requestId: expect.stringMatching(/\S/),
    });
  }
  expect(requests[0].requestId).not.toBe(requests[1].requestId);
  expect(screen.getByText(new RegExp(requests[1].requestId))).toBeVisible();
});

it('keeps a waiting outside read linked to the original decision without another call', async () => {
  const threadId = 'th_00000000-0000-7000-8000-000000000040';
  const read = vi.fn().mockRejectedValue(
    new ApiCallError(409, 'Approval required', {
      code: 'approval_required',
      details: {
        workspaceId: WORKSPACE_A.id,
        threadId,
        turnId: 'tu_00000000-0000-7000-8000-000000000041',
        approvalRequestId: 'apr_00000000-0000-7000-8000-000000000042',
      },
    })
  );
  await runRead(read);
  expect(screen.getByText(/Waiting for approval\. OpenKit hasn’t contacted/i)).toBeVisible();
  expect(screen.getAllByRole('link').map((link) => link.getAttribute('href'))).toContain(
    `/w/${WORKSPACE_A.id}/t/${threadId}`
  );
  expect(read).toHaveBeenCalledTimes(1);
});

it('leaves a lost outside read reply outcome unknown with its request ID and no retry', async () => {
  const read = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
  await runRead(read);
  const requestId = read.mock.calls[0]?.[0]?.requestId;
  expect(typeof requestId).toBe('string');
  expect(screen.getByText(/outcome unknown/i)).toBeVisible();
  expect(screen.getByText(/can’t confirm whether the read finished/i)).toBeVisible();
  expect(screen.getByText(new RegExp(requestId))).toBeVisible();
  expect(read).toHaveBeenCalledTimes(1);
});

it.each(['none', 'header'] as const)(
  'requires explicit Worker supply for an outside system (%s)',
  async (auth) => {
    const workerGrant = 'grant_00000000-0000-7000-8000-000000000088';
    const grant = vi.fn().mockImplementation(async ({ connectorTarget, referenceId }) => ({
      grantId: connectorTarget.audience === 'workers' ? workerGrant : GRANT_ID,
      vaultReferenceId: referenceId,
      ownerScope: 'server',
      workspaceId: null,
      lifetime: 'server',
      status: 'active',
    }));
    const { operations } = setup({
      'action.connector-check': vi
        .fn()
        .mockResolvedValue(auth === 'none' ? publicPreview() : samplePreview()),
      'vault.server-mcp-grant-create': grant,
    });
    await pasteAndCheck(sampleProposal(auth));
    const workers = screen.getByRole('switch', { name: 'Workers' });
    expect(workers).not.toBeChecked();
    await userEvent.click(workers);
    expect(grant).not.toHaveBeenCalled();
    expect(operations['administration.connector-select']).not.toHaveBeenCalled();
    if (auth === 'header') {
      await userEvent.type(screen.getByLabelText('Secret value'), 'test-value');
      await userEvent.click(screen.getByRole('switch', { name: /declared version header/i }));
    }
    await userEvent.type(screen.getByLabelText('Account label'), 'team');
    await userEvent.click(screen.getByRole('switch', { name: /compared https:/i }));
    await userEvent.click(
      screen.getByRole('switch', { name: /confirmed each Action marked read/i })
    );
    await userEvent.click(button('Turn on outside system'));
    expect(await screen.findByText('Outside system turned on')).toBeVisible();
    const calls = grant.mock.calls.map(([input]) => input);
    expect(calls.map((input) => input.connectorTarget.audience).sort()).toEqual(
      auth === 'none' ? [] : ['people', 'workers']
    );
    if (auth === 'header') {
      expect(new Set(calls.map((input) => input.requestId)).size).toBe(2);
      for (const input of calls)
        expect(input.connectorTarget).toMatchObject({
          expectedVersion: 1,
          versionDigest: DECLARATION_DIGEST,
          slot: 'secret',
        });
    }
    expect(operations['administration.connector-select']).toHaveBeenCalledTimes(1);
    const selection = operations['administration.connector-select']!.mock.calls[0]![0].connection;
    expect(selection.audiences).toEqual({ people: true, workers: true });
    expect(selection.grants).toEqual(
      auth === 'none' ? {} : { people: { secret: GRANT_ID }, workers: { secret: workerGrant } }
    );
    expect(operations['action.read']).not.toHaveBeenCalled();
  }
);

it('keeps the saved people grant and never selects when the Workers grant reply is lost', async () => {
  const grant = vi.fn().mockImplementation(async ({ connectorTarget, referenceId }) => {
    if (connectorTarget.audience === 'workers') {
      throw new TypeError('Network connection lost');
    }
    return {
      grantId: GRANT_ID,
      vaultReferenceId: referenceId,
      ownerScope: 'server',
      workspaceId: null,
      lifetime: 'server',
      status: 'active',
    };
  });
  const { operations } = setup({
    'action.connector-check': vi.fn().mockResolvedValue(samplePreview()),
    'vault.server-mcp-grant-create': grant,
  });
  await pasteAndCheck(sampleProposal('header'));
  await userEvent.click(screen.getByRole('switch', { name: 'Workers' }));
  await userEvent.type(screen.getByLabelText('Secret value'), 'test-value');
  await userEvent.click(screen.getByRole('switch', { name: /declared version header/i }));
  await userEvent.type(screen.getByLabelText('Account label'), 'team');
  await userEvent.click(screen.getByRole('switch', { name: /compared https:/i }));
  await userEvent.click(screen.getByRole('switch', { name: /confirmed each Action marked read/i }));
  await userEvent.click(button('Turn on outside system'));

  expect(await screen.findByText('Reply lost — check current state first')).toBeVisible();
  const grantCalls = grant.mock.calls.map(([input]) => input);
  expect(grantCalls.map((input) => input.connectorTarget.audience)).toEqual(['people', 'workers']);
  expect(grantCalls[0].requestId).not.toBe(grantCalls[1].requestId);
  expect(screen.getByText(new RegExp(grantCalls[1].requestId))).toBeVisible();
  expect(operations['administration.connector-select']).not.toHaveBeenCalled();
});

it('discards a read from the earlier Workspace when selection finishes', async () => {
  const delayed = pendingReply();
  setup({
    'action.connector-check': vi.fn().mockResolvedValue(publicPreview()),
    'administration.connector-list': listedRead(),
    'action.read': vi.fn().mockReturnValue(delayed.promise),
  });
  await review();
  await userEvent.click(screen.getByRole('switch', { name: 'Finance' }));
  await userEvent.click(screen.getByRole('switch', { name: 'Operations' }));
  await userEvent.click(button('Find read Actions'));
  await userEvent.click(button('Run read'));
  await userEvent.click(button('Turn on outside system'));
  await screen.findByText('Outside system turned on');
  await act(async () => delayed.resolve({ result: { value: 'earlier result' } }));
  expect(screen.queryByText(/earlier result/)).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Run read' })).not.toBeInTheDocument();
  expect(button('Find read Actions')).toBeEnabled();
});

it.each(['search', 'result', 'denial'])('keeps a late %s out of another proposal', async (kind) => {
  const delayed = pendingReply();
  const check = vi
    .fn()
    .mockResolvedValueOnce(publicPreview())
    .mockResolvedValue(samplePreview({ entryId: 'second' }));
  const { operations } = setup({
    'action.connector-check': check,
    'administration.connector-list': listedRead(),
    [kind === 'search' ? 'action.search' : 'action.read']: vi.fn().mockReturnValue(delayed.promise),
  });
  await pasteAndCheck(sampleProposal('none'));
  await userEvent.click(button('Find read Actions'));
  if (kind !== 'search') {
    await userEvent.click(button('Run read'));
    expect(operations['action.read']).toHaveBeenCalledOnce();
    expect.soft(button('Find read Actions')).toBeDisabled();
  }
  fireEvent.change(screen.getByLabelText('Proposal JSON'), {
    target: { value: JSON.stringify({ ...sampleProposal(), entryId: 'second' }) },
  });
  await userEvent.click(button('Check proposal'));
  await screen.findByText(/What second can read/);
  await act(async () => {
    if (kind === 'denial') delayed.reject(new ApiCallError(403, 'Earlier read denied.'));
    else if (kind === 'result') delayed.resolve({ result: { value: 'earlier result' } });
    else
      delayed.resolve({
        items: [
          {
            key: {
              origin: 'connector',
              scope: { kind: 'server' },
              entryId: 'issue-tracker',
              actionId: 'first',
            },
            version: DECLARATION_DIGEST,
            bindingRevision: 1,
            effect: 'read',
          },
        ],
      });
  });
  expect(screen.queryByText(/Earlier read denied|earlier result/i)).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Run read' })).not.toBeInTheDocument();
  expect(button('Find read Actions')).toBeEnabled();
});
