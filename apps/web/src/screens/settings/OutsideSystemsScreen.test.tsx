import { ApiCallError } from '@openkit/core-client';
import { fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { SURFACE_ELEMENTS } from '../../app/routes';
import { surfaceById, surfacesInGroup } from '../../app/surfaces';
import {
  createInitialActivationState,
  projectConnectorPreview,
  reconcileActivationFromLiveState,
} from './outside-systems-model';
import {
  DECLARATION_DIGEST,
  GRANT_ID,
  PROPOSAL_DIGEST,
  pasteAndCheck,
  SECRET_REF_2,
  SECRET_REF_ID,
  samplePreview,
  sampleProposal,
  setup,
  WORKSPACE_A,
  WORKSPACE_B,
} from './outside-systems-test-support';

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

    // V-5 disposition (REVIEW-LINE-P): explicit audience controls default to people only;
    // Workers stay off until explicitly selected and no permission is implied by selection.
    expect(screen.getByRole('switch', { name: 'People and their agents' })).toBeChecked();
    expect(screen.getByRole('switch', { name: 'Workers' })).not.toBeChecked();
    expect(screen.queryByText(/\ballowed\b/i)).not.toBeInTheDocument();
    expect(
      screen.getByText(
        /Turning this on connects issue-tracker to the selected Workspaces\. Policy still decides each use\. A Worker also needs this system in its Agent setup\./i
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
        .mockRejectedValue(
          new ApiCallError(409, 'Resource catalog revision conflict.', { code: 'conflict' })
        ),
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

  it('uses the reviewed version of the chosen saved secret for the new permission', async () => {
    const { operations } = setup({
      'vault.server-mcp-reference-list': vi.fn().mockResolvedValue({
        items: [
          { referenceId: SECRET_REF_ID, currentVersion: 3, status: 'active' },
          { referenceId: SECRET_REF_2, currentVersion: 7, status: 'active' },
        ],
      }),
    });
    await pasteAndCheck();
    await userEvent.click(
      await screen.findByRole('button', { name: /reuse an existing Server Vault secret/i })
    );
    await userEvent.click(await screen.findByRole('option', { name: `${SECRET_REF_2} (v7)` }));
    await userEvent.type(screen.getByLabelText('Account label'), 'acme-main');
    for (const name of [
      /compared https:\/\/api\.example\.test/i,
      /confirmed each Action marked read/i,
      /declared version header/i,
    ])
      await userEvent.click(screen.getByRole('switch', { name }));
    await userEvent.click(screen.getByRole('button', { name: 'Turn on outside system' }));
    expect(await screen.findByText('Outside system turned on')).toBeVisible();
    expect(operations['vault.server-mcp-secret-create']).not.toHaveBeenCalled();
    expect(operations['vault.server-mcp-grant-create']).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        referenceId: SECRET_REF_2,
        connectorTarget: expect.objectContaining({
          expectedVersion: 7,
          slot: 'secret',
          audience: 'people',
        }),
      })
    );
  });

  it('sends reviewed stage/select fields, real connectorTarget grant, clears secret from DOM, and runs one person read', async () => {
    const list = vi.fn().mockResolvedValue({ revision: 2, entries: [] });
    const { operations } = setup({
      'administration.connector-list': list,
      'administration.connector-select': vi.fn(async () => {
        list.mockResolvedValue({
          revision: 4,
          entries: [
            {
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
                  accountId: 'acme-main',
                  connectionValues: {},
                  workspaceIds: [WORKSPACE_A.id],
                  audiences: { people: true, workers: false },
                  grants: { people: { secret: GRANT_ID } },
                },
              },
            },
          ],
        });
        return { revision: 4 };
      }),
    });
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
          expectedVersion: 1,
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

  function selectionSetup(nextRevision: 3 | 4) {
    const selected = {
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
    };
    const snapshot = (catalogRevision: 2 | 3 | 4) =>
      samplePreview({
        authentication: { kind: 'none' },
        versionHeadersToConfirm: [],
        catalogRevision,
        currentSelection:
          catalogRevision === 4
            ? {
                versionDigest: DECLARATION_DIGEST,
                bindingRevision: 1,
                endpoint: selected.entry.binding.connection.endpoint,
                accountId: 'public-acct',
                audiences: selected.entry.binding.connection.audiences,
                declaration: selected.versions[0]!.declaration,
              }
            : null,
        activationSteps: ['stage', 'secret', 'grant', 'select'].map((step) => ({
          step,
          status:
            (step === 'stage' && catalogRevision < 3) || (step === 'select' && catalogRevision < 4)
              ? 'pending'
              : 'committed',
        })),
      });
    const selectMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('network connection dropped'))
      .mockResolvedValueOnce({ revision: 4 });
    const { operations } = setup({
      'action.connector-check': vi
        .fn()
        .mockResolvedValueOnce(snapshot(2))
        .mockResolvedValueOnce(snapshot(nextRevision))
        .mockResolvedValue(snapshot(4)),
      'administration.connector-inspect': vi
        .fn()
        .mockRejectedValueOnce(new ApiCallError(404, 'Connector not found.'))
        .mockResolvedValueOnce(
          nextRevision === 4
            ? selected
            : {
                revision: 3,
                entry: { id: 'issue-tracker', removed: false, currentDigest: null, binding: null },
                versions: selected.versions,
              }
        )
        .mockResolvedValue(selected),
      'administration.connector-select': selectMock,
    });
    return { operations, selectMock };
  }

  async function repeatSelection(selectMock: ReturnType<typeof vi.fn>) {
    const original = structuredClone(selectMock.mock.calls[0]![0]);
    expect(original.requestId).toEqual(expect.any(String));
    await userEvent.click(screen.getByRole('button', { name: 'Check current state' }));
    const retry = await screen.findByRole('button', { name: 'Send the same request again' });
    expect(screen.getByText('Outcome unknown', { exact: true })).toBeVisible();
    expect(screen.getByText(new RegExp(original.requestId))).toBeVisible();
    expect(screen.queryByText('Outside system turned on')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Turn on outside system' })).toBeDisabled();
    expect(selectMock).toHaveBeenCalledTimes(1);
    await userEvent.click(retry);
    expect(await screen.findByText('Outside system turned on')).toBeVisible();
    expect(selectMock.mock.calls.map(([request]) => request)).toEqual([original, original]);
  }

  it('keeps an unconfirmed selection locked until an explicit repeat with the same request and input', async () => {
    const { operations, selectMock } = selectionSetup(3);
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

    await repeatSelection(selectMock);
    expect(operations['administration.connector-stage']).toHaveBeenCalledTimes(1);
  });

  it.each(['lost reply', 'no request'])(
    'requires an original result when a live binding matches the review (%s)',
    async (attempt) => {
      const { operations, selectMock } = selectionSetup(4);
      await pasteAndCheck(sampleProposal('none'));
      await userEvent.click(
        screen.getByRole('switch', { name: /compared https:\/\/api\.example\.test/i })
      );
      await userEvent.click(
        screen.getByRole('switch', { name: /confirmed each Action marked read/i })
      );
      await userEvent.type(screen.getByLabelText('Account label'), 'public-acct');
      if (attempt === 'no request') {
        await userEvent.click(screen.getByRole('button', { name: 'Check current state' }));
        expect(await screen.findByText('Review is out of date')).toBeVisible();
        expect(
          screen.getByRole('switch', { name: /compared https:\/\/api\.example\.test/i })
        ).not.toBeChecked();
        expect(
          screen.getByRole('switch', { name: /confirmed each Action marked read/i })
        ).not.toBeChecked();
        expect(screen.getByRole('button', { name: 'Turn on outside system' })).toBeDisabled();
        expect(operations['administration.connector-stage']).not.toHaveBeenCalled();
        expect(selectMock).not.toHaveBeenCalled();
        expect(screen.queryByText('Outside system turned on')).not.toBeInTheDocument();
        return;
      }
      await userEvent.click(screen.getByRole('button', { name: 'Turn on outside system' }));
      expect(await screen.findByText('Reply lost — check current state first')).toBeVisible();

      await repeatSelection(selectMock);
      expect(operations['administration.connector-stage']).toHaveBeenCalledTimes(1);
    }
  );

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

  it('links View activity after a lost read to /workspace/usage with the original target Workspace and requestId without repeating the read', async () => {
    const readMock = vi.fn().mockRejectedValueOnce(new TypeError('network dropped'));
    const { operations } = setup({
      'administration.connector-list': vi.fn().mockResolvedValue({
        revision: 3,
        entries: [
          {
            id: 'issue-tracker',
            currentDigest: DECLARATION_DIGEST,
            removed: false,
            binding: {
              revision: 1,
              enabled: true,
              connection: {
                kind: 'http-openapi',
                connectionId: 'issue-tracker-main',
                endpoint: 'https://api.example.test',
                accountId: 'acct',
                connectionValues: {},
                workspaceIds: [WORKSPACE_A.id, WORKSPACE_B.id],
                audiences: { people: true, workers: false },
                grants: {},
              },
            },
          },
        ],
      }),
      'action.read': readMock,
    });

    // Select WORKSPACE_B (Finance) in the Test one read Action picker while WORKSPACE_A is default.
    const workspacePicker = await screen.findByLabelText('Workspace');
    await userEvent.click(workspacePicker);
    await userEvent.click(await screen.findByRole('option', { name: WORKSPACE_B.name }));
    await userEvent.click(screen.getByRole('button', { name: 'Find read Actions' }));
    await screen.findByRole('button', { name: 'Run read' });
    await userEvent.click(screen.getByRole('button', { name: 'Run read' }));

    expect(await screen.findByText('Outcome unknown')).toBeVisible();
    expect(readMock).toHaveBeenCalledTimes(1);
    const sent = readMock.mock.calls[0]?.[0] as { workspaceId: string; requestId: string };
    expect(sent.workspaceId).toBe(WORKSPACE_B.id);
    expect(sent.requestId).toEqual(expect.any(String));

    const activityLink = screen.getByRole('link', { name: 'View activity' });
    expect(activityLink).toHaveAttribute(
      'href',
      `/workspace/usage?workspaceId=${encodeURIComponent(WORKSPACE_B.id)}&requestId=${encodeURIComponent(sent.requestId)}`
    );
    expect(operations['action.read']).toHaveBeenCalledTimes(1);
  });
});
