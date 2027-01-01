import { ApiCallError } from '@openkit/core-client';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { coreFailure } from '../../test/operation-failure';
import {
  leaveLabel,
  lookAgain,
  lookLabel,
  repeatLabel,
  unknownOutcome,
} from '../../test/sent-change';
import {
  createInitialActivationState,
  PROPOSAL_CHECK_UNVERIFIED,
  PROPOSAL_READ_ONLY_NOTICE,
  projectConnectorPreview,
  type ReviewedConnectorEntry,
  reconcileActivationFromLiveState,
} from './outside-systems-model';
import {
  DECLARATION_DIGEST,
  GRANT_ID,
  liveServer,
  PROPOSAL_DIGEST,
  pasteAndCheck,
  SECRET_REF_2,
  SECRET_REF_ID,
  samplePreview,
  sampleProposal,
  setup,
  supplyReview,
  WORKSPACE_A,
  WORKSPACE_B,
} from './outside-systems-test-support';

/** One control of the review and the test read, found in the page and not from a list of names. */
interface ReviewControl {
  readonly element: HTMLElement;
  readonly name: string;
  readonly value: string;
  readonly disabled: boolean;
  /** Holds a value or a choice of the person, unlike a command button. */
  readonly isInput: boolean;
}

function reviewControls(): ReviewControl[] {
  const installed = screen.getByRole('heading', { name: 'Inspect an installed system' });
  return [...document.querySelectorAll<HTMLElement>('input, textarea, button')]
    .filter(
      (element) =>
        !element.closest('[aria-hidden="true"]') &&
        element.getAttribute('type') !== 'file' &&
        element.compareDocumentPosition(installed) & Node.DOCUMENT_POSITION_FOLLOWING
    )
    .map((element) => {
      const field = element as HTMLInputElement;
      const isButton = element instanceof HTMLButtonElement;
      const isPicker = isButton && element.getAttribute('aria-haspopup') === 'listbox';
      const isDisclosure = isButton && !isPicker && element.hasAttribute('aria-expanded');
      const label = isPicker
        ? element.closest('.ok-field')?.querySelector('label, .ok-field-label')
        : null;
      return {
        element,
        name:
          label?.textContent ??
          element.getAttribute('aria-label') ??
          (field.labels?.[0] ?? element).textContent ??
          '',
        value: isPicker
          ? (element.textContent ?? '')
          : isDisclosure
            ? String(element.getAttribute('aria-expanded'))
            : field.type === 'checkbox'
              ? String(field.checked)
              : isButton
                ? ''
                : field.value,
        disabled: field.disabled,
        isInput: !isButton || isPicker || isDisclosure,
      };
    });
}

async function changeControl({ element, value }: ReviewControl) {
  if (element.getAttribute('aria-haspopup') === 'listbox') {
    await userEvent.click(element);
    const options = await screen.findAllByRole('option');
    await userEvent.click(
      options.find((option) => option.getAttribute('aria-selected') !== 'true')!
    );
  } else if (
    element instanceof HTMLButtonElement ||
    (element as HTMLInputElement).type === 'checkbox'
  )
    await userEvent.click(element);
  else
    fireEvent.change(element, {
      target: { value: element.id === 'outside-system-read-args' ? '{"page":1}' : `x${value}` },
    });
}

function pageState() {
  return {
    text: document.body.textContent?.replace(REQUEST_ID, 'request ID'),
    controls: reviewControls().map(({ element: _element, ...control }) => control),
  };
}

const REQUEST_ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

