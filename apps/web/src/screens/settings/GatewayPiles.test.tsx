import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { parse } from 'jsonc-parser';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { AiInterfaceScreen } from './AiInterfaceScreen';
import type { ConfigEntityKey } from './config-draft';

const TIMESTAMP = '2026-12-28T00:00:00.000Z';
const TARGET_GEN = 'sha256:0000000000000000000000000000000000000000000000000000000000000001';
const REV_1 = 'sha256:1111111111111111111111111111111111111111111111111111111111111111';
const REV_2 = 'sha256:2222222222222222222222222222222222222222222222222222222222222222';

const GATEWAY_DOC = {
  schemaVersion: 1,
  enabled: true,
  requiredFeatures: ['gateway.routing.v1'],
  defaultLogicalModelId: 'notes',
  logicalModels: [
    {
      id: 'notes',
      displayName: 'Notes model',
      routing: { strategy: 'order' },
      contextManagement: [{ type: 'compaction', compactThreshold: 100000 }],
      routes: [
        {
          id: 'route-notes-primary',
          providerProfileId: 'provider_anthropic',
          providerModel: 'claude-x',
        },
        {
          id: 'route-notes-backup',
          providerProfileId: 'provider_openai_sub',
          providerModel: 'gpt-y',
        },
        {
          id: 'route-notes-backup-2',
          providerProfileId: 'provider_deepseek',
          providerModel: 'v4',
        },
      ],
    },
  ],
};

const gatewaySet = {
  expectedRevision: REV_1,
  targetGeneration: TARGET_GEN,
  dependencies: GATEWAY_DOC.logicalModels[0]!.routes.map((route) => ({
    kind: 'gateway-provider-route',
    target: JSON.stringify([
      'logicalModels',
      'notes',
      route.id,
      route.providerProfileId,
      route.providerModel,
    ]),
    status: 'resolved' as const,
    revisionId: REV_1,
    digest: REV_1,
  })).sort((a, b) => (a.target < b.target ? -1 : a.target > b.target ? 1 : 0)),
};
const PROVIDERS = {
  providers: [
    {
      subscriptionProviderId: 'openai-codex' as const,
      displayName: 'OpenAI Codex' as const,
      loginModes: ['device_code'] as ['device_code'],
      quotaCapability: 'available' as const,
    },
    {
      subscriptionProviderId: 'xai' as const,
      displayName: 'xAI' as const,
      loginModes: ['device_code'] as ['device_code'],
      quotaCapability: 'available' as const,
    },
  ],
};

const ACCOUNTS = [
  {
    subscriptionProviderId: 'openai-codex' as const,
    accountSlotId: 'primary',
    displayName: 'Work account',
    boundProviderIds: ['provider_openai_sub'],
    status: 'logged_out' as const,
    createdAt: TIMESTAMP,
    updatedAt: TIMESTAMP,
  },
  {
    subscriptionProviderId: 'openai-codex' as const,
    accountSlotId: 'secondary',
    displayName: 'Personal account',
    boundProviderIds: ['provider_openai_secondary'],
    status: 'logged_out' as const,
    createdAt: TIMESTAMP,
    updatedAt: TIMESTAMP,
  },
];

type RouteFixture = {
  id: string;
  providerProfileId: string;
  providerModel: string;
  available: boolean;
  unavailableReason: string | null;
};

type ModelFixture = {
  id: string;
  displayName: string;
  capabilities: string[];
  routing?: { strategy: 'order' | 'manual' | 'rotate' | 'smart'; pick?: string };
  routes?: RouteFixture[];
  modelFamilyId?: string | null;
  contract?: {
    context: number | null;
    output: number | null;
    inputModalities: string[] | null;
    reasoning: boolean | null;
    modelFamilyId?: string | null;
  };
  reasoningEffortLevels?: string[];
};

type RegistryFixture = {
  id: string;
  displayName: string;
  kind: string;
  gatewayCapabilities: { chatCompletions: string; responses: string };
  models: string[];
  subscriptionAccount?: { subscriptionProviderId: string; accountSlotId: string };
};

