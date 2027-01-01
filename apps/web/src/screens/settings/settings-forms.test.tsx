import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import type userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { checkForms, type FormCheck, textField } from '../../test/form-check';
import { unknownOutcome } from '../../test/sent-change';
import { useWorkspaceStore } from '../workspace-store';
import {
  baseSet,
  CODEX_ACCOUNT,
  LOGGED_IN_ACCOUNT,
  makeClient,
  makeConnectedClient,
  REV_1,
  REV_2,
} from './__fixtures__/provider-test-support';
import * as tokens from './access-tokens-test-support';
import * as recovery from './admin-recovery-test-support';
import * as admin from './administration-test-support';
import * as config from './configuration-test-support';
import { renderScreen } from './gateway-test-support';
import * as requests from './grant-requests-test-support';
import * as hosts from './hosts.fixture';
import * as channels from './my-channels-test-support';
import * as personal from './personal-vault-test-support';
import * as server from './settings-forms-support';
import * as update from './update-test-support';
import * as workspace from './vault-panel-test-support';
import * as lifecycle from './workspace-lifecycle-test-support';

type User = ReturnType<typeof userEvent.setup>;
async function choose(user: User, label: RegExp, value: string) {
  const picker = screen.getByRole('button', { name: label });
  await user.click(picker);
  await user.click(await screen.findByRole('option', { name: value }));
  expect(screen.getByRole('button', { name: label })).toHaveAccessibleName(new RegExp(value));
}

const picker = (name: RegExp) => screen.getByRole('button', { name });
const channelRows: FormCheck[] = [
  {
    id: 'channel.open',
    operation: 'channel.open',
    async open(user) {
      const { setup, listOf, mailer, press, send } = channels;
      const page = setup(listOf({ connections: [mailer] }));
      const mounted = page.show();
      const start = async () => {
        await waitFor(() => expect(channels.button('Open channel')).toBeEnabled());
        await press(page, 'Open channel');
      };
      await start();
      const place = textField(user, 'Destination address');
      return {
        visit: {
          closedWhileHeld: { notice: unknownOutcome.open, entry: 'Open channel' },
          mounted,
          reopen: start,
          fields: () => [place.field()],
        },
        calls: page.core.open.mock.calls,
        reject: (e) => page.core.open.mockRejectedValueOnce(e),
        fill: (pass) => place.fill(pass === 1 ? 'north' : 'south'),
        read: () => ({
          connection: mailer.id,
          inside: { kind: 'inbox', workspaces: null },
          place: place.read(),
        }),
        press: () => send(page, 'Start confirmation'),
        async after(lost) {
          if (lost) await start();
        },
      };
    },
  },
  {
    id: 'channel.connection-add',
    operation: 'channel.connection-add',
    async open(user) {
      const { setup, listOf, press, send, ME } = channels;
      const page = setup(listOf({ programs: listOf().programs.slice(0, 1) }));
      const mounted = page.show();
      const start = async () => {
        await waitFor(() => expect(channels.button('Add connection')).toBeEnabled());
        await press(page, 'Add connection');
      };
      await start();
      const name = textField(user, 'Name');
      return {
        visit: {
          closedWhileHeld: { notice: unknownOutcome.add, entry: 'Add connection' },
          mounted,
          reopen: start,
          fields: () => [name.field()],
        },
        calls: page.core.add.mock.calls,
        reject: (e) => page.core.add.mockRejectedValueOnce(e),
        fill: (pass) => name.fill(pass === 1 ? 'North' : 'South'),
        read: () => ({
          name: name.read(),
          owner: { kind: 'user', id: ME },
          program: 'own',
          settings: {},
        }),
        press: () => send(page, 'Add connection'),
        async after(lost) {
          if (lost) await start();
        },
      };
    },
  },
  {
    id: 'channel.update move',
    compare: true,
    operation: 'channel.update',
    async open(user) {
      const { mailer, open, setup, listOf, choose, send } = channels;
      const page = setup(
        listOf({ connections: [mailer], channels: [{ ...open, connection: mailer.id }] })
      );
      const mounted = page.show();
      const start = () => choose(page, 'channel on connection named Mailer', 'Move or start again');
      await start();
      const address = textField(user, 'Destination address');
      return {
        newer: {
          refresh: () =>
            page.become({
              channels: [
                { ...open, connection: mailer.id, outside: { place: 'hall', sender: 'alex' } },
              ],
            }),
          check: () => expect(address.read()).toBe('room-1'),
        },
        visit: {
          closedWhileHeld: {
            notice: unknownOutcome.move,
            menu: 'Actions for channel on connection named Mailer',
            entry: 'Move or start again',
          },
          mounted,
          reopen: start,
          fields: () => [address.field()],
        },
        calls: page.core.update.mock.calls,
        reject: (e) => page.core.update.mockRejectedValueOnce(e),
        fill: (pass) => address.fill(pass === 1 ? 'room-1' : 'room-2'),
        read: () => ({
          id: open.id,
          change: { kind: 'outside', connection: mailer.id, place: address.read() },
        }),
        press: () => send(page, 'Start confirmation'),
        async after(lost) {
          if (lost) await start();
        },
      };
    },
  },
  {
    id: 'channel.update inside',
    compare: true,
    operation: 'channel.update',
    async open(user) {
      const { ALPHA, BETA, open, setup, listOf, choose, send, ON_BRIDGE } = channels;
      const page = setup(
        listOf({ channels: [{ ...open, inside: { kind: 'inbox', workspaces: [ALPHA!] } }] }),
        [
          [ALPHA!, 'Alpha'],
          [BETA!, 'Beta'],
        ]
      );
      const mounted = page.show();
      const start = () => choose(page, ON_BRIDGE, 'Choose Workspaces');
      await start();
      const choices = [
        [ALPHA!, 'Alpha'],
        [BETA!, 'Beta'],
      ] as const;
      const toggle = ([id, name]: (typeof choices)[number]) =>
        screen.getByRole('switch', { name: name + ' (' + id + ')' }) as HTMLInputElement;
      return {
        newer: {
          refresh: () =>
            page.become({ channels: [{ ...open, inside: { kind: 'inbox', workspaces: null } }] }),
          check() {
            for (const c of choices) expect(toggle(c)).toBeChecked();
          },
        },
        visit: {
          closedWhileHeld: {
            notice: "We don't know if the channel was updated.",
            menu: 'Actions for ' + ON_BRIDGE,
            entry: 'Choose Workspaces',
          },
          mounted,
          reopen: start,
          fields: () => [...choices.map(toggle)],
        },
        calls: page.core.update.mock.calls,
        reject: (e) => page.core.update.mockRejectedValueOnce(e),
        async fill(pass) {
          for (const c of choices) {
            const checked = pass === 1 || c[0] === BETA;
            if (toggle(c).checked !== checked) await user.click(toggle(c));
            expect(toggle(c).checked).toBe(checked);
          }
        },
        read: () => ({
          id: open.id,
          change: {
            kind: 'inside',
            inside: {
              kind: 'inbox',
              workspaces: choices.filter((c) => toggle(c).checked).map((c) => c[0]),
            },
          },
        }),
        press: () => send(page, 'Save Workspaces'),
        async after(lost) {
          if (lost) await start();
        },
      };
    },
  },
  {
    id: 'channel.connection-update edit',
    compare: true,
    operation: 'channel.connection-update',
    oneField: true,
    async open(user, oneField) {
      const { setup, listOf, choose, send, bridge, BRIDGE } = channels;
      const page = setup(listOf());
      const mounted = page.show();
      const start = () => choose(page, BRIDGE, 'Edit settings');
      await start();
      const name = textField(user, 'Name');
      const enabled = () => screen.getByRole('switch', { name: 'Enabled' }) as HTMLInputElement;
      return {
        newer: {
          refresh: () =>
            page.become({ connections: [{ ...bridge, name: 'Elsewhere', enabled: false }] }),
          check() {
            expect(name.read()).toBe('Line one');
            expect(enabled()).not.toBeChecked();
          },
        },
        visit: {
          closedWhileHeld: {
            notice: "We don't know if the connection was updated.",
            menu: 'Actions for ' + BRIDGE,
            entry: 'Edit settings',
          },
          mounted,
          reopen: start,
          fields: () => [name.field(), enabled()],
        },
        calls: page.core.change.mock.calls,
        reject: (e) => page.core.change.mockRejectedValueOnce(e),
        async fill(pass) {
          await name.fill(pass === 1 ? 'Line one' : 'Line two');
          if (oneField) {
            expect(enabled().checked).toBe(pass === 1);
            return;
          }
          if (enabled().checked !== (pass === 2)) await user.click(enabled());
          expect(enabled().checked).toBe(pass === 2);
        },
        read: () => ({
          id: bridge.id,
          change: { kind: 'settings', name: name.read(), settings: {}, enabled: enabled().checked },
        }),
        press: () => send(page, 'Save changes'),
        async after(lost) {
          if (lost) await start();
        },
      };
    },
  },
  {
    id: 'channel.pair-propose pair-renew',
    compare: true,
    operation: 'channel.pair-propose',
    async open(user) {
      const { setup, listOf, openPair, accessTokenItem, ME, MY_GRANT, SOMEBODY, ALPHA, send } =
        channels;
      const page = setup(listOf(), [[ALPHA!, 'Alpha']], {
        pairs: { pairs: [{ ...openPair, used: 2, remaining: 0 }], offers: [] },
        credentials: { items: [accessTokenItem(MY_GRANT, ME)], canManageServerCredentials: false },
      });
      const mounted = page.show();
      const start = async () =>
        user.click(await screen.findByRole('button', { name: /^Renew limit:/ }));
      await start();
      const limit = textField(user, 'Total sends before renewal');
      let binding = openPair.binding;
      return {
        newer: {
          async refresh() {
            binding = 'bind-2';
            await page.become({
              pairs: [{ ...openPair, binding, sendLimit: 3, used: 3, remaining: 0 }],
            });
          },
          check: () => expect(limit.read()).toBe('5'),
        },
        visit: {
          closedWhileHeld: {
            notice: "We don't know if renewal was proposed.",
            entry: /^Renew limit:/,
          },
          mounted,
          reopen: start,
          fields: () => [limit.field()],
        },
        calls: page.core.pairPropose.mock.calls,
        reject: (e) => page.core.pairPropose.mockRejectedValueOnce(e),
        fill: (pass) => limit.fill(pass === 1 ? '5' : '8'),
        read: () => ({
          workspaceId: ALPHA,
          grantId: MY_GRANT,
          peerUserId: SOMEBODY,
          sendLimit: Number(limit.read()),
          replacesId: openPair.id,
          replacesBinding: binding,
        }),
        press: () => send(page, 'Propose new limit'),
        async after(lost) {
          if (lost) await start();
        },
      };
    },
  },
];

