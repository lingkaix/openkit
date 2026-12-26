import {
  AbortNanoHostTransportRotationResponseSchema,
  HOST_FENCE_OPERATION_DEFINITIONS,
  type NanoHostTransportTokenRecord,
  type OperationOutput,
} from '@openkit/app-api-schemas';
import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { focusManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { HostsScreen } from './HostsScreen';

type Facts = OperationOutput<'nanohost.fence-read'>;

const DAY_MS = 86_400_000;
const inDays = (days: number) => new Date(Date.now() + days * DAY_MS).toISOString();
const id = (kind: string, n: number) =>
  `${kind}_00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;

const token = (n: number, change: Partial<NanoHostTransportTokenRecord> = {}) => ({
  tokenId: id('nhtok', n),
  ownerNanoHostIdentityId: 'host-1',
  tokenType: 'nanohost-transport' as const,
  scope: 'nanohost-transport' as const,
  deploymentId: id('dep', 1),
  status: 'active' as const,
  issuedAt: inDays(-n),
  expiresAt: inDays(30),
  revokedAt: null,
  predecessorTokenId: null,
  rotationOverlapExpiresAt: null,
  responsibleServerAdminActorId: id('usr', 1),
  lastUsedAt: null,
  lastUsedChannel: null,
  lastUsedSource: null,
  ...change,
});

const turn = { workspaceId: id('ws', 1), threadId: id('th', 1), turnId: id('tu', 1) };
const none = { count: 0, items: [] };

/** An answer in the form that Core promises. */
const facts = (change: Partial<Facts> = {}): Facts =>
  HOST_FENCE_OPERATION_DEFINITIONS['nanohost.fence-read'].outputSchema.parse({
    hostId: 'host-1',
    state: 'unreachable',
    isConfigured: true,
    lastContactAt: inDays(-1),
    notice: null,
    refusal: null,
    expectedRevision: 41,
    ends: {
      ...{ turns: none, sandboxes: none, threadStorages: none, storagesInRemoval: none },
      transportTokens: 1,
    },
    ...change,
  });

function show({
  tokens = [token(1)],
  canManage = true,
  ...operations
}: {
  tokens?: NanoHostTransportTokenRecord[];
  canManage?: boolean;
  [operation: string]: unknown;
}) {
  const client = {
    operations: {
      'credential.list': vi.fn(async () => ({
        canManageServerCredentials: canManage,
        items: tokens.map((record) => ({
          ...{ kind: 'nanohost-transport' as const, id: record.tokenId, record },
        })),
      })),
      'nanohost.fence-read': vi.fn(async () => facts()),
      ...operations,
    },
  } as unknown as CoreClient;
  render(
    <MemoryRouter>
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <CoreClientProvider client={client}>
          <HostsScreen />
        </CoreClientProvider>
      </QueryClientProvider>
    </MemoryRouter>
  );
  return client.operations as unknown as Record<string, ReturnType<typeof vi.fn>>;
}

const host = (hostId = 'host-1') => screen.findByRole('region', { name: `Host ${hostId}` });
const press = async (name: string) => {
  const button = await screen.findByRole('button', { name });
  await waitFor(() => expect(button).toBeEnabled());
  await userEvent.click(button);
};

/** Opens the decision, gives the word that the machine cannot run again, and sends it. */
async function endForGood() {
  await press('End for good');
  await userEvent.click(screen.getByRole('switch', { name: 'This machine can never run again' }));
  await press('End the Host for good');
}

describe('What an administrator sees of the Hosts', () => {
  it('shows each Host that has a Token with what NanoCore says about it, and controls only where they apply', async () => {
    show({
      tokens: [
        token(1),
        token(2, {
          ownerNanoHostIdentityId: 'host-ended',
          status: 'revoked',
          revokedAt: inDays(-1),
        }),
        token(3, { ownerNanoHostIdentityId: 'host-new' }),
        token(4, { ownerNanoHostIdentityId: 'host-other' }),
      ],
      'nanohost.fence-read': vi.fn(async ({ hostId }: { hostId: string }) => {
        if (hostId === 'host-new')
          throw new ApiCallError(404, 'NanoCore has no record of this NanoHost.', {
            code: 'not_found',
          });
        if (hostId === 'host-ended') return facts({ hostId, state: 'fenced', isConfigured: false });
        return facts({ hostId, isConfigured: hostId === 'host-1' });
      }),
    });
    const controls = async (hostId: string, text: string) => {
      const region = await host(hostId);
      await within(region).findByText(text);
      return within(region)
        .getAllByRole('button')
        .map((button) => button.textContent);
    };
    expect(await controls('host-1', 'Not reachable')).toEqual([
      ...['Read again', 'Replace Token', 'Issue a new Token', 'Sign out', 'End for good'],
    ]);
    expect(await controls('host-other', 'Not reachable')).toEqual(['Read again', 'End for good']);
    expect(await controls('host-new', 'Never connected')).toEqual(['Issue a new Token']);
    const ended = await host('host-ended');
    await within(ended).findByText('Ended for good');
    expect(within(ended).queryAllByRole('button')).toEqual([]);
  });

  it('shows no Host and no control to a person who is not an administrator', async () => {
    const operations = show({ canManage: false });
    expect(await screen.findByText('Access denied')).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(operations['nanohost.fence-read']).not.toHaveBeenCalled();
  });

  it('enrolls the first Host after the administrator types its configured name, and says what is still to do', async () => {
    const operations = show({
      tokens: [],
      'nanohost.enroll': vi.fn(async () => ({ identityId: 'host-1', targetSlot: 'A' })),
    });
    expect(await screen.findByText('No Host is enrolled')).toBeInTheDocument();
    await press('Enroll a Host');
    const dialog = screen.getByRole('dialog', { name: 'Enroll the Host?' });
    const nameInput = within(dialog).getByRole('textbox', { name: 'Name of the Host' });
    expect(nameInput).toHaveValue('');
    expect(within(dialog).getByRole('button', { name: 'Enroll the Host' })).toBeDisabled();
    await userEvent.type(nameInput, 'host-1');
    await press('Enroll the Host');
    expect(await screen.findByText(/^NanoCore enrolled host-1/)).toHaveTextContent(
      'Start openkit-nanohost.service on its machine.'
    );
    expect(operations['nanohost.enroll']).toHaveBeenCalledExactlyOnceWith({
      hostId: 'host-1',
      targetSlot: 'A',
      expiresAt: expect.any(String),
    });
  });
});

describe('A Host that is gone for good', () => {
  it('names what ends, counts what it does not name, and never shows an unknown number as zero', async () => {
    const operations = show({
      'nanohost.fence-read': vi.fn(async () =>
        facts({
          notice: 'The last Token of this NanoHost expired.',
          ends: {
            turns: { count: 3, items: [turn] },
            sandboxes: { count: 1, items: [{ sandboxId: 'sb-1', filesNotCollected: [turn] }] },
            threadStorages: {
              count: 2,
              items: [null, 2].map((workersWithUncollectedFiles, n) => ({
                ...{ storageRef: `storage-${n}`, workspaceId: turn.workspaceId },
                ...{ threadIds: [turn.threadId], workersWithUncollectedFiles },
              })),
            },
            storagesInRemoval: none,
            transportTokens: 1,
          },
        })
      ),
      'nanohost.fence': vi.fn(async () => ({ fencedAt: inDays(0) })),
    });
    await press('End for good');
    const dialog = screen.getByRole('dialog', { name: 'End this Host for good?' });
    expect(dialog).toHaveTextContent('The last Token of this NanoHost expired.');
    expect(dialog).toHaveTextContent('3 runs that have not ended');
    expect(dialog).toHaveTextContent('and 2 more');
    expect(dialog).toHaveTextContent('Files that OpenKit does not have, from 1 run:');
    expect(dialog).toHaveTextContent('nobody knows whether files of earlier runs are only here');
    expect(dialog).toHaveTextContent('Files of 2 earlier runs are only here.');
    // Nobody ends a Host without the word that its machine cannot run again.
    expect(within(dialog).getByRole('button', { name: 'End the Host for good' })).toBeDisabled();
    await userEvent.click(within(dialog).getByRole('switch'));
    await press('End the Host for good');
    expect(await screen.findByText(/^This Host was ended for good at/)).toHaveTextContent(
      'change nanohost.identityId'
    );
    expect(operations['nanohost.fence']).toHaveBeenCalledExactlyOnceWith(
      { hostId: 'host-1', expectedRevision: 41, machineCannotRunAgain: true },
      { requestId: expect.any(String) }
    );
  });

  it('gives the reason of NanoCore when the decision is not possible now', async () => {
    show({
      'nanohost.fence-read': vi.fn(async () =>
        facts({ refusal: { code: 'nanohost_not_silent', message: 'It called a minute ago.' } })
      ),
    });
    expect(await screen.findByText('Not possible now: It called a minute ago.')).toBeVisible();
    expect(screen.getByRole('button', { name: 'End for good' })).toBeDisabled();
  });

  it('asks again on the new facts when the Host changed after the person read it', async () => {
    const operations = show({
      'nanohost.fence-read': vi
        .fn()
        .mockResolvedValueOnce(facts())
        .mockResolvedValue(facts({ expectedRevision: 42 })),
      'nanohost.fence': vi
        .fn()
        .mockRejectedValue(new ApiCallError(409, 'changed', { code: 'revision_conflict' })),
    });
    await endForGood();
    expect(await screen.findByText(/^Nothing was ended\./)).toBeInTheDocument();
    await press('End for good');
    expect(screen.getByRole('switch')).not.toBeChecked();
    await userEvent.click(screen.getByRole('switch'));
    await press('End the Host for good');
    await waitFor(() => expect(operations['nanohost.fence']).toHaveBeenCalledTimes(2));
    const [first, second] = operations['nanohost.fence']!.mock.calls;
    expect([first![0].expectedRevision, second![0].expectedRevision]).toEqual([41, 42]);
    expect(second![1].requestId).not.toBe(first![1].requestId);
  });

  it('takes the word back when the facts change while the person looks at the decision', async () => {
    show({
      'nanohost.fence-read': vi
        .fn()
        .mockResolvedValueOnce(facts())
        .mockResolvedValue(facts({ expectedRevision: 42, notice: 'It called just now.' })),
    });
    await press('End for good');
    await userEvent.click(screen.getByRole('switch'));
    act(() => focusManager.setFocused(false));
    act(() => focusManager.setFocused(true));
    await waitFor(() =>
      expect(screen.getByRole('dialog')).toHaveTextContent('It called just now.')
    );
    expect(screen.getByRole('switch')).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'End the Host for good' })).toBeDisabled();
    focusManager.setFocused(undefined);
  });

  it('says that the outcome is unknown and sends exactly the same decision again', async () => {
    const operations = show({
      'nanohost.fence-read': vi
        .fn()
        .mockResolvedValueOnce(facts())
        .mockResolvedValue(facts({ state: 'fenced', expectedRevision: 43 })),
      'nanohost.fence': vi
        .fn()
        .mockRejectedValueOnce(new TypeError('network'))
        .mockResolvedValue({ fencedAt: inDays(0) }),
    });
    await endForGood();
    expect(await screen.findByText(/^Nobody can say yet whether this Host/)).toBeInTheDocument();
    await press('Send the same decision again');
    expect(await screen.findByText(/^This Host was ended for good at/)).toBeInTheDocument();
    const [first, second] = operations['nanohost.fence']!.mock.calls;
    expect(second).toEqual(first);
  });
});

describe('The Tokens of the configured Host', () => {
  it('issues a Token into the chosen credential file and says what is still to do', async () => {
    const operations = show({
      'nanohost.token-issue': vi.fn(async () => ({ record: token(9) })),
    });
    await press('Issue a new Token');
    await userEvent.click(screen.getByRole('radio', { name: 'Slot B' }));
    await press('Issue Token');
    expect(await screen.findByText(/^NanoCore wrote a new Token for host-1/)).toHaveTextContent(
      'start openkit-nanohost.service on its machine'
    );
    const [input] = operations['nanohost.token-issue']!.mock.calls[0]!;
    expect(input.hostId).toBe('host-1');
    expect(input.targetSlot).toBe('B');
    expect(Math.round((Date.parse(input.expiresAt) - Date.now()) / DAY_MS)).toBe(90);
    expect(operations['credential.list']).toHaveBeenCalledTimes(2);
  });

  it('replaces a Token, and says that the new one expires with the old one', async () => {
    const operations = show({
      'nanohost.token-rotate': vi.fn(async () => ({
        targetSlot: 'B',
        record: token(9),
        rotatedRecord: token(1, { status: 'rotated', rotationOverlapExpiresAt: inDays(1) }),
      })),
    });
    await press('Replace Token');
    expect(screen.getByRole('dialog')).toHaveTextContent('expires when the old one does');
    await userEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Replace Token' })
    );
    expect(await screen.findByText(/^NanoCore wrote the new Token/)).toHaveTextContent('slot B');
    expect(operations['nanohost.token-rotate']).toHaveBeenCalledExactlyOnceWith({
      tokenId: id('nhtok', 1),
    });
  });

  const replaced = (overlap: string) => [
    token(1, { predecessorTokenId: id('nhtok', 2) }),
    token(2, { status: 'rotated', rotationOverlapExpiresAt: overlap }),
  ];

  it.each([
    ['works again', token(2), /^The new Token is ended\. The old Token works until /],
    [
      'was ended in the meantime',
      token(2, { status: 'revoked', revokedAt: inDays(0) }),
      /^The new Token is ended\. The old Token does not work either: it was ended .* Issue a new Token\.$/,
    ],
    [
      'expired in the meantime',
      token(2, { expiresAt: inDays(-1) }),
      /^The new Token is ended\. The old Token does not work either: it expired .* Issue a new Token\.$/,
    ],
  ])(
    'takes a replacement back by the new Token, and says that the old one %s',
    async (_name, predecessor, sentence) => {
      const operations = show({
        tokens: replaced(inDays(1)),
        'nanohost.token-rotation-abort': vi.fn(async () =>
          AbortNanoHostTransportRotationResponseSchema.parse({
            predecessor,
            successor: token(1, {
              ...{ predecessorTokenId: predecessor.tokenId, status: 'revoked' },
              revokedAt: inDays(0),
            }),
          })
        ),
      });
      await press('Keep the old Token');
      await press('End the new Token');
      expect(await screen.findByText(sentence)).toBeInTheDocument();
      expect(operations['nanohost.token-rotation-abort']).toHaveBeenCalledExactlyOnceWith({
        tokenId: id('nhtok', 1),
      });
    }
  );

  it('does not offer to take a replacement back when the old Token works no more', async () => {
    show({ tokens: replaced(inDays(-1)) });
    await screen.findByRole('button', { name: 'Replace Token' });
    expect(screen.queryByRole('button', { name: 'Keep the old Token' })).not.toBeInTheDocument();
  });

  it('reads the Tokens again after a sign-out that failed half way, and lets the administrator send sign-out again to finish', async () => {
    const ended = token(1, { status: 'revoked', revokedAt: inDays(0) });
    const list = (record: NanoHostTransportTokenRecord) => ({
      canManageServerCredentials: true,
      items: [{ kind: 'nanohost-transport', id: record.tokenId, record }],
    });
    const operations = show({
      'credential.list': vi
        .fn()
        .mockResolvedValueOnce(list(token(1)))
        .mockResolvedValue(list(ended)),
      'nanohost.decommission': vi
        .fn()
        .mockRejectedValueOnce(new ApiCallError(500, 'failed'))
        .mockResolvedValueOnce({
          identityId: 'host-1',
          revokedTokenCount: 1,
          status: 'decommissioned',
        }),
    });
    await press('Sign out');
    await press('Sign the Host out');
    expect(
      await screen.findByText(/^Nobody can say yet whether NanoCore finished signing this Host out/)
    ).toHaveTextContent('Send sign-out again');
    expect(await screen.findByText(/^Ended .* never used$/)).toBeInTheDocument();
    await press('Send sign-out again');
    expect(await screen.findByText(/^This Host is signed out\./)).toHaveTextContent(
      'NanoCore ended 1 Token and cleared both credential files.'
    );
    expect(operations['nanohost.decommission']).toHaveBeenCalledTimes(2);
    expect(operations['nanohost.decommission']).toHaveBeenNthCalledWith(1, { hostId: 'host-1' });
    expect(operations['nanohost.decommission']).toHaveBeenNthCalledWith(2, { hostId: 'host-1' });
  });

  it('treats nanohost_host_mismatch as a refusal and offers no retry button for that card', async () => {
    const mismatchMessage =
      'This request names another NanoHost than the one that Core is configured for, so nothing was changed. Compare it with the Host status or, before the first connection, with nanohost.identityId in the server configuration, then send the request for that Host.';
    const operations = show({
      'nanohost.decommission': vi
        .fn()
        .mockRejectedValue(
          new ApiCallError(409, mismatchMessage, { code: 'nanohost_host_mismatch' })
        ),
    });
    await press('Sign out');
    await press('Sign the Host out');
    expect(await screen.findByText(mismatchMessage)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Send sign-out again' })).not.toBeInTheDocument();
    expect(operations['nanohost.decommission']).toHaveBeenCalledExactlyOnceWith({
      hostId: 'host-1',
    });
  });
});