const PROVIDER_REGISTRY: RegistryFixture[] = [
  {
    id: 'provider_anthropic',
    displayName: 'Anthropic',
    kind: 'custom',
    gatewayCapabilities: { chatCompletions: 'native', responses: 'unsupported' },
    models: ['claude-x', 'claude-fast'],
  },
  {
    id: 'provider_openai_sub',
    displayName: 'OpenAI sub',
    kind: 'custom',
    gatewayCapabilities: { chatCompletions: 'native', responses: 'native' },
    models: ['gpt-y'],
    subscriptionAccount: { subscriptionProviderId: 'openai-codex', accountSlotId: 'primary' },
  },
  {
    id: 'provider_deepseek',
    displayName: 'DeepSeek',
    kind: 'custom',
    gatewayCapabilities: { chatCompletions: 'native', responses: 'unsupported' },
    models: ['v4', 'v4-fast'],
  },
  {
    id: 'provider_openai_primary',
    displayName: 'OpenAI primary',
    kind: 'custom',
    gatewayCapabilities: { chatCompletions: 'native', responses: 'native' },
    models: ['gpt-y'],
    subscriptionAccount: { subscriptionProviderId: 'openai-codex', accountSlotId: 'primary' },
  },
  {
    id: 'provider_openai_secondary',
    displayName: 'OpenAI secondary',
    kind: 'custom',
    gatewayCapabilities: { chatCompletions: 'native', responses: 'native' },
    models: ['gpt-y'],
    subscriptionAccount: { subscriptionProviderId: 'openai-codex', accountSlotId: 'secondary' },
  },
];

const MODELS: ModelFixture[] = [
  {
    id: 'notes',
    displayName: 'Notes model',
    capabilities: ['chat'],
    routing: { strategy: 'order' },
    routes: [
      {
        id: 'route-notes-primary',
        providerProfileId: 'provider_anthropic',
        providerModel: 'claude-x',
        available: true,
        unavailableReason: null,
      },
      {
        id: 'route-notes-backup',
        providerProfileId: 'provider_openai_sub',
        providerModel: 'gpt-y',
        available: false,
        unavailableReason: 'subscription_account_logged_out',
      },
      {
        id: 'route-notes-backup-2',
        providerProfileId: 'provider_deepseek',
        providerModel: 'v4',
        available: true,
        unavailableReason: null,
      },
    ],
    contract: {
      context: 128000,
      output: 16384,
      inputModalities: ['text', 'image'],
      reasoning: true,
    },
    reasoningEffortLevels: ['low', 'medium'],
  },
  {
    id: 'fast',
    displayName: 'Fast model',
    capabilities: ['chat'],
    routing: { strategy: 'manual' },
    routes: [
      {
        id: 'route-fast-primary',
        providerProfileId: 'provider_anthropic',
        providerModel: 'claude-fast',
        available: false,
        unavailableReason: 'provider_api_key_missing',
      },
      {
        id: 'route-fast-backup',
        providerProfileId: 'provider_deepseek',
        providerModel: 'v4-fast',
        available: true,
        unavailableReason: null,
      },
    ],
    contract: {
      context: 64000,
      output: 8192,
      inputModalities: ['text'],
      reasoning: false,
    },
    reasoningEffortLevels: ['low'],
  },
  {
    id: 'mystery',
    displayName: 'Mystery model',
    capabilities: [],
  },
  {
    id: 'rotation',
    displayName: 'Rotation model',
    capabilities: ['chat'],
    routing: { strategy: 'rotate' },
    routes: [
      {
        id: 'route-rotation-primary',
        providerProfileId: 'provider_openai_primary',
        providerModel: 'gpt-y',
        available: true,
        unavailableReason: null,
      },
      {
        id: 'route-rotation-backup',
        providerProfileId: 'provider_openai_secondary',
        providerModel: 'gpt-y',
        available: true,
        unavailableReason: null,
      },
    ],
    contract: {
      context: 128000,
      output: 16384,
      inputModalities: ['text'],
      reasoning: true,
    },
    reasoningEffortLevels: ['low'],
  },
];