function grantRow(shared: boolean, narrow: boolean): FormCheck {
  const verb = narrow ? 'Narrow grant' : 'Create grant';
  const operation =
    (shared ? 'vault.server-mcp-grant-' : 'vault.grant-') + (narrow ? 'narrow' : 'create');
  return {
    id: operation,
    operation,
    oneField: true,
    async open(user, oneField) {
      const mounted = shared ? server.setup() : workspace.setup();
      const write = (mounted.operations as Record<string, ReturnType<typeof vi.fn>>)[operation]!;
      await screen.findByRole('button', { name: verb });
      const expiry = textField(user, shared ? 'Shared grant expiry (UTC)' : 'Grant expiry (UTC)');
      const destination =
        !shared && !narrow ? textField(user, 'Grant destination (scheme://host[:port])') : null;
      const capability = shared ? /Shared grant capability/ : /Grant capability/;
      const agent = shared ? /Shared grant Agent/ : /Grant target Agent/;
      return {
        visit: {
          mounted,
          fields: () => [
            expiry.field(),
            picker(agent),
            picker(capability),
            ...(destination ? [destination.field()] : []),
          ],
        },
        calls: write.mock.calls,
        reject: (e) => write.mockRejectedValueOnce(e),
        async fill(pass) {
          await expiry.fill(pass === 1 ? '2097-01-01T00:00:00.000Z' : '2096-01-01T00:00:00.000Z');
          if (oneField && pass === 2) {
            expect(screen.getByRole('button', { name: agent })).toHaveAccessibleName(/Reviewer/);
            expect(screen.getByRole('button', { name: capability })).toHaveAccessibleName(
              /MCP tool discovery/
            );
            if (destination) expect(destination.read()).toBe('https://one.example.com');
            return;
          }
          if (destination)
            await destination.fill(
              pass === 1 ? 'https://one.example.com' : 'https://two.example.com'
            );
          await choose(user, agent, pass === 1 ? 'Reviewer' : 'No new restriction');
          await choose(
            user,
            capability,
            pass === 1
              ? shared
                ? 'MCP tool discovery'
                : 'MCP tool discovery only'
              : shared
                ? 'MCP tool call'
                : 'MCP tool calls only'
          );
        },
        read() {
          const selected = (label: RegExp) =>
            screen.getByRole('button', { name: label }).textContent!;
          const restrictions = {
            ...(selected(agent).includes('Reviewer') ? { targetAgentId: 'agent_review' } : {}),
            targetCapabilityId: selected(capability).includes('discovery')
              ? 'mcp.list-tools'
              : 'mcp.call-tool',
            expiresAt: expiry.read(),
          };
          const scope = shared ? {} : { workspaceId: workspace.emptyPreview.workspaceId };
          return narrow
            ? {
                ...scope,
                grantId: shared ? server.GRANT_ID : workspace.grant.grantId,
                constraints: restrictions,
              }
            : {
                ...scope,
                referenceId: shared ? server.REFERENCE_ID : workspace.reference.referenceId,
                ...(destination ? { destination: destination.read() } : {}),
                ...restrictions,
              };
        },
        async after() {
          if (!oneField || !narrow) return;
          const list = (mounted.operations as Record<string, ReturnType<typeof vi.fn>>)[
            shared ? 'vault.server-mcp-reference-list' : 'vault.reference-list'
          ]!;
          const reference = 'reference' in mounted ? mounted.reference : workspace.reference;
          list.mockResolvedValue({ items: [{ ...reference, currentVersion: 2 }] });
          await user.click(
            screen.getByRole('button', {
              name: shared ? 'Refresh shared MCP secrets' : 'Refresh inventory',
            })
          );
          await screen.findAllByText(/version 2/i);
        },
        async press() {
          await user.click(screen.getByRole('button', { name: verb }));
          await user.click(await screen.findByRole('button', { name: 'Confirm' }));
        },
      };
    },
  };
}
const grants = [false, true].flatMap((shared) => [grantRow(shared, false), grantRow(shared, true)]);
checkForms([...channelRows, ...grants], { revisit: true });

