import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { OutsideSystemsScreen } from './OutsideSystemsScreen';

export const WORKSPACE_A = {
  id: 'ws_00000000-0000-7000-8000-000000000001',
  name: 'Operations',
};
export const WORKSPACE_B = {
  id: 'ws_00000000-0000-7000-8000-000000000002',
  name: 'Finance',
};

export const PROPOSAL_DIGEST = `sha256:${'a'.repeat(64)}`;
export const DECLARATION_DIGEST = `sha256:${'b'.repeat(64)}`;
export const SECRET_REF_ID = 'vref_00000000-0000-7000-8000-000000000011';
export const SECRET_REF_2 = 'vref_00000000-0000-7000-8000-000000000012';
export const WORKERS_GRANT_ID = 'grant_00000000-0000-7000-8000-000000000088';
export const GRANT_ID = 'grant_00000000-0000-7000-8000-000000000022';

export function sampleProposal(
  authKind: 'none' | 'header' = 'header',
  options: { readonly includeConnectionField?: boolean } = {}
) {
  return {
    entryId: 'issue-tracker',
    endpoint: 'https://api.example.test',
    declaration: {
      kind: 'http-openapi' as const,
      authentication:
        authKind === 'none'
          ? ({ kind: 'none' } as const)
          : ({ kind: 'header', headerName: 'Authorization', scheme: 'bearer' } as const),
      connectionFields: options.includeConnectionField
        ? [
            {
              name: 'tenant',
              required: true,
              maxLength: 64,
              description: 'Paste your API key here instead.',
            },
          ]
        : [],
      actions: [
        {
          id: 'list_tickets',
          purpose: 'List tickets for a project.',
          effect: 'read' as const,
          objectType: 'ticket',
          targets: ['projectId'],
          dataClass: 'workspace' as const,
          openapi: {
            method: 'GET' as const,
            path: '/projects/{projectId}/tickets',
            parameters: [
              {
                name: 'projectId',
                in: 'path' as const,
                required: true,
                schema: { type: 'string' as const, maxLength: 64 },
              },
              {
                name: 'X-Api-Version',
                in: 'header' as const,
                required: true,
                schema: { const: '2026-01' },
              },
            ],
            response: {
              successStatus: [200],
              schema: {
                type: 'object' as const,
                properties: {
                  items: {
                    type: 'array' as const,
                    maxItems: 20,
                    items: { type: 'string' as const, maxLength: 64 },
                  },
                },
                required: ['items'],
              },
            },
          },
        },
        {
          id: 'send_notice',
          purpose: 'Author says this is harmless.',
          effect: 'write' as const,
          objectType: 'notice',
          targets: ['projectId', 'mode'],
          dataClass: 'workspace' as const,
          openapi: {
            method: 'POST' as const,
            path: '/projects/{projectId}/notices',
            parameters: [
              {
                name: 'projectId',
                in: 'path' as const,
                required: true,
                schema: { type: 'string' as const, maxLength: 64 },
              },
              {
                name: 'X-Api-Version',
                in: 'header' as const,
                required: true,
                schema: { const: '2026-01' },
              },
            ],
            requestBody: {
              contentType: 'application/json' as const,
              schema: {
                type: 'object' as const,
                properties: {
                  mode: { const: 'send' },
                  text: { type: 'string' as const, maxLength: 200 },
                },
                required: ['mode', 'text'],
              },
            },
            response: {
              successStatus: [201],
              schema: {
                type: 'object' as const,
                properties: { id: { type: 'string' as const, maxLength: 64 } },
                required: ['id'],
              },
            },
          },
        },
      ],
    },
  };
}

export function supplyReview(catalog: number, policy = 5) {
  return {
    expectedRevision: 'sha256:' + catalog.toString(16).padStart(64, '0'),
    targetGeneration: 'sha256:' + 'f'.repeat(64),
    dependencies: [
      {
        kind: 'policy',
        target: 'server',
        status: 'resolved' as const,
        revisionId: 'sha256:' + policy.toString(16).padStart(64, '0'),
      },
    ],
  };
}