describe('outside-systems-model safety invariants', () => {
  it('waits without an out-of-date notice when the only catalog change is the lost stage', () => {
    const preview = projectConnectorPreview(
      samplePreview({ authentication: { kind: 'none' }, versionHeadersToConfirm: [] }) as never
    );
    const initial = createInitialActivationState(preview);
    const unknownStage = {
      ...initial,
      steps: {
        ...initial.steps,
        stage: { ...initial.steps.stage, requestId: 'req_stage_1' },
      },
    };
    const stagedOnly = {
      revision: 3,
      readSet: supplyReview(3),
      entry: { id: 'issue-tracker', removed: false, currentDigest: null, binding: null },
      versions: [
        {
          entryId: 'issue-tracker',
          digest: DECLARATION_DIGEST,
          createdAt: '2026-12-27T13:00:00Z',
          declaration: sampleProposal('none').declaration,
        },
      ],
    };
    const afterOwnStage = reconcileActivationFromLiveState(unknownStage, {
      pendingStep: 'stage',
      preview: { ...preview, catalogRevision: 3, readSet: supplyReview(3) },
      inspect: stagedOnly as never,
      inspectStatus: 'found',
      serverReadSet: supplyReview(3),
      expectedWorkspaceIds: [WORKSPACE_A.id],
      expectedAccountId: 'acct-a',
      expectedConnectionId: 'issue-tracker-main',
      expectedConnectionValues: {},
      connectionCheckedByCore: false,
    });
    expect(afterOwnStage.staleReason).toBeNull();
    expect(afterOwnStage.observedReadSet).toEqual(initial.observedReadSet);
  });

  it('never confirms a people selection from a different connectionId or Workers-only binding', () => {
    const preview = projectConnectorPreview(
      samplePreview({ authentication: { kind: 'none' }, versionHeadersToConfirm: [] }) as never
    );
    const initial = createInitialActivationState(preview);
    const unknownSelect = {
      ...initial,
      observedReadSet: supplyReview(3),
      stagedVersionDigest: DECLARATION_DIGEST,
      reviewedEntry: {
        found: true as const,
        removed: false,
        currentDigest: null,
        binding: null,
        versionDigests: [DECLARATION_DIGEST],
      },
      steps: {
        ...initial.steps,
        stage: { ...initial.steps.stage, status: 'saved' as const },
        select: { ...initial.steps.select, requestId: 'req_sel_1' },
      },
    };
    const workersOnlyOtherConn = {
      revision: 4,
      readSet: supplyReview(4),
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
      pendingStep: 'select',
      preview: { ...preview, catalogRevision: 4, readSet: supplyReview(4) },
      inspect: workersOnlyOtherConn as never,
      inspectStatus: 'found',
      serverReadSet: supplyReview(4),
      expectedWorkspaceIds: [WORKSPACE_A.id],
      expectedAccountId: 'acct-a',
      expectedConnectionId: 'issue-tracker-main',
      expectedConnectionValues: {},
      connectionCheckedByCore: true,
    });
    expect(reconciled.staleReason).toBeTruthy();
  });

  it('keeps stale reasons sticky across repeated reads and preserves fixed reviewed baselines', () => {
    const preview1 = projectConnectorPreview(
      samplePreview({
        authentication: { kind: 'none' },
        catalogRevision: 1,
        policyWrites: 10,
        readSet: supplyReview(1, 10),
      }) as never
    );
    const state = createInitialActivationState(preview1);
    const preview2 = projectConnectorPreview(
      samplePreview({
        authentication: { kind: 'none' },
        catalogRevision: 2,
        policyWrites: 11,
        readSet: supplyReview(2, 11),
      }) as never
    );
    const firstRead = reconcileActivationFromLiveState(state, {
      preview: preview2,
      inspect: null,
      inspectStatus: 'not-found',
      serverReadSet: supplyReview(2, 11),
      expectedWorkspaceIds: [WORKSPACE_A.id],
      expectedAccountId: 'acct-a',
      expectedConnectionId: 'issue-tracker-main',
      expectedConnectionValues: {},
      connectionCheckedByCore: false,
    });
    expect(firstRead.staleReason).toBeTruthy();
    expect(firstRead.observedReadSet).toEqual(supplyReview(1, 10));

    const secondRead = reconcileActivationFromLiveState(firstRead, {
      preview: preview2,
      inspect: null,
      inspectStatus: 'not-found',
      serverReadSet: supplyReview(2, 11),
      expectedWorkspaceIds: [WORKSPACE_A.id],
      expectedAccountId: 'acct-a',
      expectedConnectionId: 'issue-tracker-main',
      expectedConnectionValues: {},
      connectionCheckedByCore: false,
    });
    expect(secondRead.staleReason).toBe(firstRead.staleReason);
    expect(secondRead.observedReadSet).toEqual(supplyReview(1, 10));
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

describe('outside-systems review table', () => {
  const otherDigest = `sha256:${'c'.repeat(64)}`;
  const absent = { found: false as const };
  const connection = {
    kind: 'http-openapi' as const,
    connectionId: 'issue-tracker-main',
    endpoint: 'https://api.example.test',
    accountId: 'acct-a',
    connectionValues: {},
    workspaceIds: [WORKSPACE_A.id],
    audiences: { people: true, workers: false },
    grants: {},
  };
  const staged = {
    found: true as const,
    removed: false,
    currentDigest: null,
    binding: null,
    versionDigests: [DECLARATION_DIGEST],
  };
  const selected = {
    found: true as const,
    removed: false,
    currentDigest: DECLARATION_DIGEST,
    binding: { revision: 1, enabled: true, connection },
    versionDigests: [DECLARATION_DIGEST],
  };

  function previewAt(revision: number, policy = 5) {
    return projectConnectorPreview(
      samplePreview({
        authentication: { kind: 'none' },
        versionHeadersToConfirm: [],
        catalogRevision: revision,
        readSet: supplyReview(revision, policy),
      }) as never
    );
  }

  function inspectOf(
    entry: Exclude<ReviewedConnectorEntry, { found: false }>,
    revision: number,
    policy = 5
  ) {
    return {
      revision,
      readSet: supplyReview(revision, policy),
      entry: {
        id: 'issue-tracker',
        removed: entry.removed,
        currentDigest: entry.currentDigest,
        binding: entry.binding,
      },
      versions: entry.versionDigests.map((digest) => ({
        entryId: 'issue-tracker',
        digest,
        createdAt: '2026-12-27T13:00:00Z',
        declaration: sampleProposal('none').declaration,
      })),
    };
  }

  function decide(input: {
    readonly base: ReviewedConnectorEntry;
    readonly live: ReviewedConnectorEntry;
    readonly step?: 'stage' | 'select' | 'secret';
    readonly status?: 'pending' | 'saved';
    readonly requestId?: string | null;
    readonly from?: number;
    readonly to?: number;
    readonly fromPolicy?: number;
    readonly toPolicy?: number;
    readonly pendingConnectionId?: string;
    readonly pendingWorkspaceIds?: readonly string[];
    readonly formConnectionId?: string;
    readonly listedDespiteMiss?: boolean;
    readonly failed?: boolean;
    readonly priorStale?: string;
  }) {
    const from = input.from ?? 2;
    const to = input.to ?? from;
    const preview = previewAt(to, input.toPolicy ?? 5);
    const initial = createInitialActivationState(previewAt(from, input.fromPolicy ?? 5));
    const step = input.step ?? 'stage';
    const state = {
      ...initial,
      observedReadSet: supplyReview(from, input.fromPolicy ?? 5),
      reviewedEntry: input.base,
      stagedVersionDigest: input.base.found ? DECLARATION_DIGEST : null,
      staleReason: input.priorStale ?? null,
      pendingSelection:
        input.pendingConnectionId === undefined
          ? null
          : {
              versionDigest: DECLARATION_DIGEST,
              connection: {
                ...connection,
                connectionId: input.pendingConnectionId,
                ...(input.pendingWorkspaceIds ? { workspaceIds: input.pendingWorkspaceIds } : {}),
              },
            },
      steps: {
        ...initial.steps,
        [step]: {
          ...initial.steps[step],
          status: input.status ?? 'pending',
          requestId: input.requestId === undefined ? 'req_1' : input.requestId,
        },
      },
    };
    const livePreview = previewAt(to, input.toPolicy ?? 5);
    return reconcileActivationFromLiveState(state, {
      pendingStep: input.status === 'saved' ? undefined : step,
      preview: input.failed ? preview : livePreview,
      inspect:
        input.failed || !input.live.found
          ? null
          : (inspectOf(input.live, to, input.toPolicy ?? 5) as never),
      inspectStatus: input.failed ? 'failed' : input.live.found ? 'found' : 'not-found',
      serverReadSet: input.failed ? null : supplyReview(to, input.toPolicy ?? 5),
      expectedWorkspaceIds: [WORKSPACE_A.id],
      expectedAccountId: 'acct-a',
      expectedConnectionId: input.formConnectionId ?? 'issue-tracker-main',
      expectedConnectionValues: {},
      connectionCheckedByCore: false,
      ...(input.listedDespiteMiss ? { listedDespiteMiss: true } : {}),
    });
  }

  const reviews: {
    name: string;
    input: Parameters<typeof decide>[0];
    stale: boolean;
    checkOriginal?: boolean;
  }[] = [
    {
      name: 'the lost stage is the only new entry',
      checkOriginal: true,
      input: { base: absent, live: staged, to: 3 },
      stale: false,
    },
    {
      name: 'no change arrived',
      input: { base: staged, live: staged, from: 3, to: 3 },
      stale: false,
    },
    {
      name: 'the stage and another entry arrived',
      input: { base: absent, live: staged, to: 4 },
      stale: false,
    },
    {
      name: 'only another entry arrived',
      checkOriginal: true,
      input: { base: absent, live: absent, to: 3 },
      stale: true,
    },
    {
      name: 'an additional version arrived',
      input: {
        base: absent,
        live: { ...staged, versionDigests: [DECLARATION_DIGEST, otherDigest] },
        to: 3,
      },
      stale: true,
    },
    {
      name: 'the entry was already present',
      input: {
        base: staged,
        live: staged,
        status: 'saved',
        requestId: null,
        to: 3,
      },
      stale: true,
    },
    {
      name: 'the selection matches the original request',
      input: {
        base: selected,
        live: selected,
        step: 'select',
        from: 3,
        to: 4,
        pendingConnectionId: 'issue-tracker-main',
        formConnectionId: 'form-later',
      },
      stale: false,
    },
    {
      name: 'the order of Workspaces changed',
      input: {
        base: staged,
        live: {
          found: true,
          removed: false,
          currentDigest: DECLARATION_DIGEST,
          binding: {
            revision: 1,
            enabled: true,
            connection: {
              ...connection,
              workspaceIds: [WORKSPACE_B.id, WORKSPACE_A.id],
            },
          },
          versionDigests: [DECLARATION_DIGEST],
        },
        step: 'select',
        from: 3,
        to: 4,
        pendingConnectionId: 'issue-tracker-main',
        pendingWorkspaceIds: [WORKSPACE_A.id, WORKSPACE_B.id],
      },
      stale: true,
    },
    {
      name: 'another connection was selected',
      input: {
        base: staged,
        live: {
          ...selected,
          binding: {
            revision: 1,
            enabled: true,
            connection: { ...connection, connectionId: 'other-connection' },
          },
        },
        step: 'select',
        from: 3,
        to: 4,
        pendingConnectionId: 'issue-tracker-main',
      },
      stale: true,
    },
    {
      name: 'a selection followed the lost stage',
      input: { base: absent, live: selected, to: 4 },
      stale: true,
    },
    {
      name: 'the selection changed revision',
      input: {
        base: selected,
        live: {
          ...selected,
          binding: { revision: 3, enabled: true, connection },
        },
        step: 'select',
        from: 3,
        to: 5,
        pendingConnectionId: 'issue-tracker-main',
      },
      stale: true,
    },
    {
      name: 'the entry was removed',
      input: {
        base: absent,
        live: { ...staged, removed: true },
        to: 3,
      },
      stale: true,
    },
    {
      name: 'Policy changed',
      input: { base: absent, live: staged, to: 3, toPolicy: 9 },
      stale: true,
    },
    {
      name: 'the secret was published',
      input: {
        base: staged,
        live: staged,
        step: 'secret',
        from: 3,
        to: 4,
      },
      stale: true,
    },
    {
      name: 'the selection was acknowledged',
      input: {
        base: selected,
        live: selected,
        step: 'select',
        status: 'saved',
        requestId: 'req_select',
        from: 3,
        to: 8,
      },
      stale: false,
    },
    {
      name: 'a saved selection was present at opening',
      input: {
        base: selected,
        live: selected,
        step: 'select',
        status: 'saved',
        requestId: null,
        from: 3,
        to: 4,
      },
      stale: true,
    },
    { name: 'the read failed', input: { base: absent, live: staged, failed: true }, stale: false },
    {
      name: 'the list and inspection disagree',
      input: { base: staged, live: staged, from: 3, to: 3, listedDespiteMiss: true },
      stale: false,
    },
    {
      name: 'a preceding review was already stale',
      input: {
        base: staged,
        live: staged,
        from: 3,
        to: 3,
        priorStale: 'The Server catalog or Policy changed. Check the proposal again.',
      },
      stale: true,
    },
  ];
  it.each(reviews)(
    'checks whether the review is stale when $name',
    ({ input, stale, checkOriginal }) => {
      const result = decide(input);
      if (input.priorStale) expect(result.staleReason).toBe(input.priorStale);
      else if (stale) expect(result.staleReason).toBeTruthy();
      else expect(result.staleReason).toBeNull();
      if (input.failed || input.listedDespiteMiss) expect(result.inspection).toBeNull();
      if (checkOriginal) {
        expect(result.observedReadSet).toEqual(supplyReview(2));
        if (input.live === absent) expect(result.steps.stage.requestId).toBe('req_1');
      }
      if (input.status === 'saved' && input.step === undefined)
        expect(result.steps.stage.status).toBe('saved');
    }
  );

  it('still reports a revoked grant when the catalog entry is unchanged', () => {
    const preview = projectConnectorPreview(
      samplePreview({
        versionHeadersToConfirm: [],
        catalogRevision: 4,
        readSet: supplyReview(4),
      }) as never
    );
    const initial = createInitialActivationState(preview);
    const state = {
      ...initial,
      observedReadSet: supplyReview(4),
      reviewedEntry: selected,
      peopleGrantId: GRANT_ID,
      secretReferenceId: SECRET_REF_ID,
      steps: {
        ...initial.steps,
        stage: { ...initial.steps.stage, status: 'saved' as const, requestId: null },
        select: { ...initial.steps.select, status: 'saved' as const, requestId: null },
      },
    };
    const reconciled = reconcileActivationFromLiveState(state, {
      preview,
      inspect: inspectOf(selected, 4) as never,
      inspectStatus: 'found',
      serverReadSet: supplyReview(4),
      expectedWorkspaceIds: [WORKSPACE_A.id],
      expectedAccountId: 'acct-a',
      expectedConnectionId: 'issue-tracker-main',
      expectedConnectionValues: {},
      connectionCheckedByCore: true,
    });
    expect(reconciled.staleReason).toBe(
      'OpenKit could not confirm the permission for this secret. Review it in Vault administration.'
    );
  });
});

describe('OutsideSystemsScreen', () => {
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
          await coreFailure(409, 'conflict', 'Resource catalog revision conflict.')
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
      ...liveServer('header').operations,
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
    const { operations } = setup(liveServer('header').operations);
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
        expectedReadSet: supplyReview(2),
        expectedProposalDigest: PROPOSAL_DIGEST,
        proposedEndpoint: 'https://api.example.test',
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
        expectedReadSet: supplyReview(3),
        expectedProposalDigest: PROPOSAL_DIGEST,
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

  /** The first reply to a selection is lost, before or after the Server carried it out. */
  function selectionSetup(carriedOut: boolean) {
    const live = liveServer('none');
    const selectMock = live.operations['administration.connector-select'];
    selectMock.mockImplementationOnce(async ({ connection }) => {
      if (carriedOut) {
        live.server.entries['issue-tracker'] = { connection };
        live.server.catalog += 1;
      }
      throw new TypeError('network connection dropped');
    });
    if (carriedOut)
      selectMock.mockImplementationOnce(async () => ({ revision: live.server.catalog }));
    const { operations } = setup(live.operations);
    return { operations, selectMock, server: live.server };
  }

  async function repeatSelection(selectMock: ReturnType<typeof vi.fn>) {
    const original = structuredClone(selectMock.mock.calls[0]!);
    expect(original[0].requestId).toEqual(expect.any(String));
    await lookAgain(userEvent.setup());
    await screen.findByText('Current Server settings');
    const retry = await screen.findByRole('button', { name: repeatLabel });
    expect(screen.getByText(unknownOutcome.select)).toBeVisible();
    expect(screen.queryByText('Outside system turned on')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Turn on outside system' })).toBeDisabled();
    expect(selectMock).toHaveBeenCalledTimes(1);
    await userEvent.click(retry);
    expect(await screen.findByText('Outside system turned on')).toBeVisible();
    expect(selectMock.mock.calls).toEqual([original, original]);
  }

  it('keeps an unconfirmed selection locked until an explicit repeat with the same request and input', async () => {
    const { operations, selectMock } = selectionSetup(false);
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
    await screen.findByText(unknownOutcome.select);
    expect(screen.getByRole('button', { name: 'Check proposal' })).toBeDisabled();
    expect(screen.getByLabelText('Account label')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Turn on outside system' })).toBeDisabled();

    await repeatSelection(selectMock);
    expect(operations['administration.connector-stage']).toHaveBeenCalledTimes(1);
  });

  it('says that a secret may have been saved until the person leaves the attempt', async () => {
    const canary = ['tok', 'ended', 'secret', '4410'].join('_');
    const live = liveServer('header');
    const { operations, showPage } = setup({
      ...live.operations,
      'vault.server-mcp-secret-create': vi
        .fn()
        .mockRejectedValue(new TypeError('network connection dropped')),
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
    await userEvent.type(screen.getByLabelText('Secret value'), canary);
    await userEvent.click(screen.getByRole('button', { name: 'Turn on outside system' }));
    const sentence = 'A secret may have been saved. Look under saved secrets.';
    const checkNotice = async () => {
      expect(await screen.findByText(unknownOutcome.saveSecret)).toBeVisible();
      expect(screen.getByText(sentence)).toBeVisible();
      expect(screen.queryByRole('button', { name: repeatLabel })).toBeNull();
      expect(document.body.textContent).not.toContain(canary);
      expect(screen.queryByDisplayValue(canary)).toBeNull();
    };
    await checkNotice();
    expect(screen.getByText(/What issue-tracker can read and change/)).toBeVisible();
    expect(screen.getByText('2. Save secret in Server Vault')).toBeVisible();
    live.operations['action.connector-check'].mockRejectedValueOnce(
      await coreFailure(403, 'workspace_access_denied', 'Access denied.')
    );
    await lookAgain(userEvent.setup());
    await screen.findByText(/Couldn't check just now/);
    await checkNotice();

    showPage(<main>Settings</main>);
    expect(screen.queryByText(sentence)).toBeNull();
    showPage();
    const step = 'issue-tracker · 2. Save secret in Server Vault';
    expect(await screen.findByText(step)).toBeVisible();
    await checkNotice();
    const other = {
      ...sampleProposal(),
      entryId: 'billing-api',
      endpoint: 'https://billing.example.test',
    };
    fireEvent.change(screen.getByLabelText('Proposal JSON'), {
      target: { value: JSON.stringify(other) },
    });
    await userEvent.click(screen.getByRole('button', { name: 'Check proposal' }));
    expect(await screen.findByText(/What billing-api can read and change/)).toBeVisible();
    expect(screen.getByText(step)).toBeVisible();
    await checkNotice();
    await userEvent.click(screen.getByRole('button', { name: leaveLabel }));
    expect(operations['vault.server-mcp-secret-create']).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(sentence)).toBeNull();
    expect(screen.getByRole('button', { name: 'Check proposal' })).toBeEnabled();
  });

  it.each([
    ['stage', '1. Save this definition'],
    ['secret', '2. Save secret in Server Vault'],
    ['grant', '3. Permission for people and their agents'],
    ['select', '4. Turn on for chosen Workspaces'],
  ] as const)(
    'locks the form while %s is unanswered, including after the current state is read',
    async (step, label) => {
      const lost = new TypeError('network connection dropped');
      const operation = {
        stage: 'administration.connector-stage',
        secret: 'vault.server-mcp-secret-create',
        grant: 'vault.server-mcp-grant-create',
        select: 'administration.connector-select',
      }[step];
      const call = vi.fn().mockRejectedValueOnce(lost);
      const live = liveServer('header');
      setup({ ...live.operations, [operation]: call });
      await pasteAndCheck();
      for (const name of [
        /compared https:\/\/api\.example\.test/i,
        /confirmed each Action marked read/i,
        /declared version header/i,
      ])
        await userEvent.click(screen.getByRole('switch', { name }));
      await userEvent.type(screen.getByLabelText('Account label'), 'acme-main');
      await userEvent.type(screen.getByLabelText('Secret value'), 'desk-note');
      await userEvent.click(screen.getByRole('button', { name: 'Turn on outside system' }));
      const message = {
        stage: unknownOutcome.stage,
        select: unknownOutcome.select,
        grant: unknownOutcome.grant,
        secret: unknownOutcome.saveSecret,
      }[step];
      await screen.findByText(message);
      const requestId = call.mock.calls[0]![0].requestId ?? call.mock.calls[0]![1].requestId;
      expect(requestId).toEqual(expect.any(String));
      const enabled = () =>
        reviewControls()
          .filter((control) => !control.disabled)
          .map((control) => control.name);
      // Testing a read and opening details send no step and change no input of the review.
      const unlocked = ['Technical details', 'Workspace', 'Find read Actions'];

      const allowed = [
        lookLabel,
        leaveLabel,
        ...unlocked,
        ...(step === 'stage' || step === 'select' ? [repeatLabel] : []),
      ].sort();
      expect(enabled().sort()).toEqual(allowed);
      if (step === 'grant') live.server.catalog += 1;
      await lookAgain(userEvent.setup());
      await screen.findByText('Current Server settings');
      expect(enabled().sort()).toEqual(allowed);
      expect(screen.getByText(message)).toBeVisible();
      expect(call).toHaveBeenCalledOnce();
      expect(screen.getByText(label)).toBeVisible();
      expect(document.body.textContent).not.toContain(requestId);
      expect(document.body.textContent).not.toContain('desk-note');
      expect(screen.queryByDisplayValue('desk-note')).toBeNull();
      const proposal = screen.getByLabelText<HTMLTextAreaElement>('Proposal JSON').value;
      await userEvent.click(screen.getByRole('button', { name: leaveLabel }));
      expect(screen.queryByText(message)).toBeNull();
      expect(screen.getByRole('button', { name: 'Check proposal' })).toBeEnabled();
      expect(screen.getByLabelText('Proposal JSON')).toHaveValue(proposal);
      expect(screen.getByLabelText('Proposal JSON')).toBeEnabled();
      expect(screen.queryByText(/What issue-tracker can read and change/)).toBeNull();
      expect(call).toHaveBeenCalledOnce();
    }
  );

  it.each(['new secret', 'saved secret'])(
    'leaves the page after a stop as if it was opened again with the same proposal text (%s)',
    async (source) => {
      const writes = [
        'administration.connector-stage',
        'vault.server-mcp-secret-create',
        'vault.server-mcp-grant-create',
        'administration.connector-select',
      ];
      const openPage = () => {
        const live = liveServer('header');
        // The person tests a read of this system before its next version is turned on.
        live.server.entries['issue-tracker'] = {
          connection: {
            kind: 'http-openapi',
            connectionId: 'issue-tracker-main',
            endpoint: 'https://api.example.test',
            accountId: 'team',
            connectionValues: {},
            workspaceIds: [WORKSPACE_A.id, WORKSPACE_B.id],
            audiences: { people: true, workers: false },
            grants: {},
          },
        };
        return setup({
          ...live.operations,
          'vault.server-mcp-reference-list': vi.fn().mockResolvedValue({
            items: [{ referenceId: SECRET_REF_2, currentVersion: 7, status: 'active' }],
          }),
          'action.search': vi.fn().mockResolvedValue({
            items: ['list_tickets', 'list_projects'].map((actionId) => ({
              key: {
                origin: 'connector',
                scope: { kind: 'server' },
                entryId: 'issue-tracker',
                actionId,
              },
              version: DECLARATION_DIGEST,
              bindingRevision: 1,
              effect: 'read',
            })),
          }),
        }).operations;
      };
      const proposalText = JSON.stringify(
        sampleProposal('header', { includeConnectionField: true })
      );
      const other = JSON.stringify({
        ...sampleProposal('header', { includeConnectionField: true }),
        entryId: 'billing-api',
        endpoint: 'https://billing.example.test',
      });
      const check = async (text: string, name: string) => {
        fireEvent.change(await screen.findByLabelText('Proposal JSON'), {
          target: { value: text },
        });
        await userEvent.click(screen.getByRole('button', { name: 'Check proposal' }));
        await screen.findByText(new RegExp(`What ${name} can read and change`));
      };
      // The two ways to give a secret exclude each other, so each run fills one of them.
      const notUsed = source === 'new secret' ? /reuse an existing/i : /^Secret value$/;
      /** Changes every input of the page that is not in `done`, and proves that each one changed. */
      const fillAll = async (done: readonly string[]) => {
        const inputs = () =>
          reviewControls().filter(
            (control) =>
              control.isInput && !done.includes(control.name) && !notUsed.test(control.name)
          );
        const before = inputs();
        for (const { name } of before)
          await changeControl(reviewControls().find((control) => control.name === name)!);
        const after = inputs();
        expect(after.map((control) => control.name)).toEqual(before.map((control) => control.name));
        for (const [index, control] of after.entries())
          expect(control.value, control.name).not.toBe(before[index]!.value);
        return after.map((control) => control.name);
      };
      /** Checks and turns on another system. Returns what the page showed and what it sent. */
      const reviewOther = async (operations: ReturnType<typeof openPage>) => {
        for (const name of [...writes, 'action.connector-check']) operations[name]!.mockClear();
        const shown = [pageState()];
        await check(other, 'billing-api');
        shown.push(pageState());
        await fillAll(['Entry ID', 'HTTPS address', 'Proposal JSON', 'Workspace for check']);
        await userEvent.click(screen.getByRole('button', { name: 'Turn on outside system' }));
        expect(await screen.findByText('Outside system turned on')).toBeVisible();
        shown.push(pageState());
        const sent = [...writes, 'action.connector-check'].map((name) =>
          operations[name]!.mock.calls.map(([{ requestId: _id, ...input }]) => input)
        );
        return { shown, sent };
      };

      const stoppedPage = openPage();
      await screen.findByLabelText('Proposal JSON');
      const formInputs = await fillAll([]);
      await check(proposalText, 'issue-tracker');
      await userEvent.click(screen.getByRole('button', { name: 'Find read Actions' }));
      await userEvent.click(await screen.findByRole('button', { name: 'Run read' }));
      expect(await screen.findByText(/tk_1/)).toBeVisible();
      await fillAll(formInputs);
      const lost = source === 'new secret' ? writes[1]! : writes[2]!;
      stoppedPage[lost]!.mockRejectedValueOnce(new TypeError('network connection dropped'));
      await userEvent.click(screen.getByRole('button', { name: 'Turn on outside system' }));
      const message =
        source === 'new secret' ? unknownOutcome.saveSecret : unknownOutcome.workerGrant;
      await screen.findByText(message);
      await userEvent.click(screen.getByRole('button', { name: leaveLabel }));
      await waitFor(() => expect(screen.queryByText(message)).toBeNull());
      const afterStop = await reviewOther(stoppedPage);

      cleanup();
      const freshPage = openPage();
      fireEvent.change(await screen.findByLabelText('Proposal JSON'), {
        target: { value: proposalText },
      });
      expect(afterStop).toEqual(await reviewOther(freshPage));
    },
    20_000
  );

  /** Fills a review that saves a new secret, up to the point where it can be turned on. */
  async function reviewWithSecret() {
    await pasteAndCheck();
    for (const name of [
      /compared https:\/\/api\.example\.test/i,
      /confirmed each Action marked read/i,
      /declared version header/i,
    ])
      await userEvent.click(screen.getByRole('switch', { name }));
    await userEvent.type(screen.getByLabelText('Account label'), 'acme-main');
    await userEvent.type(screen.getByLabelText('Secret value'), 'not-sent');
  }

  // The Server cannot refuse a secret or a permission of an old review, so the page must not send it.
  it.each(['after the check', 'while the answer to the first step was on its way'])(
    'sends no secret and asks for a new check when the Server changed %s',
    async (moment) => {
      const live = liveServer('header');
      const { operations } = setup(live.operations);
      if (moment === 'after the check') {
        live.server.entries['issue-tracker'] = { connection: null };
        await reviewWithSecret();
        live.server.policy = 6;
      } else {
        const stage = live.operations['administration.connector-stage'];
        const save = stage.getMockImplementation()!;
        stage.mockImplementationOnce(async (input) => {
          const answer = await save(input);
          live.server.catalog += 1;
          return answer;
        });
        await reviewWithSecret();
      }
      await userEvent.click(screen.getByRole('button', { name: 'Turn on outside system' }));

      expect(await screen.findByText('Review is out of date')).toBeVisible();
      expect(screen.getByLabelText('Secret value')).toHaveValue('');
      expect(screen.getByRole('switch', { name: /compared https:/i })).not.toBeChecked();
      expect(screen.getByRole('button', { name: 'Turn on outside system' })).toBeDisabled();
      expect(operations['vault.server-mcp-secret-create']).not.toHaveBeenCalled();
      expect(operations['vault.server-mcp-grant-create']).not.toHaveBeenCalled();
      expect(operations['administration.connector-select']).not.toHaveBeenCalled();
    }
  );

  it.each(['answer cannot be verified', 'check fails', 'proposal is not valid'])(
    'a check that starts ends the typed secret, also when the %s',
    async (result) => {
      const live = liveServer('header');
      setup(live.operations);
      await reviewWithSecret();
      if (result === 'answer cannot be verified')
        live.operations['administration.connector-inspect'].mockRejectedValue(
          new TypeError('inspect failed')
        );
      if (result === 'check fails')
        live.operations['action.connector-check'].mockRejectedValue(
          new ApiCallError(400, 'Not valid.')
        );
      if (result === 'proposal is not valid')
        fireEvent.change(screen.getByLabelText('Proposal JSON'), { target: { value: '{' } });
      expect(screen.getByLabelText('Secret value')).toHaveValue('not-sent');
      await userEvent.click(screen.getByRole('button', { name: 'Check proposal' }));

      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Check proposal' })).toBeEnabled()
      );
      expect(screen.getByLabelText('Secret value')).toHaveValue('');
      expect(screen.getByRole('button', { name: 'Turn on outside system' })).toBeDisabled();
    }
  );

  it.each(['lost reply', 'no request'])(
    'requires an original result when a live binding matches the review (%s)',
    async (attempt) => {
      const { operations, selectMock, server } = selectionSetup(true);
      await pasteAndCheck(sampleProposal('none'));
      await userEvent.click(
        screen.getByRole('switch', { name: /compared https:\/\/api\.example\.test/i })
      );
      await userEvent.click(
        screen.getByRole('switch', { name: /confirmed each Action marked read/i })
      );
      await userEvent.type(screen.getByLabelText('Account label'), 'public-acct');
      if (attempt === 'no request') {
        // Another administrator saves and turns on exactly what this review shows.
        server.catalog = 4;
        const connection = {
          kind: 'http-openapi',
          connectionId: 'issue-tracker-main',
          endpoint: 'https://api.example.test',
          accountId: 'public-acct',
          connectionValues: {},
          workspaceIds: [WORKSPACE_A.id],
          audiences: { people: true, workers: false },
          grants: {},
        };
        server.entries['issue-tracker'] = { connection };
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
      await screen.findByText(unknownOutcome.select);

      await repeatSelection(selectMock);
      expect(operations['administration.connector-stage']).toHaveBeenCalledTimes(1);
    }
  );

  it('distinguishes a committed disable followed by failed inspect from a lost disable reply', async () => {
    const inspectMock = vi
      .fn()
      .mockResolvedValueOnce({
        revision: 4,
        readSet: supplyReview(4),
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
        readSet: supplyReview(3),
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
    await userEvent.click(
      await screen.findByRole('option', { name: `Finance (${WORKSPACE_B.id})` })
    );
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

  it.each(['inspect failed', 'listed after a miss', 'other settings'])(
    'a second check keeps the staged proposal and does not store the secret (%s)',
    async (mode) => {
      const stagedInspect = {
        revision: 2,
        readSet: supplyReview(2),
        entry: { id: 'issue-tracker', removed: false, currentDigest: null, binding: null },
        versions: [
          {
            entryId: 'issue-tracker',
            digest: DECLARATION_DIGEST,
            createdAt: '2026-12-27T13:00:00Z',
            declaration: sampleProposal().declaration,
          },
        ],
      };
      const { operations } = setup({
        'administration.connector-inspect': vi
          .fn()
          .mockResolvedValueOnce(stagedInspect)
          .mockImplementationOnce(() =>
            mode === 'other settings'
              ? Promise.resolve({ ...stagedInspect, revision: 3, readSet: supplyReview(3) })
              : Promise.reject(
                  mode === 'inspect failed'
                    ? new TypeError('inspect failed')
                    : new ApiCallError(404, 'Connector not found.')
                )
          ),
        'administration.connector-list': vi.fn().mockResolvedValue({
          revision: 3,
          readSet: supplyReview(3),
          entries: [{ id: 'issue-tracker', removed: false, currentDigest: null, binding: null }],
        }),
      });
      await pasteAndCheck();
      expect(screen.getByLabelText('Secret value')).toBeVisible();
      await userEvent.click(screen.getByRole('button', { name: 'Check proposal' }));
      expect(await screen.findByText(PROPOSAL_CHECK_UNVERIFIED)).toBeVisible();
      expect(screen.getByText(/What issue-tracker can read and change/)).toBeVisible();
      expect(screen.getByLabelText('Secret value')).toBeVisible();
      for (const name of [
        /compared https:\/\/api\.example\.test/i,
        /confirmed each Action marked read/i,
        /declared version header/i,
      ])
        await userEvent.click(screen.getByRole('switch', { name }));
      await userEvent.type(screen.getByLabelText('Account label'), 'acme-main');
      await userEvent.type(screen.getByLabelText('Secret value'), 'not-sent');
      expect(screen.getByRole('button', { name: 'Turn on outside system' })).toBeDisabled();
      expect(operations['vault.server-mcp-secret-create']).not.toHaveBeenCalled();
      expect(operations['administration.connector-stage']).not.toHaveBeenCalled();
      expect(operations['administration.connector-select']).not.toHaveBeenCalled();
    }
  );

  it('shows the compiled proposal without activation when inspection is refused', async () => {
    const { operations } = setup({
      'action.connector-check': vi.fn().mockResolvedValue(samplePreview({ readSet: null })),
      'administration.connector-inspect': vi
        .fn()
        .mockRejectedValue(new ApiCallError(403, 'Forbidden.')),
    });
    await pasteAndCheck();
    expect(screen.getByText(PROPOSAL_READ_ONLY_NOTICE)).toBeVisible();
    expect(screen.getByText(/What issue-tracker can read and change/)).toBeVisible();
    expect(screen.queryByRole('heading', { name: 'Turn on step by step' })).not.toBeInTheDocument();
    expect(operations['vault.server-mcp-secret-create']).not.toHaveBeenCalled();
    expect(operations['administration.connector-stage']).not.toHaveBeenCalled();
    expect(operations['administration.connector-select']).not.toHaveBeenCalled();
  });

  it('keeps the earlier proposal when a later proposal check is refused', async () => {
    const { operations } = setup({
      'action.connector-check': vi
        .fn()
        .mockResolvedValueOnce(samplePreview())
        .mockRejectedValueOnce(new ApiCallError(403, 'Forbidden.')),
    });
    await pasteAndCheck();
    await userEvent.type(screen.getByLabelText('Secret value'), 'not-sent');
    const proposalField = screen.getByLabelText('Proposal JSON') as HTMLTextAreaElement;
    const proposalText = proposalField.value;
    await userEvent.click(screen.getByRole('button', { name: 'Check proposal' }));
    expect(await screen.findByText(/refused this proposal check/)).toBeVisible();
    expect(screen.getByLabelText('Secret value')).toHaveValue('');
    expect(proposalField.value).toBe(proposalText);
    expect(screen.getByText(/What issue-tracker can read and change/)).toBeVisible();
    for (const name of [
      /compared https:\/\/api\.example\.test/i,
      /confirmed each Action marked read/i,
      /declared version header/i,
    ])
      await userEvent.click(screen.getByRole('switch', { name }));
    await userEvent.type(screen.getByLabelText('Account label'), 'acme-main');
    expect(screen.getByRole('button', { name: 'Turn on outside system' })).toBeDisabled();
    expect(operations['administration.connector-stage']).not.toHaveBeenCalled();
    expect(operations['vault.server-mcp-secret-create']).not.toHaveBeenCalled();
  });

  it('lets the newer proposal check decide after an older check returns', async () => {
    let releaseOlder: (value: ReturnType<typeof samplePreview>) => void = () => {};
    const older = new Promise<ReturnType<typeof samplePreview>>((resolve) => {
      releaseOlder = resolve;
    });
    const { operations } = setup({
      'action.connector-check': vi
        .fn()
        .mockResolvedValueOnce(samplePreview())
        .mockImplementationOnce(() => older)
        .mockResolvedValueOnce(samplePreview({ readSet: null })),
      'administration.connector-inspect': vi
        .fn()
        .mockRejectedValueOnce(new ApiCallError(404, 'Connector not found.'))
        .mockRejectedValueOnce(new ApiCallError(403, 'Forbidden.'))
        .mockResolvedValueOnce({
          revision: 2,
          readSet: supplyReview(2),
          entry: { id: 'issue-tracker', removed: false, currentDigest: null, binding: null },
          versions: [],
        }),
    });
    await pasteAndCheck();
    expect(screen.getByRole('heading', { name: 'Turn on step by step' })).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Check proposal' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Checking proposal…' }));
    expect(await screen.findByText(PROPOSAL_READ_ONLY_NOTICE)).toBeVisible();
    expect(screen.queryByRole('heading', { name: 'Turn on step by step' })).not.toBeInTheDocument();
    releaseOlder(samplePreview());
    await screen.findByText(PROPOSAL_READ_ONLY_NOTICE);
    expect(screen.queryByRole('heading', { name: 'Turn on step by step' })).not.toBeInTheDocument();
    expect(operations['administration.connector-stage']).not.toHaveBeenCalled();
    expect(operations['vault.server-mcp-secret-create']).not.toHaveBeenCalled();
  });
});

it.each(['stage', 'select'] as const)(
  'uses only the second check after a refused %s',
  async (step) => {
    const user = userEvent.setup();
    const live = liveServer('none');
    const write =
      live.operations[
        step === 'stage' ? 'administration.connector-stage' : 'administration.connector-select'
      ];
    write.mockRejectedValueOnce(await coreFailure(403, 'forbidden', 'Access denied.'));
    const { operations } = setup(live.operations);
    const proposal = sampleProposal('none');
    const secondDigest = 'sha256:' + 'd'.repeat(64);
    const endpoint = step === 'stage' ? 'https://second.example.test' : proposal.endpoint;
    const second = { ...proposal, endpoint };
    const activate = async (pass: number) => {
      const address = await screen.findByRole('switch', { name: /compared https/i });
      const effects = screen.getByRole('switch', { name: /confirmed each Action marked read/i });
      for (const toggle of [address, effects])
        if (!(toggle as HTMLInputElement).checked) await user.click(toggle);
      const account = screen.getByLabelText('Account label');
      await waitFor(() => expect(account).toBeEnabled());
      await user.clear(account);
      if (step === 'select') {
        const finance = screen.getByRole('switch', { name: /Finance/ });
        if (pass === 1) expect(finance).not.toBeChecked();
        else {
          await user.click(finance);
          expect(screen.getByRole('switch', { name: /Finance/ })).toBeChecked();
        }
      }
      await user.type(account, 'team-' + pass);
      const activate = screen.getByRole('button', { name: 'Turn on outside system' });
      expect(activate).toBeEnabled();
      await user.click(activate);
      await waitFor(() => expect(write.mock.calls.length).toBe(pass));
    };
    await pasteAndCheck(proposal);
    await activate(1);
    const check = operations['action.connector-check']!;
    const before = check.mock.calls.length;
    const catalog = live.server.catalog;
    const preview = live.operations['action.connector-check'].getMockImplementation()!;
    live.operations['action.connector-check'].mockImplementationOnce(async (input) => ({
      ...(await preview(input)),
      proposalDigest: secondDigest,
    }));
    fireEvent.change(screen.getByLabelText('Proposal JSON'), {
      target: { value: JSON.stringify(second) },
    });
    const checkButton = screen.getByRole('button', { name: 'Check proposal' });
    await waitFor(() => expect(checkButton).toBeEnabled());
    await user.click(checkButton);
    await waitFor(() => expect(check.mock.calls.length).toBeGreaterThan(before));
    await activate(2);
    const [first, next] = write.mock.calls as unknown as [
      [{ requestId: string; expectedProposalDigest: string }],
      [{ requestId: string; expectedProposalDigest: string }],
    ];
    expect(first[0].requestId).toEqual(expect.any(String));
    expect(next[0].requestId).toEqual(expect.any(String));
    expect(next[0].requestId).not.toBe(first[0].requestId);
    expect(first[0].expectedProposalDigest).toBe(PROPOSAL_DIGEST);
    expect(next[0].expectedProposalDigest).toBe(secondDigest);
    const common = {
      requestId: next[0].requestId,
      entryId: 'issue-tracker',
      catalogScope: { kind: 'server' },
      expectedReadSet: supplyReview(catalog),
      expectedProposalDigest: secondDigest,
    };
    expect(next[0]).toEqual(
      step === 'stage'
        ? { ...common, proposedEndpoint: endpoint, declaration: second.declaration }
        : {
            ...common,
            versionDigest: DECLARATION_DIGEST,
            confirmedVersionHeaders: [],
            connection: {
              kind: 'http-openapi',
              connectionId: 'issue-tracker-main',
              endpoint,
              accountId: 'team-2',
              connectionValues: {},
              workspaceIds: [WORKSPACE_A.id, WORKSPACE_B.id],
              audiences: { people: true, workers: false },
              grants: {},
            },
          }
    );
  }
);