const provider: FormCheck = {
  id: 'provider.create',
  operation: 'config.apply',
  oneField: true,
  async open(user, oneField) {
    const client = makeClient();
    const apply = vi.mocked(client.operations['config.apply']);
    const mounted = renderScreen(client);
    await screen.findByLabelText('Provider id');
    const id = textField(user, 'Provider id');
    const display = textField(user, 'Provider display name');
    const models = textField(user, 'Provider models');
    const primary = textField(user, 'Default model');
    const url = textField(user, 'Base URL');
    const vendor = textField(user, 'Vendor');
    const key = () => screen.getByLabelText('Initial API key');
    return {
      visit: {
        mounted,
        empty: () => [key()],
        fields: () => [
          id.field(),
          display.field(),
          vendor.field(),
          url.field(),
          models.field(),
          primary.field(),
          picker(/Provider kind/),
        ],
      },
      calls: apply.mock.calls,
      reject: (e) => apply.mockRejectedValueOnce(e),
      async fill(pass) {
        const name = pass === 1 ? 'maps' : 'rivers';
        if (oneField && pass === 2) {
          await display.fill('Updated provider');
          expect(id.read()).toBe('maps');
          expect(vendor.read()).toBe('maps');
          expect(url.read()).toBe('https://maps.example.com');
          expect(models.read()).toBe('maps-one, maps-two');
          expect(primary.read()).toBe('maps-one');
          await user.type(key(), 'fixture-' + pass);
          return;
        }
        await id.fill(name);
        await display.fill(name + ' provider');
        await vendor.fill(name);
        await url.fill('https://' + name + '.example.com');
        await models.fill(name + '-one, ' + name + '-two');
        await primary.fill(name + '-one');
        await user.type(key(), 'fixture-' + pass);
      },
      read() {
        expect(screen.getByRole('button', { name: /Provider kind/ })).toHaveAccessibleName(
          /custom/
        );
        return {
          schemaVersion: 2,
          id: id.read(),
          displayName: display.read(),
          kind: 'custom',
          vendor: vendor.read(),
          baseUrl: url.read(),
          models: models.read().split(', '),
          defaultModel: primary.read(),
          credentialSource: { kind: 'vault-key', secretRef: expect.any(String) },
        };
      },
      async press() {
        const create = screen.getByRole('button', { name: 'Create provider profile' });
        await waitFor(() => expect(create).toBeEnabled());
        await user.click(create);
      },
      request(call) {
        const {
          text,
          requestId,
          key: target,
          initialProviderApiKey,
        } = call[0] as {
          text: string;
          requestId: string;
          key: { instanceId: string };
          initialProviderApiKey: string;
        };
        expect(initialProviderApiKey === 'fixture-' + apply.mock.calls.length).toBe(true);
        const input = JSON.parse(text);
        expect(target.instanceId).toBe(input.id);
        return { input, requestId };
      },
    };
  },
};
function subscriptionSlot(create: boolean): FormCheck {
  const operation = create
    ? 'provider-subscription.account-create'
    : 'provider-subscription.account-update';
  return {
    id: operation,
    compare: !create,
    operation,
    oneField: create,
    async open(user, oneField) {
      const client = makeClient();
      const write = vi.mocked(client.operations[operation]);
      const mounted = renderScreen(client);
      const start = async () => {
        const codex = within(await screen.findByRole('region', { name: 'OpenAI Codex' }));
        await user.click(codex.getByText(create ? 'Add account slot' : 'Account settings'));
      };
      await start();
      const name = textField(user, create ? 'Display name' : 'Account display name');
      const slot = create ? textField(user, 'Account slot id') : null;
      let revision = REV_1;
      return {
        newer: {
          async refresh() {
            revision = REV_2;
            const next = {
              ...CODEX_ACCOUNT,
              displayName: 'New name',
              readSet: { ...baseSet(revision), expectedRevision: revision },
            };
            vi.mocked(client.operations['provider-subscription.account-status']).mockResolvedValue(
              next
            );
            await act(async () => {
              await mounted.queryClient.invalidateQueries();
            });
          },
          check: () => expect(name.read()).toBe('Office'),
        },
        visit: {
          mounted,
          reopen: start,
          fields: () => [name.field(), ...(slot ? [slot.field()] : [])],
        },
        calls: write.mock.calls,
        reject: (e) => write.mockRejectedValueOnce(e),
        async fill(pass) {
          if (slot && (pass === 1 || !oneField)) await slot.fill(pass === 1 ? 'north' : 'south');
          if (slot && oneField) expect(slot.read()).toBe('north');
          await name.fill(pass === 1 ? 'Office' : 'Studio');
        },
        read: () => ({
          subscriptionProviderId: 'openai-codex',
          accountSlotId: slot?.read() ?? 'primary',
          displayName: name.read(),
          expectedReadSet: baseSet(create ? null : revision),
        }),
        async press() {
          const button = within(screen.getByRole('region', { name: 'OpenAI Codex' })).getByRole(
            'button',
            {
              name: create ? 'Create account slot' : 'Rename account',
            }
          );
          await waitFor(() => expect(button).toBeEnabled());
          await user.click(button);
        },
      };
    },
  };
}
const subscriptions = [subscriptionSlot(true), subscriptionSlot(false)];
checkForms([provider, ...subscriptions], { revisit: true });