function diagnosticsFixture(
  options: {
    models?: ModelFixture[];
    registry?: RegistryFixture[];
    pendingRestart?: unknown[];
  } = {}
) {
  return {
    service: 'nanocore',
    boot: {
      bootId: 'boot_1',
      acceptingProductWork: true,
      overall: 'ready',
      subsystems: {
        config: { state: 'ready', reasons: [] },
        storage: { state: 'ready', reasons: [] },
        policy: { state: 'ready', reasons: [] },
        vault: { state: 'ready', reasons: [] },
        scheduler: { state: 'ready', reasons: [] },
        llmGateway: { state: 'ready', reasons: [] },
        knowledgeIndex: { state: 'ready', reasons: [] },
      },
    },
    process: {
      observedAt: TIMESTAMP,
      nodeVersion: 'v24.0.0',
      uptimeSeconds: 1.5,
      memory: { rssBytes: 1, heapUsedBytes: 1, heapTotalBytes: 1 },
      telemetry: { enabled: false, exportConfigured: false },
    },
    gateway: {
      status: 'ok',
      endpoints: ['/v1/chat/completions'],
      defaultModelId: 'notes',
      titleModelId: null,
      models: options.models ?? MODELS,
    },
    providers: {
      diagnostics: [],
      registry: options.registry ?? PROVIDER_REGISTRY,
    },
    capabilities: [],
    runtimeConfig: {
      currentVersion: 3,
      loadedAt: TIMESTAMP,
      lastReload: null,
      lastFailedReload: null,
      pendingRestart: options.pendingRestart ?? [],
    },
  };
}

const GATEWAY_DIAGNOSTICS = diagnosticsFixture();

function configRevision(key: ConfigEntityKey, revisionId = REV_1) {
  const version = key.kind === 'provider' ? 2 : 1;
  return {
    key,
    revisionId,
    predecessorId: null,
    documentDigest: revisionId,
    documentVersion: version,
    schemaVersion: version,
    origin: 'publication' as const,
    removed: false,
    publishedAt: TIMESTAMP,
    decisionId: 'dec_1',
    auditEventId: 'aud_1',
    reason: null,
  };
}