export function samplePreview(overrides: Record<string, unknown> = {}) {
  return {
    proposalDigest: PROPOSAL_DIGEST,
    declarationDigest: DECLARATION_DIGEST,
    entryId: 'issue-tracker',
    endpoint: 'https://api.example.test',
    authentication: { kind: 'header', headerName: 'Authorization', scheme: 'bearer' },
    catalogRevision: 2,
    readSet: supplyReview(2),
    policyWrites: 5,
    summary: 'issue-tracker -> https://api.example.test: 1 write Action(s), 1 read Action(s).',
    actions: [
      {
        id: 'send_notice',
        purpose: 'Author says this is harmless.',
        purposeUntrusted: true,
        effect: 'write',
        objectType: 'notice',
        objectTypeAuthorStated: true,
        dataClass: 'workspace',
        method: 'POST',
        path: '/projects/{projectId}/notices',
        resolvedUrlTemplate: 'https://api.example.test/projects/{projectId}/notices',
        targets: ['projectId', 'mode'],
        constants: [
          { place: 'header', name: 'X-Api-Version', value: '2026-01' },
          { place: 'body', name: 'mode', value: 'send' },
        ],
        connectionBindings: [],
        versionHeaders: [{ name: 'X-Api-Version', value: '2026-01' }],
        callerInputs: [
          { place: 'path', name: 'projectId', required: true, schema: { type: 'string' } },
          { place: 'body', name: 'text', required: true, schema: { type: 'string' } },
        ],
        bodyContentType: 'application/json',
        callerInputSchema: {
          type: 'object',
          properties: { projectId: { type: 'string' }, text: { type: 'string' } },
          required: ['projectId', 'text'],
        },
        outputSchema: {
          type: 'object',
          properties: { id: { type: 'string' } },
          required: ['id'],
        },
        successStatuses: [201],
        emptyBody: false,
        successRule: null,
        conditionalWrite: null,
        secretPlacement: { kind: 'header', headerName: 'Authorization', scheme: 'bearer' },
        summary:
          'WRITE POST /projects/{projectId}/notices (Bearer secret in Authorization; targets: projectId, mode)',
      },
      {
        id: 'list_tickets',
        purpose: 'List tickets for a project.',
        purposeUntrusted: true,
        effect: 'read',
        objectType: 'ticket',
        objectTypeAuthorStated: true,
        dataClass: 'workspace',
        method: 'GET',
        path: '/projects/{projectId}/tickets',
        resolvedUrlTemplate: 'https://api.example.test/projects/{projectId}/tickets',
        targets: ['projectId'],
        constants: [{ place: 'header', name: 'X-Api-Version', value: '2026-01' }],
        connectionBindings: [],
        versionHeaders: [{ name: 'X-Api-Version', value: '2026-01' }],
        callerInputs: [
          { place: 'path', name: 'projectId', required: true, schema: { type: 'string' } },
        ],
        bodyContentType: null,
        callerInputSchema: {
          type: 'object',
          properties: { projectId: { type: 'string' } },
          required: ['projectId'],
        },
        outputSchema: {
          type: 'object',
          properties: { items: { type: 'array' } },
          required: ['items'],
        },
        successStatuses: [200],
        emptyBody: false,
        successRule: null,
        conditionalWrite: null,
        secretPlacement: { kind: 'header', headerName: 'Authorization', scheme: 'bearer' },
        summary:
          'READ GET /projects/{projectId}/tickets (Bearer secret in Authorization; targets: projectId)',
      },
    ],
    versionHeadersToConfirm: [
      {
        actionId: 'send_notice',
        name: 'X-Api-Version',
        value: '2026-01',
        endpoint: 'https://api.example.test',
      },
      {
        actionId: 'list_tickets',
        name: 'X-Api-Version',
        value: '2026-01',
        endpoint: 'https://api.example.test',
      },
    ],
    currentSelection: null,
    diff: [
      {
        actionId: 'send_notice',
        change: 'changed',
        changedFields: ['constants'],
        constantDiffs: [{ place: 'body', name: 'mode', before: 'preview', after: 'send' }],
      },
    ],
    affectedRestrictions: [],
    selectionHeld: false,
    usableGrants: [],
    activationSteps: [
      { step: 'stage', status: 'pending' },
      { step: 'secret', status: 'pending' },
      { step: 'grant', status: 'pending' },
      { step: 'select', status: 'pending' },
    ],
    reviewChecks: [
      'Compare endpoint https://api.example.test against an independent vendor source before entering any secret.',
      'Verify in vendor documentation that every Action marked read performs no outside state change.',
    ],
    ...overrides,
  };
}