const compared: FormCheck[] = [
  {
    id: 'provider-subscription.codex-settings',
    compare: true,
    operation: 'provider-subscription.codex-settings',
    async open(user) {
      const client = makeConnectedClient();
      const write = vi.mocked(client.operations['provider-subscription.codex-settings']);
      const mounted = renderScreen(client);
      const card = () => within(screen.getByRole('region', { name: 'OpenAI Codex' }));
      const input = () => card().getByRole('switch', { name: 'Use credits' }) as HTMLInputElement;
      let revision = REV_1;
      return {
        newer: {
          async refresh() {
            revision = REV_2;
            const next = {
              ...LOGGED_IN_ACCOUNT,
              codexAutoUseWeeklyReset: false,
              readSet: { ...baseSet(revision), expectedRevision: revision },
            };
            vi.mocked(client.operations['provider-subscription.account-status']).mockResolvedValue(
              next
            );
            await act(async () => {
              await mounted.queryClient.invalidateQueries();
            });
          },
          check() {
            expect(input()).toBeChecked();
            expect(card().getByRole('switch', { name: 'Auto-use weekly reset' })).not.toBeChecked();
          },
        },
        visit: { mounted, fields: () => [input()] },
        calls: write.mock.calls,
        reject: (e) => write.mockRejectedValueOnce(e),
        async fill(pass) {
          await waitFor(() => expect(input()).toBeEnabled());
          expect(input().checked).toBe(pass === 2);
          await user.click(input());
          expect(input().checked).toBe(pass === 1);
        },
        read: () => ({
          subscriptionProviderId: 'openai-codex',
          accountSlotId: 'primary',
          settings: { codexUseCredits: input().checked },
          expectedReadSet: baseSet(revision),
        }),
        // The switch sends on the press itself.
        async press() {},
      };
    },
  },
  {
    id: 'workspace.update',
    compare: true,
    operation: 'workspace.update',
    async open(user) {
      const client = lifecycle.makeClient();
      const write = vi.mocked(client.operations['workspace.update']);
      useWorkspaceStore.getState().setCurrentWorkspaceId(lifecycle.WORKSPACE_ID);
      const mounted = lifecycle.renderSettings(client);
      await screen.findByLabelText('Display name');
      const name = textField(user, 'Display name');
      return {
        newer: {
          async refresh() {
            const workspace = { ...lifecycle.WORKSPACE, name: 'Different' };
            const summary = lifecycle.workspaceSummary(workspace, 4);
            const { membershipStatus, accessCause, ownerUserId } = summary;
            vi.mocked(client.operations['workspace.read']).mockResolvedValue({
              ...workspace,
              membershipStatus,
              accessCause,
              ownerUserId,
            });
            vi.mocked(client.operations['workspace.list']).mockResolvedValue({ items: [summary] });
            await act(async () => {
              await mounted.queryClient.invalidateQueries();
            });
          },
          check: () => expect(name.read()).toBe('Survey'),
        },
        visit: { mounted, fields: () => [name.field()] },
        calls: write.mock.calls,
        reject: (e) => write.mockRejectedValueOnce(e),
        fill: (pass) => name.fill(pass === 1 ? 'Survey' : 'Research'),
        read: () => ({ workspaceId: lifecycle.WORKSPACE_ID, name: name.read() }),
        press: () => user.click(screen.getByRole('button', { name: 'Save changes' })),
      };
    },
  },
  {
    id: 'config.editor',
    compare: true,
    operation: 'config.apply',
    async open(user) {
      const client = config.makeClient();
      const write = vi.mocked(client.operations['config.apply']);
      const mounted = config.renderScreen(client);
      const field = () =>
        screen.getByRole('textbox', {
          name: 'Server runtime source',
        }) as HTMLTextAreaElement;
      let revision = config.REV_1;
      return {
        newer: {
          async refresh() {
            revision = config.REV_2;
            vi.mocked(client.operations['config.read']).mockResolvedValue(
              config.readResponse(config.SERVER_KEY, revision, {
                schemaVersion: 1,
                defaults: { defaultAgentId: 'codex' },
              })
            );
            await act(async () => {
              await mounted.queryClient.invalidateQueries();
            });
          },
          check: () => expect(field()).toHaveValue('// North\n{"schemaVersion":1}'),
        },
        visit: { mounted, fields: () => [field()] },
        calls: write.mock.calls,
        reject: (e) => write.mockRejectedValueOnce(e),
        async fill(pass) {
          const value = (pass === 1 ? '// North' : '// South') + '\n{"schemaVersion":1}';
          await waitFor(() => expect(field().readOnly).toBe(false));
          fireEvent.change(field(), { target: { value } });
          expect(field()).toHaveValue(value);
        },
        read: () => ({
          key: config.SERVER_KEY,
          reason: 'Update standing configuration in Configuration screen',
          remove: false,
          text: field().value,
          expectedReadSet: {
            expectedRevision: revision,
            targetGeneration: config.TARGET_GEN,
            dependencies: [],
          },
        }),
        press: () => user.click(screen.getByRole('button', { name: 'Save settings' })),
      };
    },
  },
];

function personalRow(kind: 'edit' | 'replace' | 'add' | 'share'): FormCheck {
  const operation = (
    {
      edit: 'vault.user-secret-edit',
      replace: 'vault.user-secret-rotate',
      add: 'vault.user-secret-create',
      share: 'vault.share-create',
    } as const
  )[kind];
  const opening = { edit: 'Edit', replace: 'Replace', add: 'Add secret', share: 'Share' }[kind];
  const share = kind === 'share';
  const entering = kind === 'add' || kind === 'replace';
  return {
    id: kind + '-personal',
    compare: kind === 'edit' || kind === 'replace',
    operation,
    oneField: true,
    async open(user, oneField) {
      const mounted = personal.setup({
        workersMayHold: true,
      });
      const { operations, referenceId, workspaceId, cache, item } = mounted;
      const write = operations[operation];
      const start = async () => user.click(await screen.findByRole('button', { name: opening }));
      await start();
      const name = textField(user, 'Name');
      const expiry = textField(user, 'Expires at (optional, ISO date and time)');
      const toggle = (label: string) =>
        screen.getByRole('switch', { name: label }) as HTMLInputElement;
      const visibility = 'Allow showing this value';
      const hold = 'Allow Workers to hold this value';
      const audience = 'Allow work for all members instead of just my work';
      const set = async (label: string, on: boolean) => {
        if (toggle(label).checked !== on) await user.click(toggle(label));
        expect(toggle(label).checked).toBe(on);
      };
      return {
        newer: {
          async refresh() {
            const list = operations['vault.user-reference-list'];
            list.mockResolvedValue({ items: [{ ...item, workersMayHold: false }] });
            await act(async () => {
              await cache.invalidateQueries();
            });
            await waitFor(() => expect(toggle(hold)).not.toBeChecked());
          },
          check() {
            expect(toggle(hold)).not.toBeChecked();
            if (kind === 'edit') expect(name.read()).toBe('Map');
            else expect(toggle(visibility)).not.toBeChecked();
          },
        },
        visit: {
          mounted,
          reopen: start,
          empty: () =>
            entering ? [screen.getByLabelText(kind === 'add' ? 'Secret value' : 'value')] : [],
          fields: () => [
            ...(share ? [expiry.field()] : kind === 'replace' ? [] : [name.field()]),
            toggle(share ? audience : visibility),
            toggle(hold),
          ],
        },
        calls: write.mock.calls,
        reject: (e) => write.mockRejectedValueOnce(e),
        async fill(pass) {
          if (kind === 'edit' || kind === 'add') await name.fill(pass === 1 ? 'Map' : 'Survey');
          if (share)
            await expiry.fill(pass === 1 ? '2097-01-01T00:00:00Z' : '2096-01-01T00:00:00Z');
          if (!oneField || kind === 'replace') await set(share ? audience : visibility, pass === 2);
          if (!oneField) await set(hold, pass === 1);
          if (entering)
            await user.type(
              screen.getByLabelText(kind === 'add' ? 'Secret value' : 'value'),
              'sample-' + pass
            );
        },
        read() {
          const workersMayHold = toggle(hold).checked;
          if (share)
            return {
              workspaceId,
              referenceId,
              workersMayHold,
              audience: toggle(audience).checked ? 'workspace' : 'own-work',
              expiresAt: new Date(expiry.read()).toISOString(),
            };
          const peopleMaySee = toggle(visibility).checked;
          if (kind === 'edit')
            return {
              referenceId,
              displayName: name.read(),
              ...(!peopleMaySee && { peopleMaySee: false }),
              ...(!workersMayHold && !oneField && { workersMayHold: false }),
            };
          return kind === 'replace'
            ? { referenceId, peopleMaySee, workersMayHold }
            : { displayName: name.read(), secretKind: 'api-key', peopleMaySee, workersMayHold };
        },
        request(call) {
          const { fields, material, ...input } = call[0] as {
            fields?: { id: string; value: string }[];
            material?: string;
          };
          if (kind === 'add') expect(material === 'sample-' + write.mock.calls.length).toBe(true);
          else if (kind === 'replace')
            expect(
              fields?.length === 1 &&
                fields[0]?.id === 'value' &&
                fields[0]?.value === 'sample-' + write.mock.calls.length
            ).toBe(true);
          else expect(fields).toBeUndefined();
          return { input, requestId: (call[1] as { requestId: string }).requestId };
        },
        async after() {
          if (!screen.queryByRole('dialog')) await start();
        },
        press: () =>
          user.click(screen.getByRole('button', { name: share ? 'Confirm share' : 'Save secret' })),
      };
    },
  };
}
const personalRows = (['edit', 'replace', 'add', 'share'] as const).map(personalRow);
checkForms([...compared, ...personalRows], { revisit: true });

