import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readSentChanges } from '../../app/sent-change';
import { repeatLabel } from '../../test/sent-change';
import { accountAdmissionKey } from '../account/session';
import { AT, client, Harness, queryOwner, USER, WS } from '../chat/timeline/__fixtures__/tw57fix';
import { AccessTokensScreen } from './AccessTokensScreen';
import { MyAdminAccessScreen } from './MyAdminAccessScreen';

const issuedValue = 'test-only-transient-value';
const record = {
  tokenId: 'selected',
  scope: 'workspace-readonly',
  workspaceIds: [WS],
  status: 'active',
  ownerUserId: USER,
  issuedAt: AT,
  expiresAt: '2040-01-01T00:00:00.000Z',
  lastUsedAt: null,
  rotatedGraceExpiresAt: null,
};
const cache = queryOwner();
afterEach(() => {
  vi.restoreAllMocks();
  cache.clear();
});
function mount({
  admin = true,
  another = false,
  defaults = false,
  lost = false,
  delegation = false,
  enabled = false,
  owner = false,
  eligible = true,
} = {}) {
  const create = vi.fn().mockResolvedValue({ record, token: issuedValue });
  if (lost) create.mockRejectedValue(new TypeError(issuedValue));
  const rotate = vi.fn().mockResolvedValue({
    token: issuedValue,
    record: { ...record, tokenId: 'successor' },
    rotatedRecord: { ...record, rotatedGraceExpiresAt: '2030-01-01T00:00:00.000Z' },
  });
  const revoke = vi.fn().mockResolvedValue({ status: 'revoked' });
  const lookup = vi
    .fn()
    .mockResolvedValue({ displayName: 'Robin', userId: 'other-user', status: 'active' });
  const setDelegation = vi.fn(async (input) => input);
  const inventory = vi.fn().mockResolvedValue({
    canManageServerCredentials: admin,
    canManageOperationsDelegation: owner,
    items: [
      {
        kind: 'access-token',
        record: another
          ? { ...record, ownerUserId: 'other-user' }
          : delegation
            ? { ...record, scope: 'server-admin', workspaceIds: [] }
            : record,
        id: record.tokenId,
        integrationId: null,
        ...(delegation
          ? {
              operationsDelegation: {
                enabled,
                canGrant: eligible && !enabled,
                canRevoke: eligible && enabled,
              },
            }
          : {}),
      },
    ],
  });
  const change = vi.fn().mockResolvedValue({});
  const api = client({
    'caller.read': async () => ({ userId: USER, credential: { kind: 'local' } }),
    'credential.list': inventory,
    'user.lookup': lookup,
    'token.set-delegation': setDelegation,
    'credential.revoke': revoke,
    'token.create': create,
    'token.rotate': rotate,
    'token.my-admin-default': change,
    'token.my-admin-list': async () => ({
      defaultTokenId: null,
      items: [
        { ...record, scope: 'server-admin' },
        {
          ...record,
          tokenId: 'revoked',
          scope: 'server-admin',
          status: 'revoked',
          issuedAt: '2026-01-05T00:00:00.000Z',
        },
      ],
    }),
  });
  cache.setQueryData(accountAdmissionKey, { items: [{ workspace: { id: WS, name: 'Studio' } }] });
  render(
    <Harness cache={cache} api={api}>
      {defaults ? <MyAdminAccessScreen /> : <AccessTokensScreen />}
    </Harness>
  );
  return { api, create, rotate, revoke, inventory, change, setDelegation, lookup };
}
function expectTransient(api: ReturnType<typeof mount>['api']) {
  expect(JSON.stringify(readSentChanges(api))).not.toContain(issuedValue);
  for (const values of [cache.getMutationCache().getAll(), cache.getQueryCache().getAll()]) {
    expect(JSON.stringify(values.map((entry) => entry.state)).includes(issuedValue)).toBe(false);
  }
  expect(JSON.stringify([localStorage, sessionStorage]).includes(issuedValue)).toBe(false);
}
describe('Account token disclosure and authority', () => {
  it('reviews a named MCP client scope before creation and discards the value on close', async () => {
    const user = userEvent.setup();
    const { api, create } = mount();
    await user.click(await screen.findByRole('button', { name: 'Create token' }));
    await user.click(screen.getByRole('radio', { name: /Model Context Protocol/ }));
    expect(screen.queryByRole('radio', { name: 'Server administrator' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Review access' })).toBeDisabled();
    await user.click(screen.getByRole('switch', { name: `Studio (${WS})` }));
    await user.click(screen.getByRole('button', { name: 'Review access' }));
    const review = within(await screen.findByRole('dialog'));
    expect(review.getByText(new RegExp(`Read only · Studio \\(${WS}\\)`))).toBeVisible();
    expect(create).not.toHaveBeenCalled();
    await user.click(review.getByRole('button', { name: 'Confirm creation' }));
    const copy = within(await screen.findByRole('dialog', { name: 'Copy this token now' }));
    expect(copy.queryByLabelText('Issued token')).toBeNull();
    expect(create).toHaveBeenCalledExactlyOnceWith(
      {
        scope: 'workspace-readonly',
        workspaceIds: [WS],
        forMcpClient: true,
        expiresAt: expect.any(String),
      },
      { requestId: expect.any(String) }
    );
    await user.click(copy.getByRole('switch', { name: 'Reveal token' }));
    expect(copy.getByLabelText('Issued token')).toBeVisible();
    await user.click(copy.getByRole('button', { name: 'Copy' }));
    expect(await copy.findByText('Copied to clipboard.')).toBeVisible();
    expectTransient(api);
    await user.click(copy.getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.body.innerHTML.includes(issuedValue)).toBe(false);
    expectTransient(api);
  });
  it('keeps the value in the dialog after a copy failure, then clears it on Escape', async () => {
    const user = userEvent.setup();
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error(issuedValue));
    const { api } = mount();
    await user.click(await screen.findByRole('button', { name: 'Rotate' }));
    await user.click(screen.getByRole('button', { name: 'Confirm rotation' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Copy this token now' }));
    await user.click(dialog.getByRole('button', { name: 'Copy' }));
    expect(await dialog.findByRole('alert')).toHaveTextContent(/couldn't copy/i);
    expect(document.body.innerHTML.includes(issuedValue)).toBe(false);
    await user.click(dialog.getByRole('switch', { name: 'Reveal token' }));
    expect(dialog.getByLabelText('Issued token')).toBeVisible();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.body.innerHTML.includes(issuedValue)).toBe(false);
    expectTransient(api);
  });
  it.each([0, 86400])(
    'sends only the selected rotation and %i seconds of overlap',
    async (seconds) => {
      const user = userEvent.setup();
      const { api, rotate } = mount();
      await user.click(await screen.findByRole('button', { name: 'Rotate' }));
      if (seconds) await user.click(screen.getByRole('switch', { name: /24 hours/ }));
      expect(rotate).not.toHaveBeenCalled();
      await user.click(screen.getByRole('button', { name: 'Confirm rotation' }));
      expect(await screen.findByText(/previous token stops working/)).toBeVisible();
      expect(rotate).toHaveBeenCalledExactlyOnceWith(
        {
          tokenId: record.tokenId,
          graceSeconds: seconds,
        },
        { requestId: expect.any(String) }
      );
      expectTransient(api);
    }
  );
  it('requires confirmation before revoking an owned token without issuer authority', async () => {
    const user = userEvent.setup();
    const { revoke } = mount({ admin: false });
    await user.click(await screen.findByRole('button', { name: 'Revoke' }));
    expect(screen.queryByRole('button', { name: 'Create token' })).toBeNull();
    expect(revoke).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Confirm revocation' }));
    expect(await screen.findByText('Token revoked.')).toBeVisible();
    expect(revoke).toHaveBeenCalledExactlyOnceWith(
      { kind: 'access-token', id: record.tokenId },
      { requestId: expect.any(String) }
    );
  });
  it('checks inventory after an uncertain reply and retains no error material', async () => {
    const user = userEvent.setup();
    const { api, create, inventory } = mount({ lost: true });
    await user.click(await screen.findByRole('button', { name: 'Create token' }));
    await user.click(screen.getByRole('switch', { name: `Studio (${WS})` }));
    await user.click(screen.getByRole('button', { name: 'Review access' }));
    await user.click(screen.getByRole('button', { name: 'Confirm creation' }));
    expect(await screen.findByText("We don't know if the token was created.")).toBeVisible();
    expect(screen.queryByRole('button', { name: repeatLabel })).toBeNull();
    await waitFor(() => expect(inventory.mock.calls.length).toBeGreaterThan(1));
    expect(create).toHaveBeenCalledTimes(1);
    expectTransient(api);
  });
  it('clears a verified owner when the selector changes and issues only for a fresh match', async () => {
    const { lookup, create } = mount();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Create token' }));
    await user.click(screen.getByRole('switch', { name: 'Choose another owner' }));
    await user.click(screen.getByRole('switch', { name: `Studio (${WS})` }));
    const name = screen.getByLabelText('Exact display name');
    await user.type(name, 'Robin');
    const find = screen.getByRole('button', { name: 'Find account' });
    await user.click(find);
    await screen.findByText(/Verified account/);
    expect(lookup).toHaveBeenCalledWith({ selector: { displayName: 'Robin' } });
    const review = screen.getByRole('button', { name: 'Review access' });
    expect(review).toBeEnabled();
    await user.type(name, 'x');
    expect(review).toBeDisabled();
    expect(create).not.toHaveBeenCalled();
    await user.clear(name);
    await user.type(name, 'Robin');
    await user.click(find);
    await screen.findByText(/Verified account/);
    await user.click(review);
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.getByText(/Robin/)).toBeVisible();
    await user.click(dialog.getByRole('button', { name: 'Confirm creation' }));
    await screen.findByRole('dialog', { name: 'Copy this token now' });
    expect(create).toHaveBeenCalledExactlyOnceWith(
      {
        ownerUserId: 'other-user',
        scope: 'workspace-readonly',
        workspaceIds: [WS],
        forMcpClient: false,
        expiresAt: expect.any(String),
      },
      { requestId: expect.any(String) }
    );
  });
  it.each([null, 'disabled', 'different'])(
    'refuses an unavailable or mismatched owner %s',
    async (kind) => {
      const { lookup, create } = mount();
      if (kind === null) lookup.mockRejectedValueOnce(new Error('private failure'));
      else
        lookup.mockResolvedValueOnce({
          userId: 'other-user',
          displayName: kind === 'different' ? 'Other' : 'Robin',
          status: kind === 'disabled' ? 'disabled' : 'active',
        });
      const user = userEvent.setup();
      await user.click(await screen.findByRole('button', { name: 'Create token' }));
      await user.click(screen.getByRole('switch', { name: 'Choose another owner' }));
      await user.click(screen.getByRole('switch', { name: `Studio (${WS})` }));
      await user.type(screen.getByLabelText('Exact display name'), 'Robin');
      await user.click(screen.getByRole('button', { name: 'Find account' }));
      expect(await screen.findByRole('alert')).toHaveTextContent(
        /Could not verify one active account/
      );
      expect(screen.getByRole('button', { name: 'Review access' })).toBeDisabled();
      expect(document.body.textContent).not.toContain('private failure');
      expect(create).not.toHaveBeenCalled();
    }
  );
  it('requires a verified owner before exposing administrative controls on another account', async () => {
    const user = userEvent.setup();
    const { revoke } = mount({ another: true });
    const switchOwner = await screen.findByRole('switch', { name: 'Choose another owner' });
    expect(screen.queryByRole('button', { name: 'Rotate' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Revoke' })).toBeNull();
    await user.click(switchOwner);
    await user.type(screen.getByLabelText('Exact display name'), 'Robin');
    await user.click(screen.getByRole('button', { name: 'Find account' }));
    await user.click(await screen.findByRole('button', { name: 'Revoke' }));
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.getByText(/Robin/)).toBeVisible();
    expect(revoke).not.toHaveBeenCalled();
    await user.click(dialog.getByRole('button', { name: 'Confirm revocation' }));
    expect(revoke).toHaveBeenCalledExactlyOnceWith(
      { kind: 'access-token', id: record.tokenId },
      { requestId: expect.any(String) }
    );
  });
  it('issues following access without freezing the current Workspace list', async () => {
    const user = userEvent.setup();
    const { create } = mount();
    await user.click(await screen.findByRole('button', { name: 'Create token' }));
    await user.click(screen.getByRole('switch', { name: `Studio (${WS})` }));
    await user.click(screen.getByRole('radio', { name: 'Follow my Workspace access' }));
    expect(screen.queryByRole('switch', { name: `Studio (${WS})` })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Review access' }));
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.getByText(/current and future/)).toHaveTextContent(/accept your invitations/);
    await user.click(dialog.getByRole('button', { name: 'Confirm creation' }));
    await screen.findByRole('dialog', { name: 'Copy this token now' });
    expect(create).toHaveBeenCalledExactlyOnceWith(
      {
        scope: 'user',
        workspaceIds: [],
        forMcpClient: false,
        expiresAt: expect.any(String),
      },
      { requestId: expect.any(String) }
    );
  });
  it.each([false, true])(
    'confirms the exact owner operation on an existing credential with enabled=%s',
    async (enabled) => {
      const user = userEvent.setup();
      const { create, setDelegation } = mount({ owner: true, delegation: true, enabled });
      await user.click(
        await screen.findByRole('button', {
          name: enabled ? 'Withdraw operations access' : 'Grant operations access',
        })
      );
      const dialog = within(screen.getByRole('dialog'));
      expect(dialog.getByText(/manage supply/)).toHaveTextContent(/Vault secrets/);
      expect(dialog.getByText(/cannot issue administrator/)).toHaveTextContent(/human decisions/);
      expect(setDelegation).not.toHaveBeenCalled();
      await user.click(
        dialog.getByRole('button', { name: enabled ? 'Confirm withdrawal' : 'Confirm grant' })
      );
      expect(await screen.findByText(/Recorded in Audit/)).toBeVisible();
      expect(setDelegation).toHaveBeenCalledExactlyOnceWith(
        {
          enabled: !enabled,
          tokenId: record.tokenId,
        },
        { requestId: expect.any(String) }
      );
      expect(create).not.toHaveBeenCalled();
    }
  );
  it.each([
    { owner: true, eligible: false },
    { owner: false, eligible: true },
  ])(
    'withholds operations access without both current owner and token authority %#',
    async (options) => {
      const { setDelegation } = mount({ delegation: true, ...options });
      await screen.findByRole('button', { name: 'Create token' });
      expect(screen.queryByRole('button', { name: /operations access/i })).toBeNull();
      expect(setDelegation).not.toHaveBeenCalled();
    }
  );
  it('only offers a usable administrator default and keeps revoked records visible', async () => {
    const user = userEvent.setup();
    const { change } = mount({ defaults: true });
    const choose = await screen.findByRole('button', { name: 'Use as default' });
    expect(screen.getByText(/revoked/i)).toBeVisible();
    await user.click(choose);
    await waitFor(() =>
      expect(change).toHaveBeenCalledExactlyOnceWith(
        { tokenId: record.tokenId },
        { requestId: expect.any(String) }
      )
    );
  });
});