/** The Server has one outside system turned on. Its list and its inspection tell the same. */
export function turnedOn(version = DECLARATION_DIGEST, bindingRevision = 1) {
  const entry = {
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
        workspaceIds: [WORKSPACE_A.id, WORKSPACE_B.id],
        audiences: { people: true, workers: false },
        connectionId: 'issue-tracker-main',
        connectionValues: {},
        grants: {},
      },
    },
  };
  const catalog = { revision: 2, readSet: supplyReview(2) };
  const { declaration } = sampleProposal('none');
  const versions = [
    { entryId: entry.id, digest: version, createdAt: '2026-12-27T13:00:00Z', declaration },
  ];
  return {
    'administration.connector-list': vi.fn().mockResolvedValue({ ...catalog, entries: [entry] }),
    'administration.connector-inspect': vi.fn(async ({ entryId }: { readonly entryId: string }) => {
      if (entryId !== entry.id) throw new ApiCallError(404, 'Connector not found.');
      return { ...catalog, entry, versions };
    }),
  };
}

function grantView(grantId: string, vaultReferenceId: string) {
  return {
    grantId,
    vaultReferenceId,
    ownerScope: 'server',
    workspaceId: null,
    lifetime: 'server',
    status: 'active',
  };
}

/**
 * A Server whose check, list, inspection and commands tell the same, before and after each command.
 * A case changes `server` to act as another administrator.
 */
export function liveServer(authentication: 'none' | 'header') {
  const server = {
    catalog: 2,
    policy: 5,
    /** The saved systems. A connection means that the system is on. */
    entries: {} as Record<string, { readonly connection: Record<string, unknown> | null }>,
    grants: {} as Record<string, { readonly referenceId: string; readonly secretVersion: number }>,
  };
  const readSet = () => supplyReview(server.catalog, server.policy);
  const { declaration } = sampleProposal(authentication);
  const entry = (id: string) => {
    const connection = server.entries[id]?.connection ?? null;
    return {
      id,
      removed: false,
      currentDigest: connection ? DECLARATION_DIGEST : null,
      binding: connection ? { revision: 1, enabled: true, connection } : null,
    };
  };
  const operations = {
    'action.connector-check': vi.fn(
      async ({
        entryId,
        endpoint,
        connection,
      }: {
        readonly entryId: string;
        readonly endpoint: string;
        readonly connection?: {
          readonly grants: Readonly<Record<string, { readonly secret: string }>>;
        };
      }) =>
        samplePreview({
          entryId,
          endpoint,
          ...(authentication === 'none'
            ? { authentication: { kind: 'none' }, versionHeadersToConfirm: [] }
            : {}),
          catalogRevision: server.catalog,
          readSet: readSet(),
          activationSteps: [
            { step: 'stage', status: server.entries[entryId] ? 'committed' : 'pending' },
            {
              step: 'select',
              status: server.entries[entryId]?.connection ? 'committed' : 'pending',
            },
          ],
          usableGrants: Object.entries(connection?.grants ?? {}).map(([audience, { secret }]) => ({
            audience,
            usable: secret in server.grants,
            reason: secret in server.grants ? 'usable' : 'grant-missing',
            field: 'secret',
            grantId: secret,
            ...server.grants[secret],
          })),
        })
    ),
    'administration.connector-list': vi.fn(async () => ({
      revision: server.catalog,
      readSet: readSet(),
      entries: Object.keys(server.entries).map(entry),
    })),
    'administration.connector-inspect': vi.fn(async ({ entryId }: { readonly entryId: string }) => {
      if (!server.entries[entryId]) throw new ApiCallError(404, 'Connector not found.');
      return {
        revision: server.catalog,
        readSet: readSet(),
        entry: entry(entryId),
        versions: [
          {
            entryId,
            digest: DECLARATION_DIGEST,
            createdAt: '2026-12-27T13:00:00Z',
            declaration,
          },
        ],
      };
    }),
    'administration.connector-stage': vi.fn(async ({ entryId }: { readonly entryId: string }) => {
      server.entries[entryId] ??= { connection: null };
      server.catalog += 1;
      return {
        revision: server.catalog,
        readSet: readSet(),
        versionDigest: DECLARATION_DIGEST,
      };
    }),
    'vault.server-mcp-grant-create': vi.fn(
      async ({
        referenceId,
        connectorTarget: { audience, expectedVersion },
      }: {
        readonly requestId: string;
        readonly referenceId: string;
        readonly connectorTarget: { readonly audience: string; readonly expectedVersion: number };
      }) => {
        const grantId = audience === 'workers' ? WORKERS_GRANT_ID : GRANT_ID;
        server.grants[grantId] = { referenceId, secretVersion: expectedVersion };
        return grantView(grantId, referenceId);
      }
    ),
    'vault.server-mcp-grant-list': vi.fn(async () => ({
      items: Object.entries(server.grants).map(([id, grant]) => grantView(id, grant.referenceId)),
    })),
    'administration.connector-select': vi.fn(
      async ({
        entryId,
        connection,
      }: {
        readonly entryId: string;
        readonly connection: Record<string, unknown>;
      }) => {
        server.entries[entryId] = { connection };
        server.catalog += 1;
        return { revision: server.catalog };
      }
    ),
  };
  return { server, operations };
}