function hostRow(enroll: boolean): FormCheck {
  const operation = enroll ? 'nanohost.enroll' : 'nanohost.token-issue';
  return {
    id: operation,
    operation,
    oneField: true,
    async open(user, oneField) {
      const write = vi.fn().mockRejectedValue(new TypeError('Lost reply'));
      const mounted = hosts.visit({ ...(enroll ? { tokens: [] } : {}), [operation]: write });
      const start = () => hosts.press(enroll ? 'Enroll a Host' : 'Issue a new Token');
      await start();
      const name = textField(user, 'Name of the Host');
      const slot = (id: string) =>
        screen.getByRole('radio', { name: 'Slot ' + id }) as HTMLInputElement;
      let startTime = 0;
      return {
        visit: {
          closedWhileHeld: {
            notice: enroll
              ? "We don't know if Host host-2 was enrolled."
              : "We don't know if a Token was issued for host-1.",
            entry: enroll ? 'Enroll a Host' : 'Issue a new Token',
          },
          mounted,
          reopen: start,
          fields: () => [
            ...(enroll ? [name.field()] : []),
            slot('A'),
            slot('B'),
            picker(/Valid for/),
          ],
        },
        calls: write.mock.calls,
        reject: (e) => write.mockRejectedValueOnce(e),
        async fill(pass) {
          if (enroll) await name.fill(pass === 1 ? 'host-2' : 'host-3');
          if (oneField) {
            expect(slot('A')).toBeChecked();
            if (enroll) return;
          } else {
            const target = pass === 1 ? 'B' : 'A';
            await user.click(slot(target));
            expect(slot(target)).toBeChecked();
          }
          await choose(user, /Valid for/, pass === 1 ? '30 days' : '365 days');
        },
        read() {
          const days = Number(
            screen
              .getByRole('button', { name: /Valid for/ })
              .textContent!.match(/(30|90|365) days/)?.[1]
          );
          expect(days).toBeGreaterThan(0);
          return {
            hostId: enroll ? name.read() : 'host-1',
            targetSlot: slot('A').checked ? 'A' : 'B',
            days,
          };
        },
        request(call) {
          const { expiresAt, ...input } = call[0] as { expiresAt: string };
          const milliseconds = Date.parse(expiresAt);
          const days = Math.round((milliseconds - startTime) / 86400000);
          const at = milliseconds - days * 86400000;
          expect(at).toBeGreaterThanOrEqual(startTime);
          expect(at).toBeLessThanOrEqual(Date.now());
          return {
            input: { ...input, days },
            requestId: (call[1] as { requestId: string }).requestId,
          };
        },
        async after() {
          if (!screen.queryByRole('dialog')) await start();
        },
        async press() {
          startTime = Date.now();
          await hosts.press(enroll ? 'Enroll the Host' : 'Issue Token');
        },
      };
    },
  };
}
const extraRows: FormCheck[] = [
  hostRow(true),
  hostRow(false),
  {
    id: 'token.rotate',
    operation: 'token.rotate',
    async open(user) {
      const client = tokens.makeClient();
      const write = vi.mocked(client.operations['token.rotate']);
      const mounted = tokens.renderScreen(client);
      const start = async () => user.click(await screen.findByRole('button', { name: 'Rotate' }));
      await start();
      const grace = () =>
        screen.getByRole('switch', { name: 'Allow up to 24 hours of overlap' }) as HTMLInputElement;
      return {
        visit: {
          closedWhileHeld: { notice: "We don't know if the token was replaced.", entry: 'Rotate' },
          mounted,
          reopen: start,
          fields: () => [grace()],
        },
        calls: write.mock.calls,
        reject: (e) => write.mockRejectedValueOnce(e),
        async fill(pass) {
          if (grace().checked !== (pass === 1)) await user.click(grace());
          expect(grace().checked).toBe(pass === 1);
        },
        read: () => ({ tokenId: tokens.RECORD.tokenId, graceSeconds: grace().checked ? 86400 : 0 }),
        async after() {
          if (!screen.queryByRole('button', { name: 'Confirm rotation' })) await start();
        },
        press: () => user.click(screen.getByRole('button', { name: 'Confirm rotation' })),
      };
    },
  },
  {
    id: 'administration.conversation-submit',
    operation: 'administration.conversation-submit',
    async open(user) {
      const write = vi.fn().mockRejectedValue(new TypeError('Lost reply'));
      useWorkspaceStore.setState({ currentWorkspaceId: admin.PROJECT.id, selectionUserKey: null });
      const mounted = admin.renderScreen(
        admin.makeClient({ 'administration.conversation-submit': write })
      );
      await screen.findByText('Target Workspace: Project Atlas');
      const input = textField(user, 'Administration message');
      return {
        visit: { mounted, fields: () => [input.field()] },
        calls: write.mock.calls,
        reject: (e) => write.mockRejectedValueOnce(e),
        fill: (pass) => input.fill(pass === 1 ? 'Review schedule' : 'Review connections'),
        read: () => ({ input: input.read() }),
        press: () => user.click(screen.getByRole('button', { name: 'Send to administration' })),
      };
    },
  },
  {
    id: 'user.disable',
    operation: 'user.disable',
    async open(user) {
      const client = recovery.makeClient();
      const write = vi.mocked(client.operations['user.disable']);
      const mounted = recovery.renderScreen(client, 'disable-user');
      const lookup = vi.mocked(client.operations['user.lookup']);
      const ids = [recovery.DISABLED.user.userId, 'usr_00000000-0000-7696-8ea8-dab52c9a8218'];
      const name = textField(user, 'Exact display name');
      const confirmed = textField(user, 'Confirm display name');
      return {
        visit: {
          mounted,
          empty: () => [confirmed.field()],
          fields: () => [name.field(), confirmed.field()],
        },
        calls: write.mock.calls,
        reject: (e) => write.mockRejectedValueOnce(e),
        async fill(pass) {
          const text = pass === 1 ? 'Robin' : 'Morgan';
          lookup.mockResolvedValueOnce({
            userId: ids[pass - 1]!,
            displayName: text,
            status: 'active',
          });
          await name.fill(text);
          await user.click(screen.getByRole('button', { name: 'Find account' }));
          await screen.findByText('Verified account · ' + text);
          await confirmed.fill(text);
        },
        read: () => ({
          targetUserId:
            ids[screen.getByText(/^Verified account · /).textContent?.endsWith('Robin') ? 0 : 1],
        }),
        async after(lost) {
          if (!lost) await user.click(await screen.findByRole('button', { name: 'Retry' }));
        },
        press: () => user.click(screen.getByRole('button', { name: 'Disable user' })),
      };
    },
  },
  {
    id: 'local-ai.enable',
    operation: 'local-ai.enable',
    async open(user) {
      const write = vi.fn().mockRejectedValue(new TypeError('Lost reply'));
      const client = makeClient({
        operations: {
          'local-ai.enable': write,
          'local-ai.status': vi.fn().mockResolvedValue({
            backends: [
              {
                backendId: 'llama-cpp',
                enabled: false,
                selectedModelId: null,
                phase: 'disabled',
                bytesReceived: 0,
                bytesTotal: null,
                license: 'For tests',
                downloadBytes: 1000,
              },
            ],
          }),
        },
      });
      const mounted = renderScreen(client);
      await screen.findByRole('button', { name: 'Enable local LLM' });
      const accepted = () =>
        screen.getByRole('switch', { name: 'I accept the model license' }) as HTMLInputElement;
      return {
        visit: { mounted, fields: () => [accepted(), picker(/Local LLM model/)] },
        calls: write.mock.calls,
        reject: (e) => write.mockRejectedValueOnce(e),
        async fill(pass) {
          await choose(user, /Local LLM model/, pass === 1 ? 'Qwen3 1.7B' : 'Qwen3 0.6B');
          if (!accepted().checked) await user.click(accepted());
          expect(accepted()).toBeChecked();
        },
        read: () => ({
          backendId: 'llama-cpp',
          acceptLicense: accepted().checked,
          modelId: screen
            .getByRole('button', { name: /Local LLM model/ })
            .textContent!.includes('1.7B')
            ? 'qwen3-1.7b-q4_k_m'
            : 'qwen3-0.6b-q4_k_m',
        }),
        press: () => user.click(screen.getByRole('button', { name: 'Enable local LLM' })),
      };
    },
  },
  {
    id: 'grant-request',
    operation: 'vault.grant-request',
    oneField: true,
    async open(user, oneField) {
      const mounted = requests.setup();
      const { operations } = mounted;
      const write = operations['vault.grant-request'];
      await screen.findByRole('button', { name: 'Review exact effect' });
      await user.click(screen.getByRole('button', { name: /Requested credential/ }));
      await user.click(await screen.findByRole('option', { name: /service · version 1/ }));
      const destination = textField(user, 'Destination origin');
      const expiry = textField(user, 'Requested expiry (UTC)');
      const selected = (name: RegExp) => screen.getByRole('button', { name }).textContent!;
      return {
        visit: {
          mounted,
          fields: () => [
            destination.field(),
            expiry.field(),
            picker(/Requested Agent/),
            picker(/Requested capability/),
            picker(/Requested credential/),
          ],
        },
        calls: write.mock.calls,
        reject: (e) => write.mockRejectedValueOnce(e),
        async fill(pass) {
          await destination.fill(
            pass === 1 ? 'https://north.example.test' : 'https://south.example.test'
          );
          if (oneField) return;
          await expiry.fill(pass === 1 ? '2097-01-01T00:00:00.000Z' : '2096-01-01T00:00:00.000Z');
          await choose(user, /Requested Agent/, pass === 1 ? 'Selected reviewer' : 'Reviewer');
          await choose(
            user,
            /Requested capability/,
            pass === 1 ? 'MCP tool discovery' : 'MCP tool call'
          );
        },
        read: () => ({
          workspaceId: requests.WORKSPACE_ID,
          threadId: requests.THREAD_ID,
          terms: {
            referenceId: requests.REQUESTED_REFERENCE_ID,
            ownerScope: 'workspace',
            lifetime: 'workspace',
            injectionPath: 'gateway-only',
            destination: destination.read(),
            ...(oneField
              ? {}
              : {
                  expiresAt: expiry.read(),
                  targetAgentId: selected(/Requested Agent/).includes('Selected reviewer')
                    ? 'agent_selected'
                    : 'agent_review',
                  targetCapabilityId: selected(/Requested capability/).includes('discovery')
                    ? 'mcp.list-tools'
                    : 'mcp.call-tool',
                }),
          },
        }),
        async press() {
          await user.click(screen.getByRole('button', { name: 'Request credential-use grant' }));
          await user.click(await screen.findByRole('button', { name: 'Confirm' }));
        },
      };
    },
  },
];
checkForms(extraRows, { revisit: true });