function makeClient(
  overrides: {
    diagnostics?: Record<string, unknown>;
    providers?: Record<string, unknown>;
    accounts?: unknown[];
    operations?: Record<string, unknown>;
  } = {}
): CoreClient {
  let currentGatewayDoc: Record<string, unknown> = structuredClone(GATEWAY_DOC);
  const accounts = overrides.accounts ?? ACCOUNTS;

  return {
    core: {
      meta: vi.fn().mockResolvedValue({}),
    },
    app: {},
    operations: {
      'diagnostics.app': vi.fn().mockResolvedValue(overrides.diagnostics ?? GATEWAY_DIAGNOSTICS),
      'config.read': vi.fn().mockImplementation(async ({ key }: { key: ConfigEntityKey }) => {
        if (key.kind === 'gateway') {
          return {
            key,
            targetGeneration: TARGET_GEN,
            currentRevisionId: REV_1,
            readSet: gatewaySet,
            selectedRevision: configRevision(key, REV_1),
            document: currentGatewayDoc,
          };
        }
        if (key.kind === 'provider') {
          const entry = PROVIDER_REGISTRY.find((item) => item.id === key.instanceId);
          if (!entry) {
            return {
              key,
              targetGeneration: TARGET_GEN,
              currentRevisionId: null,
              readSet: { expectedRevision: null, targetGeneration: TARGET_GEN, dependencies: [] },
              selectedRevision: null,
              document: null,
            };
          }
          return {
            key,
            targetGeneration: TARGET_GEN,
            currentRevisionId: REV_1,
            readSet: {
              expectedRevision: REV_1,
              targetGeneration: TARGET_GEN,
              dependencies: [
                {
                  kind: 'provider-vault-key',
                  target: `vault://vault_${entry.id}`,
                  status: 'resolved',
                  detail: 'v1',
                },
              ],
            },
            selectedRevision: configRevision(key, REV_1),
            document: {
              schemaVersion: 2,
              id: entry.id,
              displayName: entry.displayName,
              kind: entry.kind,
              models: entry.models,
              credentialSource: {
                kind: 'vault-key',
                secretRef: `vault://vault_${entry.id}`,
              },
            },
            providerKeyBinding: {
              secretRef: `vault://vault_${entry.id}`,
              state: 'active' as const,
              materialVersion: 1,
            },
          };
        }
        return {
          key,
          targetGeneration: TARGET_GEN,
          currentRevisionId: null,
          readSet: { expectedRevision: null, targetGeneration: TARGET_GEN, dependencies: [] },
          selectedRevision: null,
          document: null,
        };
      }),
      'config.validate': vi.fn().mockImplementation(async ({ key }: { key: ConfigEntityKey }) => ({
        valid: true,
        key,
        currentReadSet: gatewaySet,
        readSet: gatewaySet,
        targetGeneration: TARGET_GEN,
        documentDigest: REV_2,
        warnings: [],
        horizons: [{ fieldPath: 'logicalModels', horizon: 'turn-admission' as const }],
        unavailableDependents: [],
        widening: false,
        nonLockoutOk: true,
        errors: [],
      })),
      'config.apply': vi
        .fn()
        .mockImplementation(
          async (input: { key: ConfigEntityKey; text: string | null; remove?: boolean }) => {
            if (input.key.kind === 'gateway' && input.text) {
              currentGatewayDoc = parse(input.text) as Record<string, unknown>;
            }
            return {
              outcome: 'active' as const,
              readSet: { ...gatewaySet, expectedRevision: REV_2 },
              key: input.key,
              revisionId: REV_2,
              predecessorId: REV_1,
              documentDigest: REV_2,
              removed: Boolean(input.remove),
              decisionId: 'dec_2',
              auditEventId: 'aud_2',
              publishedAt: TIMESTAMP,
              horizons: [{ fieldPath: 'logicalModels', horizon: 'turn-admission' as const }],
              warnings: [],
              replayed: false,
            };
          }
        ),
      'config.bundle-apply': vi.fn(),
      'provider-subscription.provider-list': vi
        .fn()
        .mockResolvedValue(overrides.providers ?? PROVIDERS),
      'provider-subscription.account-list': vi
        .fn()
        .mockImplementation(({ subscriptionProviderId }: { subscriptionProviderId: string }) =>
          Promise.resolve({
            accounts: subscriptionProviderId === 'openai-codex' ? accounts : [],
          })
        ),
      'provider-subscription.account-create': vi.fn().mockResolvedValue(accounts[0] ?? null),
      'provider-subscription.account-update': vi.fn().mockResolvedValue(accounts[0] ?? null),
      'provider-subscription.account-delete': vi.fn().mockResolvedValue(null),
      'provider-subscription.account-status': vi
        .fn()
        .mockImplementation(
          ({
            subscriptionProviderId,
            accountSlotId,
          }: {
            subscriptionProviderId: string;
            accountSlotId: string;
          }) =>
            Promise.resolve(
              accounts.find(
                (account) =>
                  (account as { subscriptionProviderId: string }).subscriptionProviderId ===
                    subscriptionProviderId &&
                  (account as { accountSlotId: string }).accountSlotId === accountSlotId
              ) ?? accounts[0]
            )
        ),
      'provider-subscription.login-start': vi.fn().mockResolvedValue(accounts[0] ?? null),
      'provider-subscription.login-cancel': vi.fn().mockResolvedValue(accounts[0] ?? null),
      'provider-subscription.account-logout': vi.fn().mockResolvedValue(accounts[0] ?? null),
      'provider-subscription.account-quota': vi
        .fn()
        .mockRejectedValue(new Error('Quota unavailable in this fixture.')),
      'vault.provider-api-key-set': vi
        .fn()
        .mockResolvedValue({ providerId: 'provider_anthropic', configured: true }),
      'local-ai.status': vi.fn().mockResolvedValue({
        backends: [
          {
            backendId: 'sherpa-onnx-asr',
            enabled: false,
            selectedModelId: null,
            phase: 'disabled',
            bytesReceived: 0,
            bytesTotal: null,
          },
        ],
      }),
      ...overrides.operations,
    },
  } as unknown as CoreClient;
}

function renderScreen(
  client: CoreClient,
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
) {
  const rendered = render(
    <QueryClientProvider client={queryClient}>
      <CoreClientProvider client={client}>
        <MemoryRouter>
          <AiInterfaceScreen />
        </MemoryRouter>
      </CoreClientProvider>
    </QueryClientProvider>
  );
  return { ...rendered, queryClient };
}