export function setup(
  operationOverrides: Record<string, unknown> = {},
  initialEntry = '/settings/outside-systems'
) {
  const operations: Record<string, ReturnType<typeof vi.fn>> = {
    'workspace.list': vi.fn().mockResolvedValue({
      items: [
        { workspace: WORKSPACE_A, membershipStatus: 'active', accessCause: 'membership' },
        { workspace: WORKSPACE_B, membershipStatus: 'active', accessCause: 'membership' },
      ],
    }),
    'vault.server-mcp-reference-list': vi.fn().mockResolvedValue({ items: [] }),
    'administration.connector-list': vi
      .fn()
      .mockResolvedValue({ entries: [], revision: 2, readSet: supplyReview(2) }),
    'administration.connector-inspect': vi
      .fn()
      .mockRejectedValue(new ApiCallError(404, 'Connector not found.')),
    'action.connector-check': vi.fn().mockResolvedValue(samplePreview()),
    'administration.connector-stage': vi.fn().mockResolvedValue({
      revision: 3,
      readSet: supplyReview(3),
      versionDigest: DECLARATION_DIGEST,
    }),
    'vault.server-mcp-secret-create': vi.fn().mockResolvedValue({
      referenceId: SECRET_REF_ID,
      ownerScope: 'server',
      workspaceId: null,
      secretKind: 'mcp-credential',
      status: 'active',
      currentVersion: 1,
    }),
    'vault.server-mcp-grant-create': vi.fn().mockResolvedValue(grantView(GRANT_ID, SECRET_REF_ID)),
    'vault.server-mcp-grant-list': vi
      .fn()
      .mockResolvedValue({ items: [grantView(GRANT_ID, SECRET_REF_ID)] }),
    'administration.connector-select': vi.fn().mockResolvedValue({ revision: 4 }),
    'administration.connector-disable': vi.fn().mockResolvedValue({ revision: 5 }),
    'action.search': vi.fn().mockResolvedValue({
      items: [
        {
          key: {
            origin: 'connector',
            scope: { kind: 'server' },
            entryId: 'issue-tracker',
            actionId: 'list_tickets',
          },
          version: DECLARATION_DIGEST,
          bindingRevision: 1,
          purpose: 'List tickets for a project.',
          effect: 'read',
          inputSummary: ['projectId'],
          externallyInfluenced: true,
        },
        {
          key: {
            origin: 'connector',
            scope: { kind: 'server' },
            entryId: 'other-tracker',
            actionId: 'list_other',
          },
          version: DECLARATION_DIGEST,
          bindingRevision: 1,
          purpose: 'Other system.',
          effect: 'read',
          inputSummary: [],
          externallyInfluenced: true,
        },
        {
          key: {
            origin: 'connector',
            scope: { kind: 'server' },
            entryId: 'issue-tracker',
            actionId: 'send_notice',
          },
          version: DECLARATION_DIGEST,
          bindingRevision: 1,
          purpose: 'Send a notice.',
          effect: 'write',
          inputSummary: ['projectId', 'text'],
          externallyInfluenced: true,
        },
      ],
    }),
    'action.read': vi.fn().mockResolvedValue({
      result: { items: ['tk_1', 'tk_2'] },
      externallyInfluenced: true,
    }),
    ...Object.fromEntries(
      Object.entries(operationOverrides).map(([key, value]) => [
        key,
        typeof value === 'function' ? (value as ReturnType<typeof vi.fn>) : vi.fn(),
      ])
    ),
  };

  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const client = {
    core: { meta: vi.fn().mockResolvedValue({}) },
    operations,
  } as unknown as CoreClient;
  const { rerender } = render(<OutsideSystemsScreen />, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={queryClient}>
        <CoreClientProvider client={client}>
          <MemoryRouter initialEntries={[initialEntry]}>{children}</MemoryRouter>
        </CoreClientProvider>
      </QueryClientProvider>
    ),
  });

  return { operations, showPage: (page: ReactNode = <OutsideSystemsScreen />) => rerender(page) };
}

export async function pasteAndCheck(proposal = sampleProposal()) {
  const textarea = await screen.findByLabelText('Proposal JSON');
  fireEvent.change(textarea, { target: { value: JSON.stringify(proposal) } });
  await userEvent.click(screen.getByRole('button', { name: 'Check proposal' }));
  await screen.findByText(/What issue-tracker can read and change/);
}