function rotationRow(shared: boolean): FormCheck {
  const operation = shared ? 'vault.server-mcp-secret-rotate' : 'vault.secret-rotate';
  return {
    // S15: rotation has only a transient secret.
    secretOnly: true,
    id: shared ? 'server-mcp-secret-rotate' : 'secret-rotate',
    operation,
    async open(user) {
      const other = 'vault_00000000-0000-7665-b682-3d8ade3ac72b';
      const page = shared ? server.setup(true, other) : workspace.setup(other);
      const write = (page.operations as Record<string, ReturnType<typeof vi.fn>>)[operation]!;
      const first = shared ? server.REFERENCE_ID : workspace.reference.referenceId;
      const label = shared ? 'Shared MCP secret value' : 'Secret value';
      const version = shared ? 7 : 1;
      const transient = shared ? server.CANARY : workspace.SECRET;
      return {
        calls: write.mock.calls,
        reject: (e) => write.mockRejectedValueOnce(e),
        async fill(pass) {
          if (shared && pass === 2) {
            const cancel = screen.getByRole('button', { name: 'Cancel shared MCP replacement' });
            await waitFor(() => expect(cancel).toBeEnabled());
            await user.click(cancel);
          }
          const actions = await screen.findAllByRole('button', { name: 'Rotate' });
          await user.click(actions[pass - 1]!);
          await screen.findByText(new RegExp('^Replacing .*version ' + (pass === 1 ? version : 8)));
          const field = screen.getByLabelText(label);
          await user.clear(field);
          await user.type(field, transient);
        },
        read() {
          const second = screen
            .getByText(/^Replacing .*version /)
            .textContent!.includes('version 8');
          const referenceId = second ? other : first;
          return shared
            ? { referenceId, expectedVersion: second ? 8 : version, confirmedAccounts: [] }
            : { referenceId, workspaceId: 'ws_00000000-0000-7000-8000-000000000001' };
        },
        request([body, options]) {
          const { material, ...input } = body as { material: string };
          expect(material === transient).toBe(true);
          if (shared) {
            const { requestId, ...fields } = input as { requestId: string };
            return { input: fields, requestId };
          }
          return { input, requestId: (options as { requestId: string }).requestId };
        },
        async press() {
          await user.click(screen.getByRole('button', { name: 'Save replacement' }));
          await user.click(await screen.findByRole('button', { name: 'Confirm' }));
        },
      };
    },
  };
}