beforeEach(() => {
  localStorage.clear();
});

describe('Gateway piles', () => {
  it('uses the three empty sentences when no logical models or providers exist', async () => {
    renderScreen(
      makeClient({
        diagnostics: diagnosticsFixture({ models: [], registry: [] }),
        providers: { providers: [] },
        accounts: [],
      })
    );
    const inUse = await screen.findByRole('region', { name: 'In use' });
    const providers = screen.getByRole('region', { name: 'Providers' });
    const notSetUp = screen.getByRole('region', { name: 'Not set up' });
    expect(within(inUse).getByText('No model routes yet')).toBeVisible();
    expect(within(providers).getByText('No Providers connected')).toBeVisible();
    expect(within(notSetUp).getByText('Nothing waiting to be set up')).toBeVisible();
  });

  it('renders a logical model as an ordered member chain with profile, native model, and account label', async () => {
    renderScreen(makeClient());
    const inUse = await screen.findByRole('region', { name: 'In use' });
    expect(inUse).toBeVisible();
    const card = await within(inUse).findByRole('region', { name: 'Notes model' });
    const rows = within(card).getAllByRole('listitem');
    expect(rows[0]).toHaveTextContent('Primary');
    expect(rows[0]).toHaveTextContent('Anthropic');
    expect(rows[0]).toHaveTextContent('claude-x');
    expect(rows[1]).toHaveTextContent('Backup 1');
    expect(rows[1]).toHaveTextContent('OpenAI sub');
    expect(rows[1]).toHaveTextContent('gpt-y');
    expect(rows[1]).toHaveTextContent('Work account');
    expect(rows[2]).toHaveTextContent('Backup 2');
    expect(rows[2]).toHaveTextContent('DeepSeek');
    expect(rows[2]).toHaveTextContent('v4');
  });

  it('renders server availability and the closed reason prose instead of the raw reason token', async () => {
    renderScreen(makeClient());

    const notes = await screen.findByRole('region', { name: 'Notes model' });
    const notesRows = within(notes).getAllByRole('listitem');
    expect(notesRows[0]).toHaveTextContent('available');
    expect(notesRows[1]).toHaveTextContent('unavailable: slot not signed in');
    expect(notesRows[1]).not.toHaveTextContent('subscription_account_logged_out');

    const fast = screen.getByRole('region', { name: 'Fast model' });
    const fastRows = within(fast).getAllByRole('listitem');
    expect(fastRows[0]).toHaveTextContent('unavailable: missing key');

    const mystery = screen.getByRole('region', { name: 'Mystery model' });
    expect(within(mystery).getByText('status unknown')).toBeVisible();
    expect(within(mystery).queryByRole('listitem')).toBeNull();
    expect(within(mystery).queryByText(/Primary/)).toBeNull();
  });

  it('states the routing strategy summary for order and manual routes', async () => {
    renderScreen(makeClient());
    const notes = await screen.findByRole('region', { name: 'Notes model' });
    const fast = screen.getByRole('region', { name: 'Fast model' });
    expect(within(notes).getByText('Strategy: order')).toBeVisible();
    expect(
      within(notes).getByText(
        'Members are tried in order. If one fails, the next available member is used.'
      )
    ).toBeVisible();
    expect(within(fast).getByText('Strategy: manual')).toBeVisible();
    expect(
      within(fast).getByText(
        'Only the selected member is used. Other members at this layer stay dormant.'
      )
    ).toBeVisible();
  });

  it('collapses the derived contract under a Contract summary and shows the server values', async () => {
    renderScreen(makeClient());
    const card = await screen.findByRole('region', { name: 'Notes model' });

    const hiddenFamily = within(card).queryByText('Family unknown');
    if (hiddenFamily) {
      expect(hiddenFamily).not.toBeVisible();
    }

    await userEvent.click(within(card).getByText('Contract'));

    expect(await within(card).findByText('Family unknown')).toBeVisible();
    expect(within(card).getByText(/128,000|128k|128000/)).toBeVisible();
    expect(within(card).getByText(/16,384|16k|16384/)).toBeVisible();
    expect(within(card).getAllByText(/\btext\b/).length).toBeGreaterThan(0);
    expect(within(card).getAllByText(/\bimage\b/).length).toBeGreaterThan(0);
    expect(within(card).getAllByText(/chat/i).length).toBeGreaterThan(0);
    expect(within(card).getAllByText(/low/).length).toBeGreaterThan(0);
    expect(within(card).getAllByText(/med/).length).toBeGreaterThan(0);
    expect(within(card).queryByText(/mixed/i)).toBeNull();
  });

  it('shows the published model family, and mixed only when that family is null', async () => {
    const models = MODELS.map((model) => {
      if (model.id === 'notes' && model.contract) {
        return {
          ...model,
          modelFamilyId: 'claude',
          contract: { ...model.contract, modelFamilyId: 'claude' },
        };
      }
      if (model.id === 'fast' && model.contract) {
        return {
          ...model,
          modelFamilyId: null,
          contract: { ...model.contract, modelFamilyId: null },
        };
      }
      return model;
    });
    renderScreen(makeClient({ diagnostics: diagnosticsFixture({ models }) }));

    const notes = await screen.findByRole('region', { name: 'Notes model' });
    await userEvent.click(within(notes).getByText('Contract'));
    expect(await within(notes).findByText('Family claude')).toBeVisible();
    expect(within(notes).queryByText('mixed')).toBeNull();
    expect(within(notes).queryByText('Family unknown')).toBeNull();

    const fast = screen.getByRole('region', { name: 'Fast model' });
    await userEvent.click(within(fast).getByText('Contract'));
    expect(await within(fast).findByText('mixed')).toBeVisible();
    expect(within(fast).queryByText('Family unknown')).toBeNull();
  });

  it('labels account rotation once above the members that differ only in account slot', async () => {
    renderScreen(makeClient());
    const card = await screen.findByRole('region', { name: 'Rotation model' });
    const rows = within(card).getAllByRole('listitem');
    expect(rows[0]).toHaveTextContent('gpt-y');
    expect(rows[1]).toHaveTextContent('gpt-y');
    expect(rows[0]).toHaveTextContent('Work account');
    expect(rows[1]).toHaveTextContent('Personal account');

    const label = within(card).getByText('Account rotation: 2 accounts');
    expect(label.compareDocumentPosition(rows[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('lists the logical model and member place in a provider region', async () => {
    renderScreen(makeClient());
    const providers = await screen.findByRole('region', { name: 'Providers' });
    expect(providers).toBeVisible();
    const provider = await within(providers).findByRole('region', { name: 'Anthropic' });
    expect(within(provider).getByText(/Used by:/)).toBeVisible();
    expect(within(provider).getByText(/Notes model \(primary\)/)).toBeVisible();
  });

  it('edits the route order without drag and applies atomically through config.apply', async () => {
    const client = makeClient();
    const apply = client.operations['config.apply'] as ReturnType<typeof vi.fn>;
    renderScreen(client);

    const card = await screen.findByRole('region', { name: 'Notes model' });
    await userEvent.click(within(card).getByRole('button', { name: 'Edit route' }));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('button', { name: 'Move up Primary' })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Move down Backup 1' })).toBeInTheDocument();
    expect(document.querySelector('[draggable="true"]')).toBeNull();

    await userEvent.click(within(dialog).getByRole('button', { name: 'Move up Backup 1' }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save routes' }));

    await waitFor(() => expect(apply).toHaveBeenCalled());
    const gatewayWrite = apply.mock.calls.find(
      ([input]) => (input as { key?: ConfigEntityKey }).key?.kind === 'gateway'
    ) as [{ text: string; expectedReadSet: typeof gatewaySet }] | undefined;
    expect(gatewayWrite).toBeDefined();
    expect(gatewayWrite?.[0].expectedReadSet).toEqual(gatewaySet);

    const parsed = parse(gatewayWrite?.[0].text ?? '') as {
      logicalModels?: Array<{ id: string; routes: Array<{ id: string }> }>;
    };
    const notes = (parsed.logicalModels ?? []).find((model) => model.id === 'notes');
    expect(notes).toBeDefined();
    expect(notes?.routes.map((route) => route.id)).toEqual([
      'route-notes-backup',
      'route-notes-primary',
      'route-notes-backup-2',
    ]);
    expect(await within(dialog).findByText('Applies to new turns')).toBeVisible();
    expect(screen.queryByRole('button', { name: /Reload configuration/i })).toBeNull();
  });

  it('shows pending restart status from diagnostics without exposing a reload or restart button', async () => {
    renderScreen(
      makeClient({
        diagnostics: diagnosticsFixture({
          pendingRestart: [
            {
              path: 'server.runtime',
              category: 'restart-required',
              action: 'requires-restart',
              summary: 'Server listener changed',
            },
          ],
        }),
      })
    );

    expect(
      await screen.findByText('Pending restart (last diagnostics read): server.runtime')
    ).toBeVisible();
    expect(screen.queryByRole('button', { name: /Reload configuration/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /restart required/i })).toBeNull();
  });

  it('keeps guided setup reachable inside Not set up', async () => {
    renderScreen(makeClient());
    const notSetUp = await screen.findByRole('region', { name: 'Not set up' });
    expect(notSetUp).toBeVisible();
    expect(await within(notSetUp).findByLabelText('Setup Provider id')).toBeVisible();
    expect(
      within(notSetUp).getByRole('button', { name: 'Add subscription Provider' })
    ).toBeVisible();
  });

  it('reads exact target before confirmation, rejects concurrent rotation during confirmation without withdrawing the newer key, and requires fresh review', async () => {
    const user = userEvent.setup();
    let currentRev = REV_1;
    let currentKeyVersion = 1;
    const providerSet = () => ({
      expectedRevision: currentRev,
      targetGeneration: TARGET_GEN,
      dependencies: [
        {
          kind: 'provider-vault-key',
          target: 'vault://vault_provider_anthropic',
          status: 'resolved',
          detail: `v${currentKeyVersion}`,
        },
      ],
    });
    const removalSet = {
      expectedRevision: REV_2,
      targetGeneration: TARGET_GEN,
      dependencies: [
        {
          kind: 'provider-removed-gateway-dependent',
          target: 'gateway.logicalModels.notes.routes.route-notes-primary',
          status: 'dependent-unavailable',
          revisionId: REV_1,
          digest: REV_1,
        },
      ],
    };
    const providerKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'provider',
      instanceId: 'provider_anthropic',
    };
    const read = vi.fn().mockImplementation(async ({ key }: { key: ConfigEntityKey }) => {
      if (key.kind === 'gateway') {
        return {
          key,
          targetGeneration: TARGET_GEN,
          currentRevisionId: REV_1,
          readSet: gatewaySet,
          selectedRevision: {
            key,
            revisionId: REV_1,
            predecessorId: null,
            documentDigest: REV_1,
            documentVersion: 1,
            schemaVersion: 1,
            origin: 'publication' as const,
            removed: false,
            publishedAt: TIMESTAMP,
            decisionId: 'dec_1',
            auditEventId: 'aud_1',
            reason: null,
          },
          document: GATEWAY_DOC,
        };
      }
      return {
        key,
        targetGeneration: TARGET_GEN,
        currentRevisionId: currentRev,
        readSet: providerSet(),
        selectedRevision: {
          key,
          revisionId: currentRev,
          predecessorId: null,
          documentDigest: currentRev,
          documentVersion: 2,
          schemaVersion: 2,
          origin: 'publication' as const,
          removed: false,
          publishedAt: TIMESTAMP,
          decisionId: 'dec_1',
          auditEventId: 'aud_1',
          reason: null,
        },
        document: {
          schemaVersion: 2,
          id: key.instanceId,
          displayName: 'Anthropic',
          kind: 'direct',
          models: ['claude-x'],
          credentialSource: {
            kind: 'vault-key',
            secretRef: `vault://vault_${key.instanceId}`,
          },
        },
        providerKeyBinding: {
          secretRef: `vault://vault_${key.instanceId}`,
          state: 'active' as const,
          materialVersion: currentKeyVersion,
        },
      };
    });
    const apply = vi
      .fn()
      .mockRejectedValueOnce(
        new ApiCallError(409, 'Provider key rotated concurrently.', {
          code: 'config_revision_conflict',
        })
      )
      .mockResolvedValueOnce({
        outcome: 'active' as const,
        key: providerKey,
        revisionId: `sha256:${'3'.repeat(64)}`,
        predecessorId: REV_2,
        documentDigest: `sha256:${'3'.repeat(64)}`,
        removed: true,
        decisionId: 'dec_2',
        auditEventId: 'aud_2',
        publishedAt: TIMESTAMP,
        horizons: [{ fieldPath: 'removed', horizon: 'immediate' as const }],
        warnings: [],
        externalErasure: { status: 'confirmed' as const, referenceId: 'vault_provider_anthropic' },
        replayed: false,
      });
    const client = makeClient({
      operations: {
        'config.read': read,
        'config.apply': apply,
        'config.validate': vi.fn(async () => ({
          valid: true,
          key: providerKey,
          readSet: removalSet,
          currentReadSet: providerSet(),
          targetGeneration: TARGET_GEN,
          errors: [],
          warnings: [],
          horizons: [],
          unavailableDependents: [],
          widening: false,
          nonLockoutOk: true,
          documentDigest: null,
        })),
      },
    });
    const confirm = vi.spyOn(window, 'confirm').mockImplementationOnce((message) => {
      // Simulate another admin rotating the key and advancing revision while the prompt is open.
      expect(message).toContain(`Revision: ${REV_1}.`);
      expect(message).toContain('version 1 (vault://vault_provider_anthropic)');
      currentRev = REV_2;
      currentKeyVersion = 2;
      return true;
    });
    renderScreen(client);

    const provider = await screen.findByRole('region', { name: 'Anthropic' });
    expect(within(provider).getByText(/Notes model \(primary\)/)).toBeVisible();

    await user.click(within(provider).getByRole('button', { name: 'Remove Provider' }));

    // Submits ONLY the reviewed v1 snapshot (never rereads v2 behind the person's back).
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
    expect(apply.mock.calls[0]?.[0]).toMatchObject({
      key: providerKey,
      remove: true,
      text: null,
      expectedReadSet: {
        expectedRevision: REV_1,
        targetGeneration: TARGET_GEN,
        dependencies: [
          {
            kind: 'provider-vault-key',
            target: 'vault://vault_provider_anthropic',
            status: 'resolved',
            detail: 'v1',
          },
        ],
      },
      expectedProviderKey: {
        secretRef: 'vault://vault_provider_anthropic',
        state: 'active',
        materialVersion: 1,
      },
    });
    expect(
      await within(provider).findByText(
        'The provider settings changed or its key is being updated. Reload the provider before removing it.'
      )
    ).toBeVisible();
    // Conflict requires explicit fresh review; does not auto-resubmit v2.
    expect(apply).toHaveBeenCalledTimes(1);

    confirm.mockImplementationOnce((message) => {
      expect(message).toContain(`Revision: ${REV_2}.`);
      expect(message).toContain('version 2 (vault://vault_provider_anthropic)');
      return true;
    });
    await user.click(within(provider).getByRole('button', { name: 'Remove Provider' }));
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(2));
    expect(apply.mock.calls[1]?.[0]).toMatchObject({
      key: providerKey,
      remove: true,
      text: null,
      expectedReadSet: removalSet,
      expectedProviderKey: {
        secretRef: 'vault://vault_provider_anthropic',
        state: 'active',
        materialVersion: 2,
      },
    });
    const routeWrites = apply.mock.calls.filter(
      ([input]) => (input as { key?: ConfigEntityKey }).key?.kind === 'gateway'
    );
    expect(routeWrites).toHaveLength(0);
  });

  it('keeps route member ids off the primary member line', async () => {
    renderScreen(makeClient());
    const card = await screen.findByRole('region', { name: 'Notes model' });
    const rows = within(card).getAllByRole('listitem');
    const ids = ['route-notes-primary', 'route-notes-backup', 'route-notes-backup-2'];
    for (const [index, id] of ids.entries()) {
      expect((rows[index].textContent ?? '').trim().startsWith(id)).toBe(false);
    }
  });
});
