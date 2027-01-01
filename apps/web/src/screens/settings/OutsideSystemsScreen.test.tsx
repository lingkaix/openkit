import { ApiCallError } from '@openkit/core-client';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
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
        !element.closest('[aria-hidden="true"], [aria-label="Ended attempts"]') &&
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

/** Everything the page shows and holds, apart from the lines about ended attempts. */
function pageState() {
  const shown = document.body.cloneNode(true) as HTMLElement;
  shown.querySelector('[aria-label="Ended attempts"]')?.remove();
  return {
    text: shown.textContent?.replace(REQUEST_ID, 'request ID'),
    controls: reviewControls().map(({ element: _element, ...control }) => control),
  };
}

const REQUEST_ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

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
      serverReadSet: null,
      expectedWorkspaceIds: [WORKSPACE_A.id],
      expectedAccountId: 'acct-a',
      expectedConnectionId: 'issue-tracker-main',
      expectedConnectionValues: {},
      connectionCheckedByCore: false,
    });
    expect(afterFailedInspect.steps.stage.status).toBe('unknown');

    const unknownSelect = {
      ...initial,
      observedReadSet: supplyReview(3),
      stagedVersionDigest: DECLARATION_DIGEST,
      steps: {
        ...initial.steps,
        stage: { ...initial.steps.stage, status: 'saved' as const },
        select: { ...initial.steps.select, status: 'unknown' as const, requestId: 'req_sel_1' },
      },
    };
    const afterAbsentSelectInspect = reconcileActivationFromLiveState(unknownSelect, {
      preview: { ...preview, catalogRevision: 3, readSet: supplyReview(3) },
      inspect: null,
      inspectStatus: 'not-found',
      serverReadSet: supplyReview(3),
      expectedWorkspaceIds: [WORKSPACE_A.id],
      expectedAccountId: 'acct-a',
      expectedConnectionId: 'issue-tracker-main',
      expectedConnectionValues: {},
      connectionCheckedByCore: true,
    });
    expect(afterAbsentSelectInspect.steps.select.status).toBe('unknown');
  });

  it('waits without an out-of-date notice when the only catalog change is the lost stage', () => {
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
    expect(afterOwnStage.steps.stage.status).toBe('unknown');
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
        select: { ...initial.steps.select, status: 'unknown' as const, requestId: 'req_sel_1' },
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
    expect(reconciled.steps.select.status).toBe('unknown');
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
    readonly status?: 'unknown' | 'pending' | 'saved';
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
          status: input.status ?? 'unknown',
          requestId: input.requestId === undefined ? 'req_1' : input.requestId,
        },
      },
    };
    const livePreview = previewAt(to, input.toPolicy ?? 5);
    return reconcileActivationFromLiveState(state, {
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

  it('follows the review table for one unanswered request', () => {
    const ownStage = decide({ base: absent, live: staged, to: 3 });
    expect(ownStage.staleReason).toBeNull();
    expect(ownStage.steps.stage.status).toBe('unknown');
    expect(ownStage.observedReadSet).toEqual(supplyReview(2));

    const neverArrived = decide({ base: staged, live: staged, from: 3, to: 3 });
    expect(neverArrived.staleReason).toBeNull();
    expect(neverArrived.steps.stage.status).toBe('unknown');

    const otherEntryAndMine = decide({ base: absent, live: staged, to: 4 });
    expect(otherEntryAndMine.staleReason).toBeNull();

    const otherEntryOnly = decide({ base: absent, live: absent, to: 3 });
    expect(otherEntryOnly.staleReason).toBeTruthy();
    expect(otherEntryOnly.steps.stage.status).toBe('unknown');
    expect(otherEntryOnly.steps.stage.requestId).toBe('req_1');
    expect(otherEntryOnly.observedReadSet).toEqual(supplyReview(2));

    const extraVersion = decide({
      base: absent,
      live: { ...staged, versionDigests: [DECLARATION_DIGEST, otherDigest] },
      to: 3,
    });
    expect(extraVersion.staleReason).toBeTruthy();

    const alreadyThere = decide({
      base: staged,
      live: staged,
      status: 'saved',
      requestId: null,
      to: 3,
    });
    expect(alreadyThere.staleReason).toBeTruthy();
    expect(alreadyThere.steps.stage.status).toBe('saved');

    const identicalSelect = decide({
      base: selected,
      live: selected,
      step: 'select',
      from: 3,
      to: 4,
      pendingConnectionId: 'issue-tracker-main',
      formConnectionId: 'form-later',
    });
    expect(identicalSelect.staleReason).toBeNull();
    expect(identicalSelect.steps.select.status).toBe('unknown');

    const reorderedWorkspaces = decide({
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
    });
    expect(reorderedWorkspaces.staleReason).toBeTruthy();

    const otherConnection = decide({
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
    });
    expect(otherConnection.staleReason).toBeTruthy();
    expect(otherConnection.steps.select.status).toBe('unknown');

    const selectedAfterLostStage = decide({ base: absent, live: selected, to: 4 });
    expect(selectedAfterLostStage.staleReason).toBeTruthy();

    const selectedAgain = decide({
      base: selected,
      live: {
        ...selected,
        binding: { revision: 3, enabled: true, connection },
      },
      step: 'select',
      from: 3,
      to: 5,
      pendingConnectionId: 'issue-tracker-main',
    });
    expect(selectedAgain.staleReason).toBeTruthy();

    const removed = decide({
      base: absent,
      live: { ...staged, removed: true },
      to: 3,
    });
    expect(removed.staleReason).toBeTruthy();
    expect(removed.steps.stage.status).toBe('unknown');

    const policy = decide({ base: absent, live: staged, to: 3, toPolicy: 9 });
    expect(policy.staleReason).toBeTruthy();

    const secretPublished = decide({
      base: staged,
      live: staged,
      step: 'secret',
      from: 3,
      to: 4,
    });
    expect(secretPublished.staleReason).toBeTruthy();
    expect(secretPublished.steps.secret.status).toBe('unknown');

    const answeredSelect = decide({
      base: selected,
      live: selected,
      step: 'select',
      status: 'saved',
      requestId: 'req_select',
      from: 3,
      to: 8,
    });
    expect(answeredSelect.staleReason).toBeNull();

    const savedAtOpen = decide({
      base: selected,
      live: selected,
      step: 'select',
      status: 'saved',
      requestId: null,
      from: 3,
      to: 4,
    });
    expect(savedAtOpen.staleReason).toBeTruthy();

    const failed = decide({ base: absent, live: staged, failed: true });
    expect(failed.inspection).toBeNull();
    expect(failed.staleReason).toBeNull();
    expect(failed.steps.stage.status).toBe('unknown');

    const split = decide({ base: staged, live: staged, from: 3, to: 3, listedDespiteMiss: true });
    expect(split.inspection).toBeNull();
    expect(split.staleReason).toBeNull();

    const sticky = decide({
      base: staged,
      live: staged,
      from: 3,
      to: 3,
      priorStale: 'The Server catalog or Policy changed. Check the proposal again.',
    });
    expect(sticky.staleReason).toBe(
      'The Server catalog or Policy changed. Check the proposal again.'
    );
  });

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
    expect(await screen.findByText('Reply lost — check current state first')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Check proposal' })).toBeDisabled();
    expect(screen.getByLabelText('Account label')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Turn on outside system' })).toBeDisabled();

    await repeatSelection(selectMock);
    expect(operations['administration.connector-stage']).toHaveBeenCalledTimes(1);
  });

  const publicPreview = () =>
    samplePreview({ authentication: { kind: 'none' }, versionHeadersToConfirm: [] });

  async function confirmPublic(account = 'public-acct') {
    await userEvent.click(
      screen.getByRole('switch', { name: /compared https:\/\/api\.example\.test/i })
    );
    await userEvent.click(
      screen.getByRole('switch', { name: /confirmed each Action marked read/i })
    );
    await userEvent.type(screen.getByLabelText('Account label'), account);
  }

  it('keeps a stopped secret notice through a refused check and another system', async () => {
    const canary = ['tok', 'ended', 'secret', '4410'].join('_');
    const live = liveServer('header');
    setup({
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
    expect(await screen.findByText('Reply lost — check current state first')).toBeVisible();
    expect(
      screen.queryByRole('button', { name: 'Send the same request again' })
    ).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Stop with outcome unknown' }));

    const sentence = 'A secret may have been saved. Look under saved secrets.';
    let notice = screen.getByRole('list', { name: 'Ended attempts' });
    expect(within(notice).getByText('issue-tracker')).toBeVisible();
    expect(within(notice).getByText('2. Save secret in Server Vault')).toBeVisible();
    expect(within(notice).getByText(sentence)).toBeVisible();
    expect(notice.textContent).not.toContain(canary);
    expect(screen.getByRole('button', { name: "I've checked" })).toBeVisible();

    live.operations['action.connector-check'].mockRejectedValueOnce(
      new ApiCallError(403, 'Forbidden.')
    );
    await userEvent.click(screen.getByRole('button', { name: 'Check proposal' }));
    expect(await screen.findByText(/refused this proposal check/)).toBeVisible();
    notice = screen.getByRole('list', { name: 'Ended attempts' });
    expect(within(notice).getByText('issue-tracker')).toBeVisible();
    expect(within(notice).getByText(sentence)).toBeVisible();

    fireEvent.change(screen.getByLabelText('Proposal JSON'), {
      target: {
        value: JSON.stringify({
          ...sampleProposal(),
          entryId: 'billing-api',
          endpoint: 'https://billing.example.test',
        }),
      },
    });
    await userEvent.click(screen.getByRole('button', { name: 'Check proposal' }));
    await screen.findByText(/What billing-api can read and change/);
    notice = screen.getByRole('list', { name: 'Ended attempts' });
    expect(within(notice).getByText('issue-tracker')).toBeVisible();
    expect(within(notice).queryByText('billing-api')).not.toBeInTheDocument();
    expect(within(notice).getByText(sentence)).toBeVisible();
    expect(notice.textContent).not.toContain(canary);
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
      setup({ ...liveServer('header').operations, [operation]: call });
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
      expect(await screen.findByText('Reply lost — check current state first')).toBeVisible();
      const requestId = call.mock.calls[0]?.[0].requestId as string;
      const enabled = () =>
        reviewControls()
          .filter((control) => !control.disabled)
          .map((control) => control.name);
      // Testing a read and opening details send no step and change no input of the review.
      const unlocked = ['Technical details', 'Workspace', 'Find read Actions'];

      expect(enabled().sort()).toEqual(
        ['Stop with outcome unknown', 'Check current state', ...unlocked].sort()
      );
      await userEvent.click(screen.getByRole('button', { name: 'Check current state' }));
      expect(await screen.findByText('Current Server settings')).toBeVisible();
      expect(enabled().sort()).toEqual(
        [
          'Stop with outcome unknown',
          'Check current state',
          ...(step === 'secret' ? [] : ['Send the same request again']),
          ...unlocked,
        ].sort()
      );

      await userEvent.click(screen.getByRole('button', { name: 'Stop with outcome unknown' }));
      expect(screen.getByRole('button', { name: 'Check proposal' })).toBeEnabled();
      expect(screen.getByLabelText('Proposal JSON')).toBeEnabled();
      expect(screen.queryByText(/What issue-tracker can read and change/)).not.toBeInTheDocument();
      const notice = screen.getByRole('list', { name: 'Ended attempts' });
      expect(within(notice).getByText(label)).toBeVisible();
      expect(within(notice).getByText("We don't know whether this was carried out.")).toBeVisible();
      expect(notice.textContent).not.toContain(requestId);
      expect(notice.textContent).not.toContain('desk-note');
      if (step === 'secret') {
        expect(
          within(notice).getByText('A secret may have been saved. Look under saved secrets.')
        ).toBeVisible();
      }
    }
  );

  it('adds one line for each stop on the same step and removes only the line that was checked', async () => {
    const stage = vi.fn().mockRejectedValue(new TypeError('network connection dropped'));
    setup({
      'administration.connector-stage': stage,
      'action.connector-check': vi.fn().mockResolvedValue(publicPreview()),
    });
    await pasteAndCheck(sampleProposal('none'));
    for (const attempt of [1, 2]) {
      await confirmPublic();
      await userEvent.click(screen.getByRole('button', { name: 'Turn on outside system' }));
      expect(await screen.findByText('Reply lost — check current state first')).toBeVisible();
      await userEvent.click(screen.getByRole('button', { name: 'Stop with outcome unknown' }));
      const lines = within(screen.getByRole('list', { name: 'Ended attempts' })).getAllByRole(
        'listitem'
      );
      expect(lines).toHaveLength(attempt);
      for (const line of lines) {
        expect(line).toHaveTextContent('issue-tracker');
        expect(line).toHaveTextContent('1. Save this definition');
      }
      await userEvent.click(screen.getByRole('button', { name: 'Check proposal' }));
      await screen.findByText(/What issue-tracker can read and change/);
    }
    const [first, second] = stage.mock.calls.map(([request]) => request.requestId as string);
    expect(second).not.toBe(first);
    const [checked, kept] = screen
      .getAllByRole('listitem')
      .filter((line) => line.textContent?.includes("We don't know whether this was carried out."));
    await userEvent.click(within(checked!).getByRole('button', { name: "I've checked" }));
    expect(checked).not.toBeInTheDocument();
    expect(kept).toBeVisible();
    await userEvent.click(within(kept!).getByRole('button', { name: "I've checked" }));
    expect(screen.queryByRole('list', { name: 'Ended attempts' })).not.toBeInTheDocument();
  });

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
      await userEvent.click(
        await screen.findByRole('button', { name: 'Stop with outcome unknown' })
      );
      await waitFor(() =>
        expect(screen.getByRole('list', { name: 'Ended attempts' })).toBeVisible()
      );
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

  it('does not send a lost permission again when the Server changed after the current state was read', async () => {
    const live = liveServer('header');
    const grant = vi.fn().mockRejectedValue(new TypeError('network connection dropped'));
    setup({ ...live.operations, 'vault.server-mcp-grant-create': grant });
    await reviewWithSecret();
    await userEvent.click(screen.getByRole('button', { name: 'Turn on outside system' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Check current state' }));
    const again = await screen.findByRole('button', { name: 'Send the same request again' });
    live.server.catalog += 1;
    await userEvent.click(again);

    expect(await screen.findByText('Review is out of date')).toBeVisible();
    expect(grant).toHaveBeenCalledOnce();
    expect(screen.getByText('Outcome unknown')).toBeVisible();
    expect(again).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Stop with outcome unknown' }));
    expect(screen.getByRole('list', { name: 'Ended attempts' })).toBeVisible();
  });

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