const updates: FormCheck[] = [
  rotationRow(true),
  rotationRow(false),
  {
    id: 'channel.pair-accept',
    operation: 'channel.pair-accept',
    async open() {
      const {
        pendingOffer,
        ME,
        SOMEBODY,
        PEER_GRANT,
        MY_GRANT,
        MY_OTHER_GRANT,
        ALPHA,
        accessTokenItem,
        dialog,
        send,
      } = channels;
      const incoming = {
        ...pendingOffer,
        owner: SOMEBODY,
        first: { user: SOMEBODY, grant: PEER_GRANT },
        peerUser: ME,
      };
      const page = channels.setup(channels.listOf({ channels: [] }), [[ALPHA!, 'Alpha']], {
        pairs: { pairs: [], offers: [incoming] },
        credentials: {
          items: [MY_GRANT, MY_OTHER_GRANT].map((id) => accessTokenItem(id, ME, 'user', [])),
          canManageServerCredentials: false,
        },
      });
      const mounted = page.show();
      const write = page.core.pairAccept;
      const choice = (id: string) => dialog().getByRole('radio', { name: new RegExp(id) });
      return {
        visit: {
          closedWhileHeld: {
            notice: "We don't know if the pair in Alpha was accepted.",
            entry: /^Accept pair:/,
          },
          mounted,
          reopen: async () => {
            await page.user.click(await screen.findByRole('button', { name: /^Accept pair:/ }));
          },
          fields: () => [choice(MY_GRANT), choice(MY_OTHER_GRANT)],
        },
        calls: write.mock.calls,
        reject: (e) => write.mockRejectedValueOnce(e),
        async fill(pass) {
          if (!screen.queryByRole('dialog'))
            await page.user.click(await screen.findByRole('button', { name: /^Accept pair:/ }));
          const selected = choice(pass === 1 ? MY_GRANT : MY_OTHER_GRANT);
          await page.user.click(selected);
          expect(selected).toBeChecked();
        },
        read: () => ({
          id: incoming.id,
          binding: incoming.binding,
          workspaceId: ALPHA,
          ownerUserId: SOMEBODY,
          ownerGrantId: PEER_GRANT,
          grantId: (choice(MY_GRANT) as HTMLInputElement).checked ? MY_GRANT : MY_OTHER_GRANT,
          sendLimit: 2,
        }),
        press: () => send(page, 'Accept pair'),
      };
    },
  },

  {
    id: 'vault-secrets',
    operation: 'vault.secret-create',
    async open(user) {
      const mounted = workspace.setup();
      const { operations } = mounted;
      const write = operations['vault.secret-create'];
      const kind = textField(user, 'Secret kind');
      await screen.findByLabelText('Secret value');
      return {
        visit: {
          mounted,
          empty: () => [screen.getByLabelText('Secret value')],
          fields: () => [kind.field()],
        },
        calls: write.mock.calls,
        reject: (e) => write.mockRejectedValueOnce(e),
        async fill(pass) {
          await kind.fill(pass === 1 ? 'first-kind' : 'second-kind');
          const value = screen.getByLabelText('Secret value');
          await user.clear(value);
          await user.type(value, workspace.SECRET);
        },
        read: () => ({
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          secretKind: kind.read(),
        }),
        request([body, options]) {
          const { material, ...input } = body as { material: string };
          expect(material === workspace.SECRET).toBe(true);
          return { input, requestId: (options as { requestId: string }).requestId };
        },
        async press() {
          await user.click(screen.getByRole('button', { name: 'Add secret' }));
          await user.click(await screen.findByRole('button', { name: 'Confirm' }));
        },
      };
    },
  },
  {
    id: 'worker-environment.prepare',
    operation: 'worker-environment.prepare',
    oneField: true,
    async open(user, oneField) {
      useWorkspaceStore.setState({ currentWorkspaceId: admin.PROJECT.id, selectionUserKey: null });
      const mounted = await admin.mount(
        vi.fn(),
        false,
        undefined,
        undefined,
        admin.projectThreads()
      );
      const { prepare } = mounted;
      prepare.mockReset().mockRejectedValue(new TypeError('Lost reply'));
      const prompt = textField(user, 'Successor Turn prompt');
      return {
        visit: {
          mounted,
          fields: () => [prompt.field(), screen.getByLabelText('Activation impact')],
        },
        calls: prepare.mock.calls,
        reject: (e) => prepare.mockRejectedValueOnce(e),
        async fill(pass) {
          if (pass === 2 && !oneField) {
            await user.click(screen.getByLabelText('Activation impact'));
            await user.click(await screen.findByRole('option', { name: 'Later Agent admissions' }));
            expect(screen.queryByLabelText('Successor Turn prompt')).toBeNull();
            return;
          }
          if (!screen.queryByLabelText('Successor Turn prompt')) {
            await user.click(screen.getByLabelText('Activation impact'));
            await user.click(
              await screen.findByRole('option', { name: 'Replace current Thread now' })
            );
          }
          await prompt.fill(pass === 1 ? 'First instruction' : 'Second instruction');
        },
        read: () => ({
          administrationThreadId: admin.ADMIN_THREAD.id,
          configuration: {
            expectedRevision: admin.CONFIG_REVISION,
            targetGeneration: admin.TARGET_GENERATION,
            dependencies: [],
          },
          declaration: admin.AUTHORED_PAYLOAD.declaration,
          replaceNow: !screen.queryByLabelText('Successor Turn prompt')
            ? null
            : {
                prompt: prompt.read(),
                workspaceId: admin.PROJECT.id,
                threadId: 'th_00000000-0000-7661-815f-0101e9c6c0d8',
              },
          target: { kind: 'agent', agentId: 'codex' },
        }),
        async press() {
          await waitFor(() =>
            expect(screen.getByRole('button', { name: 'Prepare candidate' })).toBeEnabled()
          );
          await user.click(screen.getByRole('button', { name: 'Prepare candidate' }));
        },
      };
    },
  },

  {
    id: 'app-update.prepare',
    operation: 'app-update.prepare',
    oneField: true,
    async open(user, oneField) {
      const client = update.makeClient();
      const write = vi.mocked(client.operations['app-update.prepare']);
      const mounted = update.renderScreen(client);
      await screen.findByRole('button', { name: 'Prepare' });
      const tag = textField(user, 'Release tag');
      const digest = textField(user, 'Published App digest');
      const commit = textField(user, 'Release source commit');
      const current = textField(user, 'Expected current image');
      return {
        visit: {
          mounted,
          fields: () => [tag.field(), digest.field(), commit.field(), current.field()],
        },
        calls: write.mock.calls,
        reject: (e) => write.mockRejectedValueOnce(e),
        async fill(pass) {
          await tag.fill(pass === 1 ? 'v0.1.0' : 'v0.1.1');
          if (pass === 2 && oneField) {
            expect(digest.read()).toBe(update.DIGEST);
            expect(commit.read()).toBe(update.COMMIT);
            expect(current.read()).toBe(update.DIGEST);
            return;
          }
          await digest.fill(pass === 1 ? update.DIGEST : 'sha256:' + 'c'.repeat(64));
          await commit.fill(pass === 1 ? update.COMMIT : 'd'.repeat(40));
          await current.fill(pass === 1 ? update.DIGEST : 'sha256:' + 'e'.repeat(64));
        },
        read: () => ({
          expectedCurrentImageId: current.read(),
          source: { appDigest: digest.read(), sourceCommit: commit.read(), tag: tag.read() },
        }),
        press: () => user.click(screen.getByRole('button', { name: 'Prepare' })),
      };
    },
  },
  {
    id: 'guided.slot',
    operation: 'provider-subscription.account-create',
    oneField: true,
    async open(user, oneField) {
      const client = makeClient();
      const write = vi.mocked(client.operations['provider-subscription.account-create']);
      const mounted = renderScreen(client);
      await screen.findByLabelText('Setup Provider id');
      const slot = textField(user, 'Setup account slot');
      const profile = textField(user, 'Setup Provider id');
      const models = textField(user, 'Setup models');
      const subscription = /Setup subscription provider/;
      return {
        async after() {
          await user.click(await screen.findByRole('button', { name: 'Start another setup' }));
        },
        visit: {
          mounted,
          check() {
            expect(profile.read()).toBe('first-profile');
            expect(models.read()).toBe('first-model');
          },
          fields: () => [slot.field(), profile.field(), models.field(), picker(subscription)],
        },
        calls: write.mock.calls,
        reject: (e) => write.mockRejectedValueOnce(e),
        async fill(pass) {
          if (!oneField && pass === 2) await choose(user, subscription, 'xAI');
          await profile.fill(pass === 1 || oneField ? 'first-profile' : 'second-profile');
          await models.fill(pass === 1 || oneField ? 'first-model' : 'second-model');
          await slot.fill(pass === 1 ? 'first-slot' : 'second-slot');
        },
        read: () => ({
          expectedReadSet: baseSet(null),
          subscriptionProviderId: screen
            .getByRole('button', { name: subscription })
            .textContent!.includes('xAI')
            ? 'xai'
            : 'openai-codex',
          accountSlotId: slot.read(),
        }),
        async press() {
          const button = screen.getByRole('button', { name: 'Add subscription Provider' });
          await waitFor(() => expect(button).toBeEnabled());
          await user.click(button);
        },
      };
    },
  },
  {
    id: 'token.create',
    operation: 'token.create',
    oneField: true,
    async open(user, oneField) {
      const write = vi.fn().mockRejectedValue(new TypeError('Lost reply'));
      const client = tokens.makeClient({ 'token.create': write });
      const mounted = tokens.renderScreen(client);
      const open = async () => {
        const create = await screen.findByRole('button', { name: 'Create token' });
        await user.click(create);
      };
      await open();
      const checked = (name: string) => screen.getByRole('radio', { name }) as HTMLInputElement;
      const admin = 'Server administrator';
      const follow = 'Follow my Workspace access';
      const mcp = 'Model Context Protocol (MCP) client';
      return {
        visit: {
          mounted,
          fields: () => [checked(admin), checked(follow), checked(mcp), picker(/Expires in/)],
        },
        calls: write.mock.calls,
        reject: (e) => write.mockRejectedValueOnce(e),
        async fill(pass) {
          if (!screen.queryByRole('button', { name: 'Review access' })) await open();
          if (pass === 2 && !oneField) await user.click(checked(mcp));
          const label = pass === 1 || oneField ? admin : follow;
          await user.click(checked(label));
          expect(checked(label)).toBeChecked();
          await choose(user, /Expires in/, pass === 1 ? '7 days' : '90 days');
        },
        read() {
          const days = screen
            .getByRole('button', { name: /Expires in/ })
            .textContent!.includes('90 days')
            ? 90
            : 7;
          return {
            scope: checked(follow).checked ? 'user' : 'server-admin',
            forMcpClient: checked(mcp).checked,
            workspaceIds: [],
            days,
          };
        },
        request(call) {
          const { expiresAt, ...input } = call[0] as { expiresAt: string };
          return {
            input: { ...input, days: Math.round((Date.parse(expiresAt) - Date.now()) / 86400000) },
            requestId: (call[1] as { requestId: string }).requestId,
          };
        },
        async press() {
          await user.click(screen.getByRole('button', { name: 'Review access' }));
          await user.click(await screen.findByRole('button', { name: 'Confirm creation' }));
        },
      };
    },
  },
];
checkForms(updates, { revisit: true });

