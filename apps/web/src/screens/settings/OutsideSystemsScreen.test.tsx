import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { SURFACE_ELEMENTS } from '../../app/routes';
import { surfaceById, surfacesInGroup } from '../../app/surfaces';
import { OutsideSystemsScreen } from './OutsideSystemsScreen';
import {
  createInitialActivationState,
  projectConnectorPreview,
  reconcileActivationFromLiveState,
} from './outside-systems-model';

const WORKSPACE_A = {
  id: 'ws_00000000-0000-7000-8000-000000000001',
  name: 'Operations',
};
const WORKSPACE_B = {
  id: 'ws_00000000-0000-7000-8000-000000000002',
  name: 'Finance',
};

const PROPOSAL_DIGEST = `sha256:${'a'.repeat(64)}`;
const DECLARATION_DIGEST = `sha256:${'b'.repeat(64)}`;
const SECRET_REF_ID = 'vref_00000000-0000-7000-8000-000000000011';
const SECRET_REF_2 = 'vref_00000000-0000-7000-8000-000000000012';
const GRANT_ID = 'grant_00000000-0000-7000-8000-000000000022';

function sampleProposal(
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

function samplePreview(overrides: Record<string, unknown> = {}) {
  return {
    proposalDigest: PROPOSAL_DIGEST,
    declarationDigest: DECLARATION_DIGEST,
    entryId: 'issue-tracker',
    endpoint: 'https://api.example.test',
    authentication: { kind: 'header', headerName: 'Authorization', scheme: 'bearer' },
    catalogRevision: 2,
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

function setup(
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
    'administration.connector-list': vi.fn().mockResolvedValue({ entries: [], revision: 2 }),
    'administration.connector-inspect': vi
      .fn()
      .mockRejectedValue(new ApiCallError(404, 'Connector not found.')),
    'action.connector-check': vi.fn().mockResolvedValue(samplePreview()),
    'administration.connector-stage': vi.fn().mockResolvedValue({
      revision: 3,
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
    'vault.server-mcp-grant-create': vi.fn().mockResolvedValue({
      grantId: GRANT_ID,
      vaultReferenceId: SECRET_REF_ID,
      ownerScope: 'server',
      workspaceId: null,
      lifetime: 'server',
      status: 'active',
    }),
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

  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <CoreClientProvider
        client={
          { core: { meta: vi.fn().mockResolvedValue({}) }, operations } as unknown as CoreClient
        }
      >
        <MemoryRouter initialEntries={[initialEntry]}>
          <OutsideSystemsScreen />
        </MemoryRouter>
      </CoreClientProvider>
    </QueryClientProvider>
  );

  return { operations };
}

async function pasteAndCheck(proposal = sampleProposal()) {
  const textarea = await screen.findByLabelText('Proposal JSON');
  fireEvent.change(textarea, { target: { value: JSON.stringify(proposal) } });
  await userEvent.click(screen.getByRole('button', { name: 'Check proposal' }));
  await screen.findByText(/What issue-tracker can read and change/);
}

describe('outside-systems-model safety invariants', () => {
  it('never clears unknown stage or select when inspection fails or is absent', () => {
    const preview = projectConnectorPreview(
      samplePreview({ authentication: { kind: 'none' }, versionHeadersToConfirm: [] }) as never
    );
    const initial = createInitialActivationState(preview);
    const unknownStage = {
      ...initial,
      steps: {
        ...initial.steps,
        stage: { ...initial.steps.stage, status: 'unknown' as const, requestId: 'req_stage_1' },
      },
    };
    const afterFailedInspect = reconcileActivationFromLiveState(unknownStage, {
      preview,
      inspect: null,
      inspectStatus: 'failed',
      serverCatalogRevision: null,
      expectedWorkspaceIds: [WORKSPACE_A.id],
      expectedAccountId: 'acct-a',
      expectedConnectionId: 'issue-tracker-main',
      expectedConnectionValues: {},
      connectionCheckedByCore: false,
    });
    expect(afterFailedInspect.steps.stage.status).toBe('unknown');

    const unknownSelect = {
      ...initial,
      observedCatalogRevision: 3,
      stagedVersionDigest: DECLARATION_DIGEST,
      steps: {
        ...initial.steps,
        stage: { ...initial.steps.stage, status: 'saved' as const },
        select: { ...initial.steps.select, status: 'unknown' as const, requestId: 'req_sel_1' },
      },
    };
    const afterAbsentSelectInspect = reconcileActivationFromLiveState(unknownSelect, {
      preview: { ...preview, catalogRevision: 3 },
      inspect: null,
      inspectStatus: 'not-found',
      serverCatalogRevision: 3,
      expectedWorkspaceIds: [WORKSPACE_A.id],
      expectedAccountId: 'acct-a',
      expectedConnectionId: 'issue-tracker-main',
      expectedConnectionValues: {},
      connectionCheckedByCore: true,
    });
    expect(afterAbsentSelectInspect.steps.select.status).toBe('unknown');
  });

  it('never confirms a people selection from a different connectionId or Workers-only binding', () => {
    const preview = projectConnectorPreview(
      samplePreview({ authentication: { kind: 'none' }, versionHeadersToConfirm: [] }) as never
    );
    const initial = createInitialActivationState(preview);
    const unknownSelect = {
      ...initial,
      observedCatalogRevision: 3,
      stagedVersionDigest: DECLARATION_DIGEST,
      steps: {
        ...initial.steps,
        stage: { ...initial.steps.stage, status: 'saved' as const },
        select: { ...initial.steps.select, status: 'unknown' as const, requestId: 'req_sel_1' },
      },
    };
    const workersOnlyOtherConn = {
      revision: 4,
      entry: {
        id: 'issue-tracker',
        removed: false,
        currentDigest: DECLARATION_DIGEST,
        binding: {
          revision: 1,
          enabled: true,
          connection: {
            kind: 'http-openapi' as const,
            connectionId: 'other-connection',
            endpoint: 'https://api.example.test',
            accountId: 'acct-a',
            connectionValues: {},
            workspaceIds: [WORKSPACE_A.id],
            audiences: { people: false, workers: true },
            grants: {},
          },
        },
      },
      versions: [
        {
          entryId: 'issue-tracker',
          digest: DECLARATION_DIGEST,
          createdAt: '2026-12-27T13:00:00Z',
          declaration: sampleProposal('none').declaration,
        },
      ],
    };
    const reconciled = reconcileActivationFromLiveState(unknownSelect, {
      preview: { ...preview, catalogRevision: 4 },
      inspect: workersOnlyOtherConn as never,
      inspectStatus: 'found',
      serverCatalogRevision: 4,
      expectedWorkspaceIds: [WORKSPACE_A.id],
      expectedAccountId: 'acct-a',
      expectedConnectionId: 'issue-tracker-main',
      expectedConnectionValues: {},
      connectionCheckedByCore: true,
    });
    expect(reconciled.steps.select.status).toBe('unknown');
    expect(reconciled.staleReason).toBeTruthy();
  });

  it('keeps stale reasons sticky across repeated reads and preserves fixed reviewed baselines', () => {
    const preview1 = projectConnectorPreview(
      samplePreview({
        authentication: { kind: 'none' },
        catalogRevision: 1,
        policyWrites: 10,
      }) as never
    );
    const state = createInitialActivationState(preview1);
    const preview2 = projectConnectorPreview(
      samplePreview({
        authentication: { kind: 'none' },
        catalogRevision: 2,
        policyWrites: 11,
      }) as never
    );
    const firstRead = reconcileActivationFromLiveState(state, {
      preview: preview2,
      inspect: null,
      inspectStatus: 'not-found',
      serverCatalogRevision: 2,
      expectedWorkspaceIds: [WORKSPACE_A.id],
      expectedAccountId: 'acct-a',
      expectedConnectionId: 'issue-tracker-main',
      expectedConnectionValues: {},
      connectionCheckedByCore: false,
    });
    expect(firstRead.staleReason).toBeTruthy();
    expect(firstRead.observedCatalogRevision).toBe(1);
    expect(firstRead.observedPolicyWrites).toBe(10);

    const secondRead = reconcileActivationFromLiveState(firstRead, {
      preview: preview2,
      inspect: null,
      inspectStatus: 'not-found',
      serverCatalogRevision: 2,
      expectedWorkspaceIds: [WORKSPACE_A.id],
      expectedAccountId: 'acct-a',
      expectedConnectionId: 'issue-tracker-main',
      expectedConnectionValues: {},
      connectionCheckedByCore: false,
    });
    expect(secondRead.staleReason).toBe(firstRead.staleReason);
    expect(secondRead.observedCatalogRevision).toBe(1);
    expect(secondRead.observedPolicyWrites).toBe(10);
  });

  it('never reuses a grant issued for secret r1 when r2 is selected', () => {
    const preview = projectConnectorPreview(
      samplePreview({
        usableGrants: [
          {
            audience: 'people',
            field: 'Authorization',
            grantId: GRANT_ID,
            referenceId: SECRET_REF_ID,
            secretVersion: 1,
            usable: true,
            reason: 'usable',
          },
        ],
      }) as never
    );
    const initialized = createInitialActivationState(preview, {
      existingSecretReferenceId: SECRET_REF_2,
      connectionCheckedByCore: true,
    });
    expect(initialized.secretReferenceId).toBe(SECRET_REF_2);
    expect(initialized.peopleGrantId).toBeNull();
    expect(initialized.steps.grant.status).toBe('pending');
  });
});

describe('OutsideSystemsScreen', () => {
  it('registers the Outside systems Tier A administration surface', () => {
    expect(surfaceById('outside-systems')).toMatchObject({
      path: '/settings/outside-systems',
      tier: 'A',
      nav: 'settings-admin',
    });
    expect(surfacesInGroup('settings-admin').map((surface) => surface.id)).toContain(
      'outside-systems'
    );
    expect(SURFACE_ELEMENTS['outside-systems']).toBeTruthy();
  });

  it('shows Core compiled facts writes-first, labels author text untrusted, highlights constant diffs, and never says allowed', async () => {
    const { operations } = setup();
    await pasteAndCheck(sampleProposal('header', { includeConnectionField: true }));

    expect(operations['action.connector-check']).toHaveBeenCalledTimes(1);
    expect(operations['administration.connector-stage']).not.toHaveBeenCalled();

    const actionsSection = screen.getByRole('region', { name: 'Actions' });
    const badges = within(actionsSection).getAllByText(/^(Write|Read)$/);
    expect(badges.map((node) => node.textContent)).toEqual(['Write', 'Read']);

    expect(screen.getAllByText('Author text (not verified by OpenKit)').length).toBe(2);
    expect(screen.getByText('Author says this is harmless.')).toBeVisible();
    // Connection-field description from the proposal is explicitly labeled unverified with no-secrets guidance.
    expect(
      screen.getByText(/Author note \(not verified by OpenKit\):.*Do not enter secrets here\./i)
    ).toBeVisible();

    const diffSection = screen.getByRole('region', { name: 'Changes from current version' });
    expect(within(diffSection).getByText(/Constant body\.mode/)).toBeVisible();
    expect(within(diffSection).getByText('preview')).toBeVisible();
    expect(within(diffSection).getByText('send')).toBeVisible();

    // Digests, revisions, and exact schemas stay closed inside "Technical details" until expanded.
    expect(screen.queryByText('Input schema (send_notice)')).not.toBeInTheDocument();
    expect(screen.queryByText('Proposal digest')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Technical details' }));
    expect(screen.getByText('Proposal digest')).toBeVisible();
    expect(screen.getByText('Input schema (send_notice)')).toBeVisible();
    expect(screen.getByText('Output schema (send_notice)')).toBeVisible();

    expect(screen.queryByRole('switch', { name: /worker/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/\ballowed\b/i)).not.toBeInTheDocument();
    expect(
      screen.getByText(
        /Agents and people can do only what Policy allows; Workers cannot use it yet\./i
      )
    ).toBeVisible();
  });

  it('blocks turning on a held proposal and makes zero write calls', async () => {
    const { operations } = setup({
      'action.connector-check': vi.fn().mockResolvedValue(
        samplePreview({
          selectionHeld: true,
          affectedRestrictions: [
            {
              statementId: 'pol_deny_notice',
              workspaceId: WORKSPACE_A.id,
              scope: 'action',
              effect: 'prohibit',
              actionId: 'send_notice',
              reason: 'workspace-rule-lifted-by-class-change',
              holdsSelection: true,
              detail: 'Changing send_notice from write to read would lift Workspace write rule.',
            },
          ],
        })
      ),
    });
    await pasteAndCheck();

    expect(screen.getAllByText('Held by Policy restrictions').length).toBeGreaterThan(0);
    expect(screen.getByText(/pol_deny_notice/)).toBeVisible();
    expect(screen.getByRole('link', { name: 'Open Server configuration' })).toHaveAttribute(
      'href',
      '/settings/configuration'
    );
    expect(screen.getByRole('button', { name: 'Turn on outside system' })).toBeDisabled();
    expect(operations['administration.connector-stage']).not.toHaveBeenCalled();
    expect(operations['administration.connector-select']).not.toHaveBeenCalled();
  });

  it('blocks activation when inputs change after check or when stage returns 409 stale revision', async () => {
    const { operations } = setup({
      'administration.connector-stage': vi
        .fn()
        .mockRejectedValue(new ApiCallError(409, 'Resource catalog revision conflict.')),
    });
    await pasteAndCheck(sampleProposal('none'));
    const addressField = screen.getByLabelText('HTTPS address');
    await userEvent.clear(addressField);
    await userEvent.type(addressField, 'https://other.example.test');
    expect(screen.getByText('Proposal changed after check')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Turn on outside system' })).toBeDisabled();

    operations['action.connector-check']!.mockResolvedValue(
      samplePreview({
        authentication: { kind: 'none' },
        versionHeadersToConfirm: [],
      })
    );
    await userEvent.click(screen.getByRole('button', { name: 'Check proposal' }));
    await screen.findByText(/What issue-tracker can read and change/);

    await userEvent.click(
      screen.getByRole('switch', { name: /compared https:\/\/api\.example\.test/i })
    );
    await userEvent.click(
      screen.getByRole('switch', { name: /confirmed each Action marked read/i })
    );
    await userEvent.type(screen.getByLabelText('Account label'), 'team-demo');
    await userEvent.click(screen.getByRole('button', { name: 'Turn on outside system' }));

    expect(await screen.findByText('Review is out of date')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Turn on outside system' })).toBeDisabled();
    expect(operations['administration.connector-select']).not.toHaveBeenCalled();
  });

  it('sends reviewed stage/select fields, real connectorTarget grant, clears secret from DOM, and runs one person read', async () => {
    const { operations } = setup();
    await pasteAndCheck();

    await userEvent.click(
      screen.getByRole('switch', { name: /compared https:\/\/api\.example\.test/i })
    );
    await userEvent.click(
      screen.getByRole('switch', { name: /confirmed each Action marked read/i })
    );
    await userEvent.click(screen.getByRole('switch', { name: /declared version header/i }));
    await userEvent.type(screen.getByLabelText('Account label'), 'acme-main');

    const secretField = screen.getByLabelText('Secret value') as HTMLInputElement;
    const canarySecret = ['tok', 'canary', 'secret', '9981'].join('_');
    await userEvent.type(secretField, canarySecret);

    await userEvent.click(screen.getByRole('button', { name: 'Turn on outside system' }));
    expect(await screen.findByText('Outside system turned on')).toBeVisible();

    expect(secretField.value).toBe('');
    expect(document.body.textContent).not.toContain(canarySecret);

    expect(operations['administration.connector-stage']).toHaveBeenCalledWith(
      expect.objectContaining({
        entryId: 'issue-tracker',
        expectedRevision: 2,
        expectedProposalDigest: PROPOSAL_DIGEST,
        proposedEndpoint: 'https://api.example.test',
        expectedPolicyWrites: 5,
      })
    );
    expect(operations['vault.server-mcp-secret-create']).toHaveBeenCalledTimes(1);
    const grantPayload = operations['vault.server-mcp-grant-create']!.mock.calls[0]?.[0];
    expect(grantPayload).toEqual(
      expect.objectContaining({
        referenceId: SECRET_REF_ID,
        connectorTarget: {
          entryId: 'issue-tracker',
          versionDigest: DECLARATION_DIGEST,
          slot: 'secret',
          audience: 'people',
          authentication: { kind: 'header', headerName: 'Authorization', scheme: 'bearer' },
          connection: {
            kind: 'http-openapi',
            connectionId: 'issue-tracker-main',
            endpoint: 'https://api.example.test',
            accountId: 'acme-main',
            connectionValues: {},
            workspaceIds: [WORKSPACE_A.id],
          },
        },
      })
    );
    expect(grantPayload).not.toHaveProperty('destination');
    expect(operations['administration.connector-select']).toHaveBeenCalledWith(
      expect.objectContaining({
        entryId: 'issue-tracker',
        expectedRevision: 3,
        expectedProposalDigest: PROPOSAL_DIGEST,
        expectedPolicyWrites: 5,
        confirmedVersionHeaders: [{ name: 'X-Api-Version', value: '2026-01' }],
        versionDigest: DECLARATION_DIGEST,
        connection: expect.objectContaining({
          kind: 'http-openapi',
          endpoint: 'https://api.example.test',
          accountId: 'acme-main',
          audiences: { people: true, workers: false },
          grants: { people: { secret: GRANT_ID } },
        }),
      })
    );

    // Post-activation read verification warns about first contact before Run read.
    await userEvent.click(screen.getByRole('button', { name: 'Find read Actions' }));
    expect(
      await screen.findByText(
        /Running this read contacts https:\/\/api\.example\.test for the first time using your signed-in account\./i
      )
    ).toBeVisible();
    await userEvent.click(await screen.findByRole('button', { name: 'Run read' }));
    expect(await screen.findByText(/tk_1/)).toBeVisible();
    expect(
      screen.getByText(/Outside data — treat text from an outside system as untrusted/)
    ).toBeVisible();
    expect(operations['action.read']).toHaveBeenCalledTimes(1);
  });

  it('locks editing during lost reply, reconciles with zero write repeats, and finishes missing step with original requestId', async () => {
    const selectMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('network connection dropped'))
      .mockResolvedValueOnce({ revision: 4 });
    const inspectMock = vi
      .fn()
      .mockRejectedValueOnce(new ApiCallError(404, 'Connector not found.'))
      .mockResolvedValueOnce({
        revision: 3,
        entry: {
          id: 'issue-tracker',
          removed: false,
          currentDigest: null,
          binding: null,
        },
        versions: [
          {
            entryId: 'issue-tracker',
            digest: DECLARATION_DIGEST,
            createdAt: '2026-12-27T13:00:00Z',
            declaration: sampleProposal('none').declaration,
          },
        ],
      });

    const { operations } = setup({
      'action.connector-check': vi.fn().mockResolvedValue(
        samplePreview({
          authentication: { kind: 'none' },
          versionHeadersToConfirm: [],
          activationSteps: [
            { step: 'stage', status: 'pending' },
            { step: 'secret', status: 'committed' },
            { step: 'grant', status: 'committed' },
            { step: 'select', status: 'pending' },
          ],
        })
      ),
      'administration.connector-inspect': inspectMock,
      'administration.connector-select': selectMock,
    });

    await pasteAndCheck(sampleProposal('none'));
    await userEvent.click(
      screen.getByRole('switch', { name: /compared https:\/\/api\.example\.test/i })
    );
    await userEvent.click(
      screen.getByRole('switch', { name: /confirmed each Action marked read/i })
    );
    await userEvent.type(screen.getByLabelText('Account label'), 'public-acct');
    await userEvent.click(screen.getByRole('button', { name: 'Turn on outside system' }));

    // Lost reply on select locks proposal recheck and inputs until state is verified.
    expect(await screen.findByText('Reply lost — check current state first')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Check proposal' })).toBeDisabled();
    expect(screen.getByLabelText('Account label')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Turn on outside system' })).toBeDisabled();

    const firstSelectRequestId = selectMock.mock.calls[0]?.[0]?.requestId;
    expect(typeof firstSelectRequestId).toBe('string');

    await userEvent.click(screen.getByRole('button', { name: 'Check current state' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Turn on outside system' })).toBeEnabled()
    );
    expect(operations['administration.connector-stage']).toHaveBeenCalledTimes(1);
    expect(selectMock).toHaveBeenCalledTimes(1);

    await userEvent.click(screen.getByRole('button', { name: 'Turn on outside system' }));
    expect(await screen.findByText('Outside system turned on')).toBeVisible();
    expect(operations['administration.connector-stage']).toHaveBeenCalledTimes(1);
    expect(selectMock).toHaveBeenCalledTimes(2);
    expect(selectMock.mock.calls[1]?.[0]?.requestId).toBe(firstSelectRequestId);
  });

  it('reconciles a lost reply after commit as Saved without sending a second select', async () => {
    const selectMock = vi.fn().mockRejectedValueOnce(new TypeError('connection reset after write'));
    const inspectMock = vi
      .fn()
      .mockRejectedValueOnce(new ApiCallError(404, 'Connector not found.'))
      .mockResolvedValueOnce({
        revision: 4,
        entry: {
          id: 'issue-tracker',
          removed: false,
          currentDigest: DECLARATION_DIGEST,
          binding: {
            revision: 1,
            enabled: true,
            connection: {
              kind: 'http-openapi',
              connectionId: 'issue-tracker-main',
              endpoint: 'https://api.example.test',
              accountId: 'public-acct',
              connectionValues: {},
              workspaceIds: [WORKSPACE_A.id],
              audiences: { people: true, workers: false },
              grants: {},
            },
          },
        },
        versions: [
          {
            entryId: 'issue-tracker',
            digest: DECLARATION_DIGEST,
            createdAt: '2026-12-27T13:00:00Z',
            declaration: sampleProposal('none').declaration,
          },
        ],
      });

    setup({
      'action.connector-check': vi.fn().mockResolvedValue(
        samplePreview({
          authentication: { kind: 'none' },
          versionHeadersToConfirm: [],
        })
      ),
      'administration.connector-inspect': inspectMock,
      'administration.connector-select': selectMock,
    });

    await pasteAndCheck(sampleProposal('none'));
    await userEvent.click(
      screen.getByRole('switch', { name: /compared https:\/\/api\.example\.test/i })
    );
    await userEvent.click(
      screen.getByRole('switch', { name: /confirmed each Action marked read/i })
    );
    await userEvent.type(screen.getByLabelText('Account label'), 'public-acct');
    await userEvent.click(screen.getByRole('button', { name: 'Turn on outside system' }));
    expect(await screen.findByText('Reply lost — check current state first')).toBeVisible();

    await userEvent.click(screen.getByRole('button', { name: 'Check current state' }));
    expect(await screen.findByText('Outside system turned on')).toBeVisible();
    expect(selectMock).toHaveBeenCalledTimes(1);
  });

  it('distinguishes a committed disable followed by failed inspect from a lost disable reply', async () => {
    const inspectMock = vi
      .fn()
      .mockResolvedValueOnce({
        revision: 4,
        entry: {
          id: 'issue-tracker',
          removed: false,
          currentDigest: DECLARATION_DIGEST,
          binding: {
            revision: 1,
            enabled: true,
            connection: {
              kind: 'http-openapi',
              connectionId: 'issue-tracker-main',
              endpoint: 'https://api.example.test',
              accountId: 'public-acct',
              connectionValues: {},
              workspaceIds: [WORKSPACE_A.id],
              audiences: { people: true, workers: false },
              grants: {},
            },
          },
        },
        versions: [],
      })
      .mockRejectedValueOnce(new TypeError('inspect timeout after disable'));

    setup({ 'administration.connector-inspect': inspectMock });
    await userEvent.type(await screen.findByLabelText('Installed entry ID'), 'issue-tracker');
    await userEvent.click(screen.getByRole('button', { name: 'Inspect system' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Turn off system' }));

    expect(await screen.findByText(/Turned off issue-tracker at catalog revision 5/)).toBeVisible();
    expect(
      screen.getByText(/could not reload its updated details\. Select Inspect system to refresh/i)
    ).toBeVisible();
  });

  it('loads a deep-linked Artifact version and guides administrators who lack Workspace read access to upload the file', async () => {
    const versionRead = vi
      .fn()
      .mockRejectedValueOnce(new ApiCallError(403, 'Workspace access denied.'));
    setup(
      { 'artifact.version-read': versionRead },
      `/settings/outside-systems?workspaceId=${WORKSPACE_A.id}&artifactId=art_00000000-0000-7000-8000-000000000099&version=2`
    );
    expect(
      await screen.findByText(/Ask the author for the proposal JSON file and upload it here/i)
    ).toBeVisible();
  });

  it('clears secret input and resets connection fields when switching to a different proposal target', async () => {
    const checkMock = vi
      .fn()
      .mockResolvedValueOnce(samplePreview())
      .mockResolvedValueOnce(
        samplePreview({
          entryId: 'billing-api',
          endpoint: 'https://billing.example.test',
          proposalDigest: `sha256:${'c'.repeat(64)}`,
          declarationDigest: `sha256:${'d'.repeat(64)}`,
        })
      );
    setup({ 'action.connector-check': checkMock });

    await pasteAndCheck();
    const accountField = screen.getByLabelText('Account label') as HTMLInputElement;
    const connectionField = screen.getByLabelText('Connection ID') as HTMLInputElement;
    const secretField = screen.getByLabelText('Secret value') as HTMLInputElement;
    await userEvent.type(accountField, 'acct-one');
    await userEvent.type(secretField, ['tok', 'first', 'system'].join('_'));
    expect(connectionField.value).toBe('issue-tracker-main');
    expect(secretField.value).not.toBe('');

    const otherProposal = {
      ...sampleProposal(),
      entryId: 'billing-api',
      endpoint: 'https://billing.example.test',
    };
    const textarea = screen.getByLabelText('Proposal JSON');
    fireEvent.change(textarea, { target: { value: JSON.stringify(otherProposal) } });
    await userEvent.click(screen.getByRole('button', { name: 'Check proposal' }));
    await screen.findByText(/What billing-api can read and change/);

    expect((screen.getByLabelText('Secret value') as HTMLInputElement).value).toBe('');
    expect((screen.getByLabelText('Account label') as HTMLInputElement).value).toBe('');
    expect((screen.getByLabelText('Connection ID') as HTMLInputElement).value).toBe(
      'billing-api-main'
    );
  });
});