// Inventory the definitions, including labels inherited from an object spread.
// Page assertions above use only rendered fields and client calls.
const sources = import.meta.glob<string>(['./*.ts', './*.tsx', '!./*.test.*', '!./*support.*'], {
  query: '?raw',
  import: 'default',
  eager: true,
});
const notCheckedHere: Record<string, string> = {
  'server-mcp-secrets': 'The only input is transient secret material.',
  'server-mcp-secret-revoke': 'The withdrawal has no editable fields of its own.',
  'server-mcp-grant-revoke': 'The withdrawal has no editable fields of its own.',
  'stop-personal-emergency': 'No editable fields on the emergency withdrawal.',
  'stop-personal': 'No editable fields on the withdrawal itself.',
  'stop-share': 'No editable fields on the withdrawal itself.',
  'channel.connection-remove': 'Confirmation only.',
  'channel.connection-retry': 'No editable fields.',
  'channel.close': 'No editable fields.',
  'channel.confirm': 'The confirmation code is entered at the press.',
  'channel.pair-confirm': 'The offer determines the confirmation.',
  'channel.pair-update': 'Pause, resume and restore are actions without editable fields.',
  'channel.pair-close': 'No editable fields on the close itself.',
};

it('accounts for every Settings form with named fields', async () => {
  const ts = await import('typescript6');
  const forms = new Set<string>();
  for (const [file, source] of Object.entries(sources)) {
    if (!source.includes('defineForm')) continue;
    const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    const factories = new Set<string>();
    const objects = new Map<string, import('typescript6').ObjectLiteralExpression>();
    function variable(node: import('typescript6').Node) {
      if (ts.isVariableDeclaration(node) && node.initializer) {
        const value = node.initializer;
        if (ts.isCallExpression(value) && value.expression.getText() === 'defineForm')
          factories.add(node.name.getText());
        if (ts.isObjectLiteralExpression(value)) objects.set(node.name.getText(), value);
      }
      ts.forEachChild(node, variable);
    }
    variable(tree);
    function field(
      obj: import('typescript6').ObjectLiteralExpression,
      key: string
    ): import('typescript6').Expression | undefined {
      for (const p of [...obj.properties].reverse()) {
        if (ts.isShorthandPropertyAssignment(p) && p.name.text === key) return p.name;
        if (ts.isPropertyAssignment(p) && p.name.getText() === key) return p.initializer;
        if (ts.isSpreadAssignment(p)) {
          const parent = objects.get(p.expression.getText());
          const inherited = parent && field(parent, key);
          if (inherited) return inherited;
        }
      }
      return undefined;
    }
    function visit(node: import('typescript6').Node) {
      if (ts.isCallExpression(node)) {
        const fn = node.expression;
        if (
          factories.has(fn.getText()) ||
          (ts.isCallExpression(fn) && fn.expression.getText() === 'defineForm')
        ) {
          const obj = node.arguments[0];
          if (!obj || !ts.isObjectLiteralExpression(obj))
            throw Error('Unreadable definition in ' + file);
          const labels = field(obj, 'labels');
          if (!labels) throw Error('Unreadable labels in ' + file);
          const id = field(obj, 'id');
          // Narrow takes the restrictions as a checked target rather than editable fields.
          if (
            labels.getText() !== '{}' ||
            (id && ts.isStringLiteral(id) && grants.some((row) => row.id === id.text))
          ) {
            if (id && ts.isStringLiteral(id)) forms.add(id.text);
            else if (file === './my-channels-session.ts' && id?.getText() === 'operation') {
              for (const match of sources['./my-channels-model.ts']!.matchAll(
                /operation: '(channel\.[^']+)'/g
              ))
                forms.add(match[1]!);
            } else throw Error('Unreadable form id in ' + file);
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(tree);
  }
  const checked = [
    ...channelRows,
    ...grants,
    provider,
    ...subscriptions,
    ...compared,
    ...personalRows,
    ...extraRows,
    ...updates,
  ].map((row) => row.id.split(' ')[0]!);
  expect([...forms].sort()).toEqual(
    [...new Set([...checked, ...Object.keys(notCheckedHere)])].sort()
  );
});
