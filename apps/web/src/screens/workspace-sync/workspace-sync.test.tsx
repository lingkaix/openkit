import type { CoreClient } from '@openkit/core-client';
import { ArtifactSchema } from '@openkit/protocol';
import {
  StagedWorkspaceReviewSchema,
  WorkerOutputManifestSchema,
  WorkspaceApplyPlanSchema,
  WorkspaceApplyResultSchema,
  WorkspaceChangeSetSchema,
  WorkspaceInputSnapshotSchema,
  WorkspaceMaterializationRecordSchema,
  WorkspaceQuarantineRecordSchema,
  WorkspaceReconciliationRecordSchema,
  WorkspaceSyncReviewItemSchema,
} from '@openkit/protocol/retained';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { MemoryRouter, matchPath, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { isSurfaceLive } from '../../app/flags';
import { AppRoutes } from '../../app/routes';
import { SURFACES } from '../../app/surfaces';
import { deferred } from '../../test/deferred';
import { coreFailure } from '../../test/operation-failure';
import {
  holdDeadline,
  leaveChange,
  lookAgain,
  repeatLabel,
  unknownOutcome,
} from '../../test/sent-change';
import { TurnChangesPanel } from '../chat/timeline/TurnChangesPanel';
import { useWorkspaceStore } from '../workspace-store';
import { ORDINARY_DIFF, ORDINARY_DIFF_PATHS } from './__fixtures__/ordinary-diff';

const TIMESTAMP = '2026-07-21T12:00:00.000Z';
const HOST_PATH = '/Users/secret/openkit-staging';
const RAW_HANDLE = 'sandbox-pid-9999-gateway-xyz';
const POISON_SECRET = 'sk-FAKE_f236';
const WORKSPACE = {
  id: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
  name: 'Market research',
  kind: 'general',
} as const;
const WORKSPACE_B = {
  id: 'ws_00000000-0000-7ec6-8e33-a3b1d758efc6',
  name: 'Second workspace',
  kind: 'general',
} as const;
const PERSONAL_WORKSPACE = {
  id: 'ws_7d54f339-a119-5221-bbbf-bfbf3e8a3f28',
  name: 'Personal',
  kind: 'personal',
  status: 'active',
  counts: { threadCount: 0, artifactCount: 0, knowledgeEntryCount: 0 },
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
} as const;
const EVIDENCE_BUNDLE_ID = 'evb_wrr_1';
const PENDING_PATCH_TEXT = 'diff --git a/docs/spec.md b/docs/spec.md\n';

/**
 * Counts unified-diff hunk additions and deletions using the NanoCore
 * `workspaceDiffSummary` rule: +/- lines after `@@ ` until the next `diff --git`.
 */
function countPatchHunkEdits(text: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  let insideHunk = false;
  for (const line of text.split('\n')) {
    if (line.startsWith('diff --git ')) {
      insideHunk = false;
    } else if (line.startsWith('@@ ')) {
      insideHunk = true;
    } else if (insideHunk && line.startsWith('+')) {
      additions += 1;
    } else if (insideHunk && line.startsWith('-')) {
      deletions += 1;
    }
  }
  return { additions, deletions };
}

const PENDING_PATCH_STATS = countPatchHunkEdits(PENDING_PATCH_TEXT);

const INPUT_SNAPSHOT = WorkspaceInputSnapshotSchema.parse({
  id: 'wis_1',
  workspaceId: WORKSPACE.id,
  resourceId: 'default',
  resourceKind: 'git_repository',
  strategy: 'git',
  pathScope: ['docs'],
  writableRoots: ['docs'],
  ignoredPaths: [],
  generatedFiles: [],
  base: { commit: 'abc123', contentDigest: null },
  backend: {
    kind: 'openshell',
    label: 'OpenShell',
    capabilitySummary: ['git-materialization'],
  },
  createdAt: TIMESTAMP,
});

const MATERIALIZATION = WorkspaceMaterializationRecordSchema.parse({
  id: 'wmr_1',
  inputSnapshotId: INPUT_SNAPSHOT.id,
  workspaceId: WORKSPACE.id,
  backendKind: 'openshell',
  packageSnapshotId: 'aepsnap_1',
  workerSessionId: 'launch_00000000-0000-7fee-81f4-cfcfc003f25f',
  strategy: 'git',
  materializedRootRef: HOST_PATH,
  base: { commit: 'abc123', contentDigest: null },
  policyDigest: 'sha256:policy',
  readinessEvidence: [],
  createdAt: TIMESTAMP,
});

const RETAINED_HANDLE_ID = 'bwh_wmr_1';

const OUTPUT_MANIFEST = WorkerOutputManifestSchema.parse({
  id: 'wom_1',
  workspaceId: WORKSPACE.id,
  materializationRecordId: MATERIALIZATION.id,
  inputSnapshotId: INPUT_SNAPSHOT.id,
  workerSessionId: 'launch_00000000-0000-7fee-81f4-cfcfc003f25f',
  backendKind: 'openshell',
  strategy: 'git',
  changedPaths: [{ path: 'docs/spec.md', status: 'modified', binary: false }],
  artifactIds: ['ar_00000000-0000-7e93-b881-32f3f8c0b14a'],
  logRefs: [],
  testOutputRefs: [],
  ignoredOutputs: [],
  evidenceRefs: [],
  collectedAt: TIMESTAMP,
});

const CHANGE_SET = WorkspaceChangeSetSchema.parse({
  id: 'wcs_1',
  materializationRecordId: MATERIALIZATION.id,
  inputSnapshotId: INPUT_SNAPSHOT.id,
  workspaceId: WORKSPACE.id,
  resourceId: 'default',
  strategy: 'git',
  base: { commit: 'abc123', contentDigest: null },
  head: { commit: 'def456', contentDigest: null },
  changedPaths: [{ path: 'docs/spec.md', status: 'modified', binary: false }],
  patch: { ref: 'artifact://patch', digest: 'sha256:patch', bytes: PENDING_PATCH_TEXT.length },
  bundle: null,
  artifactIds: ['ar_00000000-0000-7e93-b881-32f3f8c0b14a'],
  evidenceRefs: [{ kind: 'worker', ref: 'tu_00000000-0000-77e3-bfde-66477d556f64' }],
  redaction: { status: 'redacted', notes: [] },
  createdAt: TIMESTAMP,
});

const PENDING_STAGED_REVIEW = StagedWorkspaceReviewSchema.parse({
  id: 'swr_pending',
  changeSetId: CHANGE_SET.id,
  workspaceId: WORKSPACE.id,
  status: 'pending',
  staging: {
    strategy: 'git_worktree',
    ref: 'staging://workspace/wcs_1',
    branch: 'openkit/review/swr_pending',
  },
  diffSummary: {
    filesChanged: CHANGE_SET.changedPaths.length,
    additions: PENDING_PATCH_STATS.additions,
    deletions: PENDING_PATCH_STATS.deletions,
  },
  riskSummary: '1 changed path staged for human review.',
  validation: [
    { command: 'worker', status: 'passed', ref: 'tu_00000000-0000-77e3-bfde-66477d556f64' },
  ],
  actionCenterRowId: 'ws_00000000-0000-760b-95ac-b784a71280a8:swr_pending',
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
});

const REJECTED_STAGED_REVIEW = StagedWorkspaceReviewSchema.parse({
  ...PENDING_STAGED_REVIEW,
  id: 'swr_rejected',
  status: 'rejected',
  staging: {
    ...PENDING_STAGED_REVIEW.staging,
    branch: 'openkit/review/swr_rejected',
  },
  actionCenterRowId: 'ws_00000000-0000-760b-95ac-b784a71280a8:swr_rejected',
});

const PENDING_REVIEW = WorkspaceSyncReviewItemSchema.parse({
  artifactId: 'ar_00000000-0000-7e93-b881-32f3f8c0b14a',
  changeSet: CHANGE_SET,
  patchPayload: {
    mediaType: 'text/x-diff',
    text: PENDING_PATCH_TEXT,
    digest: 'sha256:patch',
    bytes: PENDING_PATCH_TEXT.length,
  },
  review: PENDING_STAGED_REVIEW,
});

const REJECTED_REVIEW = WorkspaceSyncReviewItemSchema.parse({
  ...PENDING_REVIEW,
  artifactId: 'ar_00000000-0000-70cd-a14b-0251218c0b23',
  review: REJECTED_STAGED_REVIEW,
});

const ACCEPTED_REVIEW = WorkspaceSyncReviewItemSchema.parse({
  ...PENDING_REVIEW,
  review: { ...PENDING_STAGED_REVIEW, status: 'accepted' },
});

const APPLY_PLAN = WorkspaceApplyPlanSchema.parse({
  id: 'wap_swr_1',
  workspaceId: WORKSPACE.id,
  reviewId: PENDING_STAGED_REVIEW.id,
  changeSetId: CHANGE_SET.id,
  strategy: 'git',
  approvalState: 'approved',
  plannedWrites: ['docs/spec.md'],
  baselineChecks: [{ command: 'git apply --check', status: 'passed', ref: null }],
  pathConflicts: [],
  binaryRisks: [],
  permissionChanges: [],
  policyChecks: [{ command: 'workspace review accepted', status: 'passed', ref: null }],
  createdAt: TIMESTAMP,
});

const APPLY_RESULT = WorkspaceApplyResultSchema.parse({
  id: 'war_swr_1',
  workspaceId: WORKSPACE.id,
  reviewId: PENDING_STAGED_REVIEW.id,
  changeSetId: CHANGE_SET.id,
  status: 'applied',
  appliedPaths: ['docs/spec.md'],
  skippedPaths: [],
  conflictRecords: [],
  verification: [{ command: 'git apply --check', status: 'passed', ref: null }],
  commitIds: [],
  appliedAt: TIMESTAMP,
});

const RECOVERY_RECORD = WorkspaceReconciliationRecordSchema.parse({
  id: 'wrr_1',
  workspaceId: WORKSPACE.id,
  triggerReason: 'restart',
  affectedRecordIds: [MATERIALIZATION.id, RETAINED_HANDLE_ID],
  backendHandleSummary: {
    backendKind: 'openshell',
    handleId: RETAINED_HANDLE_ID,
    hostPath: HOST_PATH,
    runtimeHandle: RAW_HANDLE,
  },
  backendReachability: { status: 'unavailable', checkedAt: TIMESTAMP, detail: null },
  collectedOutputManifestIds: [OUTPUT_MANIFEST.id],
  evidenceBundleIds: [EVIDENCE_BUNDLE_ID],
  stateBefore: 'ready',
  stateAfter: 'requires-human',
  quarantineRefs: [],
  requiredHumanDecision: 'inspect_recovery',
  retentionDecision: 'retain-backend',
  startedAt: TIMESTAMP,
  finishedAt: null,
});

const RECOVERED_RECORD = WorkspaceReconciliationRecordSchema.parse({
  ...RECOVERY_RECORD,
  stateBefore: 'requires-human',
  stateAfter: 'recovered',
  requiredHumanDecision: null,
  retentionDecision: 'teardown-backend',
  finishedAt: TIMESTAMP,
});

const PENDING_STAGED_REVIEW_B = StagedWorkspaceReviewSchema.parse({
  ...PENDING_STAGED_REVIEW,
  id: 'swr_pending_b',
  actionCenterRowId: 'ws_00000000-0000-760b-95ac-b784a71280a8:swr_pending_b',
});

const PENDING_REVIEW_B = WorkspaceSyncReviewItemSchema.parse({
  ...PENDING_REVIEW,
  artifactId: 'ar_00000000-0000-78e2-922f-ff9a01644bbe',
  review: PENDING_STAGED_REVIEW_B,
});

const RECOVERY_RECORD_B = WorkspaceReconciliationRecordSchema.parse({
  ...RECOVERY_RECORD,
  id: 'wrr_2',
});

const QUARANTINE_RECORD = WorkspaceQuarantineRecordSchema.parse({
  id: 'wqr_1',
  workspaceId: WORKSPACE.id,
  lifecycleRecordIds: [RECOVERY_RECORD.id, OUTPUT_MANIFEST.id],
  failureKind: 'digest_mismatch',
  storageRef: 'quarantine/workspace-sync/wqr_1',
  retentionClass: 'restricted-evidence',
  requiredHumanDecision: 'inspect_recovery',
  resolution: 'pending',
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
  resolvedAt: null,
});

const PREVIEW_PATCH_TEXT = [
  'diff --git a/docs/brief.md b/docs/overview.md',
  'similarity index 80%',
  'rename from docs/brief.md',
  'rename to docs/overview.md',
  '--- a/docs/brief.md',
  '+++ b/docs/overview.md',
  '@@ -1,2 +1,3 @@',
  ' # Brief',
  '-Draft overview',
  '+Published overview',
  '+Reviewed by sync',
  'diff --git a/assets/chart.png b/assets/chart.png',
  'index 1111111..2222222 100644',
  'GIT binary patch',
  'delta 2048',
  'diff --git a/scripts/run.sh b/scripts/run.sh',
  'old mode 100644',
  'new mode 100755',
  '',
].join('\n');
const PREVIEW_PATCH_STATS = countPatchHunkEdits(PREVIEW_PATCH_TEXT);
const PREVIEW_ARTIFACT_BODY = 'Exact workspace preview artifact body for inspection.';

const PREVIEW_CHANGE_SET = WorkspaceChangeSetSchema.parse({
  ...CHANGE_SET,
  id: 'wcs_preview',
  artifactIds: ['ar_00000000-0000-7337-8118-bcbd0f176ce6'],
  changedPaths: [
    {
      path: 'docs/overview.md',
      oldPath: 'docs/brief.md',
      status: 'renamed',
      binary: false,
    },
    {
      path: 'assets/chart.png',
      status: 'modified',
      binary: true,
      size: 2048,
      digest: 'sha256:chart',
      mediaType: 'image/png',
      binaryReview: {
        mode: 'artifact-only',
        reason: 'binary-path',
        summary: 'Binary workspace change requires artifact review.',
        digest: 'sha256:chart',
        mediaType: 'image/png',
        bytes: 2048,
      },
    },
    {
      path: 'scripts/run.sh',
      status: 'mode_changed',
      binary: false,
      oldPermissions: '0644',
      newPermissions: '0755',
    },
  ],
  patch: {
    ref: 'artifact://patch/preview',
    digest: 'sha256:preview-patch',
    bytes: PREVIEW_PATCH_TEXT.length,
  },
});

const PREVIEW_STAGED_REVIEW = StagedWorkspaceReviewSchema.parse({
  ...PENDING_STAGED_REVIEW,
  id: 'swr_preview',
  changeSetId: PREVIEW_CHANGE_SET.id,
  diffSummary: {
    filesChanged: PREVIEW_CHANGE_SET.changedPaths.length,
    additions: PREVIEW_PATCH_STATS.additions,
    deletions: PREVIEW_PATCH_STATS.deletions,
  },
  riskSummary: `${PREVIEW_CHANGE_SET.changedPaths.length} changed paths staged for human review.`,
  staging: {
    ...PENDING_STAGED_REVIEW.staging,
    branch: 'openkit/review/swr_preview',
  },
  actionCenterRowId: 'ws_00000000-0000-760b-95ac-b784a71280a8:swr_preview',
});

const PREVIEW_REVIEW = WorkspaceSyncReviewItemSchema.parse({
  ...PENDING_REVIEW,
  artifactId: 'ar_00000000-0000-7337-8118-bcbd0f176ce6',
  changeSet: PREVIEW_CHANGE_SET,
  patchPayload: {
    mediaType: 'text/x-diff',
    text: PREVIEW_PATCH_TEXT,
    digest: 'sha256:preview-patch',
    bytes: PREVIEW_PATCH_TEXT.length,
  },
  review: PREVIEW_STAGED_REVIEW,
});

const PREVIEW_ARTIFACT = ArtifactSchema.parse({
  id: PREVIEW_REVIEW.artifactId,
  workspaceId: WORKSPACE.id,
  threadId: 'th_00000000-0000-763e-8d63-562643449819',
  turnId: 'tu_00000000-0000-7a7f-a8c9-a687a87389df',
  kind: 'diff',
  title: 'Workspace preview patch',
  status: 'ready',
  summary: PREVIEW_STAGED_REVIEW.riskSummary,
  version: 1,
  content: { format: 'text', body: PREVIEW_ARTIFACT_BODY },
  contentDigest: `sha256:${'c'.repeat(64)}`,
  lastMutationRequestId: 'req_workspace_preview',
  origin: {
    kind: 'turn-output',
    threadId: 'th_00000000-0000-763e-8d63-562643449819',
    turnId: 'tu_00000000-0000-7a7f-a8c9-a687a87389df',
    requestId: 'req_workspace_preview',
  },
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
});

const QUARANTINED_RECORD = WorkspaceReconciliationRecordSchema.parse({
  ...RECOVERY_RECORD,
  stateBefore: 'requires-human',
  stateAfter: 'quarantined',
  requiredHumanDecision: null,
  retentionDecision: 'teardown-backend',
  finishedAt: TIMESTAMP,
});

const UNRECOVERABLE_RECORD = WorkspaceReconciliationRecordSchema.parse({
  ...RECOVERY_RECORD,
  stateBefore: 'requires-human',
  stateAfter: 'unrecoverable',
  requiredHumanDecision: null,
  retentionDecision: 'teardown-backend',
  finishedAt: TIMESTAMP,
});

const PRESENTATION_REVIEW = WorkspaceSyncReviewItemSchema.parse({
  ...PENDING_REVIEW,
  review: {
    ...PENDING_STAGED_REVIEW,
    validation: [
      { command: 'worker', status: 'failed', ref: 'tu_00000000-0000-77e3-bfde-66477d556f64' },
      { command: 'lint', status: 'passed', ref: 'tu_00000000-0000-77e3-bfde-66477d556f64' },
    ],
  },
});

const MISSING_PATCH_REVIEW = WorkspaceSyncReviewItemSchema.parse({
  ...PENDING_REVIEW,
  artifactId: 'ar_00000000-0000-7b8a-af4c-53586a262307',
  patchPayload: null,
  review: {
    ...PENDING_STAGED_REVIEW,
    id: 'swr_missing_patch',
    actionCenterRowId: 'ws_00000000-0000-760b-95ac-b784a71280a8:swr_missing_patch',
  },
});

type OperationOverrides = Partial<CoreClient['operations']>;
type CoreOverrides = Partial<CoreClient['core'] & CoreClient['operations']>;

/** Build a fake CoreClient; per-test overrides replace individual methods. */
function makeClient(
  operations: OperationOverrides = {},
  core: CoreOverrides = {},
  workspaces: (typeof WORKSPACE | typeof WORKSPACE_B)[] = [WORKSPACE]
): CoreClient {
  return {
    core: {
      meta: vi.fn().mockResolvedValue({}),

      ...core,
    },
    artifactFiles: {
      browserDownloadUrl: (input: { artifactId: string; artifactVersion: number }) =>
        `/download/${input.artifactId}/${input.artifactVersion}`,
    },
    operations: {
      'sync.review-list': vi.fn().mockResolvedValue({ items: [PENDING_REVIEW, REJECTED_REVIEW] }),
      'sync.review-read': vi.fn().mockResolvedValue(PENDING_REVIEW),
      'sync.review-decide': vi.fn(),
      'sync.input-snapshot-list': vi.fn().mockResolvedValue({ items: [INPUT_SNAPSHOT] }),
      'sync.materialization-list': vi.fn().mockResolvedValue({ items: [MATERIALIZATION] }),
      'sync.output-manifest-list': vi.fn().mockResolvedValue({ items: [OUTPUT_MANIFEST] }),
      'sync.change-set-list': vi.fn().mockResolvedValue({ items: [CHANGE_SET] }),
      'sync.staged-review-list': vi
        .fn()
        .mockResolvedValue({ items: [PENDING_STAGED_REVIEW, REJECTED_STAGED_REVIEW] }),
      'sync.apply-plan-list': vi.fn().mockResolvedValue({ items: [APPLY_PLAN] }),
      'sync.apply-result-list': vi.fn().mockResolvedValue({ items: [APPLY_RESULT] }),
      'sync.apply-result-read': vi.fn().mockResolvedValue(APPLY_RESULT),
      'sync.reconciliation-list': vi.fn().mockResolvedValue({ items: [RECOVERY_RECORD] }),
      'sync.quarantine-list': vi.fn().mockResolvedValue({ items: [QUARANTINE_RECORD] }),
      'sync.recovery-decide': vi.fn(),
      'thread.list': vi.fn().mockResolvedValue({ items: [] }),
      ...core,
      ...operations,
      'workspace.list':
        core['workspace.list'] ??
        operations['workspace.list'] ??
        vi.fn().mockResolvedValue({
          items: workspaces.map((workspace) => ({
            membershipStatus: 'active' as const,
            accessCause: 'membership' as const,
            workspace,
            isOwner: true,
            membershipRevision: 1,
            ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
            registryRevision: 1,
          })),
        }),
    },
  } as unknown as CoreClient;
}

function LocationProbe({ onChange }: { onChange: (pathname: string) => void }) {
  const location = useLocation();
  onChange(location.pathname);
  return null;
}

function renderApp(path: string, client: CoreClient, onLocation?: (pathname: string) => void) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = (children: ReactNode) => (
    <QueryClientProvider client={queryClient}>
      <CoreClientProvider client={client}>
        <MemoryRouter initialEntries={[path]}>
          {onLocation ? <LocationProbe onChange={onLocation} /> : null}
          {children}
        </MemoryRouter>
      </CoreClientProvider>
    </QueryClientProvider>
  );
  render(wrapper(<AppRoutes />));
  return client;
}

function syncCalls(client: CoreClient) {
  return {
    listReviews: vi.mocked(client.operations['sync.review-list']).mock.calls,
    getReview: vi.mocked(client.operations['sync.review-read']).mock.calls,
    submitDecision: vi.mocked(client.operations['sync.review-decide']).mock.calls,
    listSnapshots: vi.mocked(client.operations['sync.input-snapshot-list']).mock.calls,
    listMaterializations: vi.mocked(client.operations['sync.materialization-list']).mock.calls,
    listManifests: vi.mocked(client.operations['sync.output-manifest-list']).mock.calls,
    listChangeSets: vi.mocked(client.operations['sync.change-set-list']).mock.calls,
    listStaged: vi.mocked(client.operations['sync.staged-review-list']).mock.calls,
    listPlans: vi.mocked(client.operations['sync.apply-plan-list']).mock.calls,
    listResults: vi.mocked(client.operations['sync.apply-result-list']).mock.calls,
    getResult: vi.mocked(client.operations['sync.apply-result-read']).mock.calls,
    listRecovery: vi.mocked(client.operations['sync.reconciliation-list']).mock.calls,
    listQuarantine: vi.mocked(client.operations['sync.quarantine-list']).mock.calls,
    submitRecovery: vi.mocked(client.operations['sync.recovery-decide']).mock.calls,
  };
}

function expectNoRecoveryDecisionActions(recovery: HTMLElement) {
  expect(within(recovery).queryByRole('button', { name: /Resume collection/i })).toBeNull();
  expect(within(recovery).queryByRole('button', { name: /Stage verified/i })).toBeNull();
  expect(within(recovery).queryByRole('button', { name: /Quarantine/i })).toBeNull();
  expect(within(recovery).queryByRole('button', { name: /Abandon/i })).toBeNull();
}

/** Collects accessible and ancestor text that can associate one recovery decision control. */
function decisionAssociationTexts(button: HTMLElement, limit: HTMLElement): string[] {
  const texts: string[] = [];
  const describedBy = button.getAttribute('aria-describedby');
  if (describedBy) {
    for (const id of describedBy.split(/\s+/)) {
      const node = document.getElementById(id);
      if (node) texts.push(node.textContent ?? '');
    }
  }
  texts.push(button.getAttribute('aria-description') ?? '');
  texts.push(button.getAttribute('title') ?? '');
  let current: HTMLElement | null = button;
  while (current && current !== limit) {
    texts.push(current.textContent ?? '');
    current = current.parentElement;
  }
  return texts;
}

/** Requires one recovery decision to own its terminal outcome and teardown/evidence effects. */
function expectAssociatedRecoveryDecisionPreview(
  recovery: HTMLElement,
  buttonName: string,
  stateLabel: string,
  otherStateLabels: readonly string[]
) {
  const button = within(recovery).getByRole('button', { name: buttonName });
  const isolated = (text: string) =>
    text.includes(stateLabel) && otherStateLabels.every((other) => !text.includes(other));
  const associated = decisionAssociationTexts(button, recovery).find(isolated);
  expect(associated).toBeTruthy();
  const globalTeardownAndEvidence =
    /every (?:listed )?(?:recovery )?decision[\s\S]{0,200}(?:tears down|teardown)[\s\S]{0,80}backend[\s\S]{0,200}retain(?:s|ed)?[\s\S]{0,80}evidence/i.test(
      recovery.textContent ?? ''
    );
  const scopedEffects = decisionAssociationTexts(button, recovery).find(
    (text) =>
      isolated(text) &&
      /teardown[ -]backend/i.test(text) &&
      /retain(?:s|ed)?[\s\S]{0,80}evidence/i.test(text) &&
      text.includes(EVIDENCE_BUNDLE_ID) &&
      text.includes(OUTPUT_MANIFEST.id)
  );
  expect(Boolean(globalTeardownAndEvidence || scopedEffects)).toBe(true);
  if (!buttonName.startsWith('Abandon ')) {
    expect(
      Array.from(recovery.querySelectorAll('p')).find((preview) => {
        const text = preview.textContent ?? '';
        return (
          isolated(text) &&
          /teardown[ -]backend/i.test(text) &&
          /retain(?:s|ed)?[\s\S]{0,80}evidence/i.test(text) &&
          text.includes(EVIDENCE_BUNDLE_ID) &&
          text.includes(OUTPUT_MANIFEST.id)
        );
      })
    ).toBeVisible();
  }
}

/** Returns whether a pathname matches a live cataloged surface, including parameterized routes. */
function isRegisteredLivePath(pathname: string): boolean {
  return SURFACES.some(
    (surface) =>
      isSurfaceLive(surface) && matchPath({ path: surface.path, end: true }, pathname) != null
  );
}

function changedPathRow(region: HTMLElement, path: string, requiredTexts: string[]): HTMLElement {
  const pathNode = within(region).getByText(path, { exact: true });
  const otherPaths = PREVIEW_CHANGE_SET.changedPaths
    .map((entry) => entry.path)
    .filter((candidate) => candidate !== path);
  let current: HTMLElement | null = pathNode;
  while (current && current !== region) {
    const text = current.textContent ?? '';
    const hasRequired = requiredTexts.every((item) => text.includes(item));
    const isolated = otherPaths.every((other) => !text.includes(other));
    if (hasRequired && isolated) return current;
    current = current.parentElement;
  }
  throw new Error(`No scoped changed-path row for ${path}`);
}

/** Returns native disclosure elements whose visible summary matches `name`. */
function namedDisclosures(name: string, scope: HTMLElement): HTMLDetailsElement[] {
  return within(scope)
    .getAllByText(name, { exact: true })
    .map((summary) => {
      const details = summary.closest('details');
      if (!(details instanceof HTMLDetailsElement)) {
        throw new Error(`No details for ${name}`);
      }
      return details;
    });
}

/** Expands one collapsed native disclosure and returns it for visible-content assertions. */
async function expandDisclosure(
  user: ReturnType<typeof userEvent.setup>,
  details: HTMLDetailsElement
): Promise<HTMLDetailsElement> {
  expect(details.open).toBe(false);
  const summary = details.querySelector('summary');
  if (!(summary instanceof HTMLElement)) {
    throw new Error('Disclosure is missing a summary');
  }
  await user.click(summary);
  expect(details.open).toBe(true);
  return details;
}

beforeEach(() => {
  localStorage.clear();
  useWorkspaceStore.setState({ currentWorkspaceId: null });
});

describe('Workspace changes', () => {
  it('is a reachable selected-Workspace surface that projects every Sync collection as summaries', async () => {
    const user = userEvent.setup();
    const client = makeClient(
      {
        'conversation.navigation': vi.fn().mockResolvedValue({ items: [] }),
        'attention.list': vi.fn().mockResolvedValue({ items: [] }),
      },
      {},
      [WORKSPACE_B, WORKSPACE]
    );
    let pathname = '';
    renderApp('/first-run', client, (next) => {
      pathname = next;
    });
    expect(await screen.findByRole('button', { name: WORKSPACE_B.name })).toHaveAttribute(
      'aria-expanded',
      'true'
    );
    await user.click(screen.getByRole('button', { name: `${WORKSPACE.name} options` }));
    await user.click(await screen.findByRole('menuitem', { name: 'Workspace changes' }));
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Workspace changes' })
    ).toBeVisible();
    expect(pathname).toBe('/workspace-changes');
    expect(screen.queryByText(/not yet backed by the kernel/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/doesn't exist/i)).not.toBeInTheDocument();

    const reviews = await screen.findByRole('region', { name: 'Reviews' });
    expect(within(reviews).getAllByText('docs/spec.md').length).toBeGreaterThan(0);
    expect(within(reviews).getAllByText(PENDING_STAGED_REVIEW.riskSummary).length).toBeGreaterThan(
      0
    );
    expect(within(reviews).getByText('Pending', { exact: true })).toBeVisible();
    const pendingTechnical = namedDisclosures('Technical details', reviews)[0]!;
    await expandDisclosure(user, pendingTechnical);
    expect(within(pendingTechnical).getByText(PENDING_STAGED_REVIEW.id)).toBeVisible();
    expect(within(pendingTechnical).getByText(CHANGE_SET.id)).toBeVisible();
    expect(within(pendingTechnical).getByText(PENDING_REVIEW.artifactId)).toBeVisible();
    expect(
      within(reviews).getAllByRole('button', { name: `Accept ${PENDING_STAGED_REVIEW.id}` })
    ).toHaveLength(1);
    expect(
      within(reviews).getAllByRole('button', { name: `Refine ${PENDING_STAGED_REVIEW.id}` })
    ).toHaveLength(1);
    expect(
      within(reviews).getAllByRole('button', { name: `Reject ${PENDING_STAGED_REVIEW.id}` })
    ).toHaveLength(1);
    expect(
      within(reviews).getAllByRole('button', { name: `Block ${PENDING_STAGED_REVIEW.id}` })
    ).toHaveLength(1);
    expect(within(reviews).queryByRole('button', { name: 'Accept' })).toBeNull();
    expect(within(reviews).getByText('Rejected', { exact: true })).toBeInTheDocument();

    const diagnostics = namedDisclosures('Diagnostics', document.body)[0]!;
    await expandDisclosure(user, diagnostics);
    expect(screen.getByRole('region', { name: 'Input snapshots' })).toHaveTextContent(/git/i);
    expect(screen.getByRole('region', { name: 'Materializations' })).toHaveTextContent(
      /openshell/i
    );
    expect(screen.queryByRole('region', { name: 'Backend handles' })).toBeNull();
    expect(screen.getByRole('region', { name: 'Worker outputs' })).toHaveTextContent(
      'docs/spec.md'
    );
    expect(screen.getByRole('region', { name: 'Change sets' })).toHaveTextContent('docs/spec.md');
    expect(screen.getByRole('region', { name: 'Staged reviews' })).toHaveTextContent(/pending/i);
    expect(screen.getByRole('region', { name: 'Apply plans' })).toHaveTextContent(/approved/i);
    expect(screen.getByRole('region', { name: 'Apply results' })).toHaveTextContent(/applied/i);

    const recovery = screen.getByRole('region', { name: 'Recovery' });
    expect(within(recovery).getByText(RECOVERY_RECORD.id)).toBeInTheDocument();
    expect(within(recovery).getByText('Requires human', { exact: true })).toBeInTheDocument();
    expect(within(recovery).getByText(/unavailable/i)).toBeInTheDocument();
    expect(within(recovery).getByText(OUTPUT_MANIFEST.id)).toBeInTheDocument();
    expect(within(recovery).getByText(EVIDENCE_BUNDLE_ID)).toBeInTheDocument();
    expect(within(recovery).getByText(MATERIALIZATION.id)).toBeInTheDocument();
    expect(within(recovery).getByText(RETAINED_HANDLE_ID)).toBeInTheDocument();
    expect(
      within(recovery).getByText(
        'Some files of a worker may not be here yet. Choose what happens with them.'
      )
    ).toBeInTheDocument();
    expect(recovery).not.toHaveTextContent('inspect_recovery');
    expect(
      within(recovery).getByRole('button', {
        name: `Resume collection ${RECOVERY_RECORD.id}`,
      })
    ).toBeInTheDocument();
    expect(
      within(recovery).getByRole('button', { name: `Stage verified ${RECOVERY_RECORD.id}` })
    ).toBeInTheDocument();
    expect(
      within(recovery).getByRole('button', { name: `Quarantine ${RECOVERY_RECORD.id}` })
    ).toBeInTheDocument();
    expect(
      within(recovery).getByRole('button', { name: `Abandon ${RECOVERY_RECORD.id}` })
    ).toBeInTheDocument();
    expect(within(recovery).queryByRole('button', { name: 'Resume collection' })).toBeNull();
    expect(screen.getByRole('region', { name: 'Quarantine' })).toHaveTextContent(
      /digest mismatch/i
    );

    expect(
      screen.queryByRole('button', { name: /listWorkspace|getWorkspace|submitWorkspace/i })
    ).toBeNull();
    const serializedDom = document.documentElement.outerHTML;
    expect(serializedDom).not.toContain(HOST_PATH);
    expect(serializedDom).not.toContain(RAW_HANDLE);
    expect(serializedDom).not.toContain(POISON_SECRET);
    expect(serializedDom).not.toMatch(/"items"\s*:/);

    await waitFor(() => {
      expect(syncCalls(client)).toEqual({
        listReviews: [[{ workspaceId: WORKSPACE.id }]],
        getReview: [[{ workspaceId: WORKSPACE.id, reviewId: PENDING_STAGED_REVIEW.id }]],
        submitDecision: [],
        listSnapshots: [[{ workspaceId: WORKSPACE.id }]],
        listMaterializations: [[{ workspaceId: WORKSPACE.id }]],
        listManifests: [[{ workspaceId: WORKSPACE.id }]],
        listChangeSets: [[{ workspaceId: WORKSPACE.id }]],
        listStaged: [[{ workspaceId: WORKSPACE.id }]],
        listPlans: [[{ workspaceId: WORKSPACE.id }]],
        listResults: [[{ workspaceId: WORKSPACE.id }]],
        getResult: [[{ workspaceId: WORKSPACE.id, applyResultId: APPLY_RESULT.id }]],
        listRecovery: [[{ workspaceId: WORKSPACE.id }]],
        listQuarantine: [[{ workspaceId: WORKSPACE.id }]],
        submitRecovery: [],
      });
    });
  });

  it('opens the recovery record named in the address', async () => {
    renderApp(`/workspace-changes?recovery=${RECOVERY_RECORD.id}`, makeClient());
    const row = await screen.findByText(RECOVERY_RECORD.id);
    expect(row.closest('[data-recovery-target]')).not.toBeNull();
    expect(document.getElementById(`recovery-${RECOVERY_RECORD.id}`)).toHaveAttribute(
      'data-recovery-target',
      ''
    );
  });

  it('submits one accepted review decision and refetches authoritative rows', async () => {
    const user = userEvent.setup();
    const listWorkspaceSyncReviews = vi
      .fn()
      .mockResolvedValueOnce({ items: [PENDING_REVIEW, REJECTED_REVIEW] })
      .mockResolvedValue({ items: [ACCEPTED_REVIEW, REJECTED_REVIEW] });
    const submitWorkspaceSyncReviewDecision = vi.fn().mockResolvedValue({
      review: ACCEPTED_REVIEW.review,
      workspaceApplyResult: APPLY_RESULT,
    });
    const client = makeClient({
      'sync.review-list': listWorkspaceSyncReviews,
      'sync.review-decide': submitWorkspaceSyncReviewDecision,
    });
    renderApp('/workspace-changes', client);

    const reviews = await screen.findByRole('region', { name: 'Reviews' });
    await user.click(
      within(reviews).getByRole('button', { name: `Accept ${PENDING_STAGED_REVIEW.id}` })
    );

    await waitFor(() => expect(submitWorkspaceSyncReviewDecision).toHaveBeenCalledTimes(1));
    const requestId = submitWorkspaceSyncReviewDecision.mock.calls[0]?.[0].requestId;
    expect(requestId).toEqual(expect.any(String));
    expect(submitWorkspaceSyncReviewDecision.mock.calls).toEqual([
      [
        {
          workspaceId: WORKSPACE.id,
          reviewId: PENDING_STAGED_REVIEW.id,
          decision: 'accepted',
          requestId,
        },
      ],
    ]);
    await waitFor(() => expect(listWorkspaceSyncReviews).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('Accepted', { exact: true })).toBeInTheDocument();
    expect(
      within(reviews).queryByRole('button', { name: `Accept ${PENDING_STAGED_REVIEW.id}` })
    ).toBeNull();
    expect(client.operations['sync.recovery-decide']).not.toHaveBeenCalled();
  });

  it('holds every decision on the unanswered record while another record stays available', async () => {
    const user = userEvent.setup();
    const decide = vi.fn().mockRejectedValue(new TypeError('private decision detail'));
    const list = vi.fn().mockResolvedValue({ items: [RECOVERY_RECORD, RECOVERY_RECORD_B] });
    const client = makeClient({ 'sync.reconciliation-list': list, 'sync.recovery-decide': decide });
    renderApp('/workspace-changes', client);
    const recovery = await screen.findByRole('region', { name: 'Recovery' });
    const region = within(recovery);
    const actions = ['Resume collection', 'Stage verified', 'Abandon'];
    await user.click(
      await region.findByRole('button', { name: `Quarantine ${RECOVERY_RECORD.id}` })
    );
    await region.findByText(unknownOutcome.recovery);
    expect(recovery).not.toHaveTextContent('private decision detail');
    expect(region.queryByRole('button', { name: repeatLabel })).toBeNull();
    for (const action of actions) {
      expect(
        region.getByRole('button', { name: `${action} ${RECOVERY_RECORD.id}` })
      ).toBeDisabled();
      expect(
        region.getByRole('button', { name: `${action} ${RECOVERY_RECORD_B.id}` })
      ).toBeEnabled();
    }
    expect(decide).toHaveBeenCalledExactlyOnceWith({
      workspaceId: WORKSPACE.id,
      reconciliationRecordId: RECOVERY_RECORD.id,
      decision: 'quarantine',
      requestId: expect.any(String),
    });
    const before = list.mock.calls.length;
    list.mockResolvedValue({ items: [QUARANTINED_RECORD, RECOVERY_RECORD_B] });
    await lookAgain(user, region);
    await region.findByText('Recovery status: Quarantined.');
    expect(list.mock.calls.length).toBeGreaterThan(before);
    expect(region.getByText(unknownOutcome.recovery)).toBeVisible();
    expect(region.getByText('Quarantined')).toBeVisible();
    for (const action of [...actions, 'Quarantine']) {
      expect(region.queryByRole('button', { name: `${action} ${RECOVERY_RECORD.id}` })).toBeNull();
    }
    await leaveChange(user, region);
    expect(region.queryByText(unknownOutcome.recovery)).toBeNull();
    expect(decide).toHaveBeenCalledOnce();
  });

  // A-web-late-answer-P2
  it('says once that a left recovery decision was saved, while its read is owed and after', async () => {
    const user = userEvent.setup();
    const late = deferred<unknown>();
    const list = vi.fn().mockResolvedValue({ items: [RECOVERY_RECORD, RECOVERY_RECORD_B] });
    renderApp(
      '/workspace-changes',
      makeClient({
        'sync.reconciliation-list': list,
        'sync.recovery-decide': vi.fn().mockReturnValue(late.promise),
      })
    );
    const region = within(await screen.findByRole('region', { name: 'Recovery' }));
    const resume = await region.findByRole('button', {
      name: `Resume collection ${RECOVERY_RECORD.id}`,
    });
    const passDeadline = holdDeadline();
    await user.click(resume);
    await passDeadline();
    await leaveChange(user, region);
    const read = deferred<unknown>();
    list.mockReturnValue(read.promise);
    await act(async () => late.resolve({ reconciliationRecord: RECOVERED_RECORD }));
    expect(await screen.findAllByText(/^(The earlier change was saved|Saved)\./)).toHaveLength(1);
    await act(async () => read.resolve({ items: [RECOVERED_RECORD, RECOVERY_RECORD_B] }));
    await region.findByText('Recovered', { exact: true });
    const notices = screen.getAllByText(/^(The earlier change was saved|Saved)\./);
    expect(notices).toHaveLength(1);
    await user.click(
      within(notices[0]!.closest<HTMLElement>('[role="alert"],[role="status"]')!).getByRole(
        'button'
      )
    );
    expect(screen.queryByText(/^(The earlier change was saved|Saved)\./)).toBeNull();
  });

  it('submits one recovery decision and refetches authoritative rows', async () => {
    const user = userEvent.setup();
    const listWorkspaceReconciliationRecords = vi
      .fn()
      .mockResolvedValueOnce({ items: [RECOVERY_RECORD] })
      .mockResolvedValue({ items: [RECOVERED_RECORD] });
    const submitWorkspaceRecoveryDecision = vi.fn().mockResolvedValue({
      reconciliationRecord: RECOVERED_RECORD,
    });
    const client = makeClient({
      'sync.reconciliation-list': listWorkspaceReconciliationRecords,
      'sync.recovery-decide': submitWorkspaceRecoveryDecision,
    });
    renderApp('/workspace-changes', client);

    const recovery = await screen.findByRole('region', { name: 'Recovery' });
    expectAssociatedRecoveryDecisionPreview(
      recovery,
      `Resume collection ${RECOVERY_RECORD.id}`,
      'Recovered',
      ['Quarantined', 'Unrecoverable']
    );
    expect(submitWorkspaceRecoveryDecision).not.toHaveBeenCalled();
    await user.click(
      within(recovery).getByRole('button', { name: `Resume collection ${RECOVERY_RECORD.id}` })
    );

    await waitFor(() => expect(submitWorkspaceRecoveryDecision).toHaveBeenCalledTimes(1));
    const requestId = submitWorkspaceRecoveryDecision.mock.calls[0]?.[0].requestId;
    expect(requestId).toEqual(expect.any(String));
    expect(submitWorkspaceRecoveryDecision.mock.calls).toEqual([
      [
        {
          workspaceId: WORKSPACE.id,
          reconciliationRecordId: RECOVERY_RECORD.id,
          decision: 'resume_collection',
          requestId,
        },
      ],
    ]);
    await waitFor(() => expect(listWorkspaceReconciliationRecords).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('Recovered', { exact: true })).toBeInTheDocument();
    expectNoRecoveryDecisionActions(recovery);
    expect(client.operations['sync.review-decide']).not.toHaveBeenCalled();
  });
  it('holds a file review in the Turn and Workspace until the person leaves the unanswered decision', async () => {
    const user = userEvent.setup();
    const decide = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Lost answer'))
      .mockResolvedValueOnce({ review: { ...PENDING_STAGED_REVIEW_B, status: 'accepted' } });
    const address = {
      workspaceId: WORKSPACE.id,
      threadId: 'th_00000000-0000-763e-8d63-562643449819',
      turnId: 'tu_00000000-0000-77e3-bfde-66477d556f64',
    };
    let accepted = false;
    const read = vi.fn().mockImplementation(async () => ({
      ...address,
      status: 'changed',
      sourceKind: 'non_git',
      comparisonScope: 'since_last_accepted',
      turnAttribution: 'exact',
      unavailableCause: null,
      collectionId: 'col_fs_1',
      turnChangedPaths: CHANGE_SET.changedPaths,
      changedPaths: CHANGE_SET.changedPaths,
      diffSummary: PENDING_STAGED_REVIEW.diffSummary,
      patchPayload: PENDING_REVIEW.patchPayload,
      review: {
        reviewId: PENDING_STAGED_REVIEW.id,
        changeSetId: CHANGE_SET.id,
        artifactId: PENDING_REVIEW.artifactId,
        status: accepted ? 'accepted' : 'pending',
        superseded: false,
        canDecide: !accepted,
        previouslyRefused: { paths: [], reviewIds: [] },
        updatedAt: TIMESTAMP,
      },
    }));
    const client = makeClient({
      'sync.review-decide': decide,
      'sync.turn-changes': read,
      'sync.review-list': vi.fn().mockImplementation(async () => ({
        items: [accepted ? ACCEPTED_REVIEW : PENDING_REVIEW, PENDING_REVIEW_B],
      })),
      'sync.staged-review-list': vi
        .fn()
        .mockResolvedValue({ items: [PENDING_STAGED_REVIEW, PENDING_STAGED_REVIEW_B] }),
    });
    const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const page = (child: ReactNode) => (
      <QueryClientProvider client={cache}>
        <CoreClientProvider client={client}>
          <MemoryRouter initialEntries={['/workspace-changes']}>{child}</MemoryRouter>
        </CoreClientProvider>
      </QueryClientProvider>
    );
    const ui = render(page(<AppRoutes />));
    const other = () =>
      screen.getByRole('button', { name: `Accept ${PENDING_STAGED_REVIEW_B.id}` });
    await user.click(
      await screen.findByRole('button', { name: `Accept ${PENDING_STAGED_REVIEW.id}` })
    );
    await screen.findByText(unknownOutcome.review);
    expect(other()).toBeEnabled();
    expect(decide).toHaveBeenCalledExactlyOnceWith({
      workspaceId: WORKSPACE.id,
      reviewId: PENDING_STAGED_REVIEW.id,
      decision: 'accepted',
      requestId: expect.any(String),
    });
    const first = decide.mock.calls[0][0].requestId;
    ui.rerender(page(<TurnChangesPanel {...address} />));
    await screen.findByText(unknownOutcome.review);
    expect(screen.getByRole('button', { name: 'Accept changes' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Reject changes' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: repeatLabel })).toBeNull();
    const before = read.mock.calls.length;
    accepted = true;
    await lookAgain(user);
    expect(await screen.findByText(/Accepted. Later runs/)).toBeVisible();
    expect(read).toHaveBeenCalledTimes(before + 1);
    expect(decide).toHaveBeenCalledOnce();
    await leaveChange(user);
    ui.rerender(page(<AppRoutes />));
    await screen.findByRole('region', { name: 'Reviews' });
    await waitFor(() => expect(other()).toBeEnabled());
    expect(decide).toHaveBeenCalledOnce();
    await user.click(other());
    await waitFor(() => expect(decide).toHaveBeenCalledTimes(2));
    expect(decide.mock.calls[1][0]).toMatchObject({
      reviewId: PENDING_STAGED_REVIEW_B.id,
      decision: 'accepted',
      requestId: expect.any(String),
    });
    expect(decide.mock.calls[1][0].requestId).not.toBe(first);
  });
  it('retains the review and reads it again without repeating a decision that needs recovery', async () => {
    const user = userEvent.setup();
    const submitWorkspaceSyncReviewDecision = vi
      .fn()
      .mockRejectedValue(
        await coreFailure(
          409,
          'recovery_required',
          'ws_00000000-0000-7d13-8697-d4a979b4c6e2 failure'
        )
      );
    const client = makeClient({ 'sync.review-decide': submitWorkspaceSyncReviewDecision });
    renderApp('/workspace-changes', client);

    const reviews = await screen.findByRole('region', { name: 'Reviews' });
    expect(reviews).toHaveTextContent(PENDING_STAGED_REVIEW.riskSummary);
    await user.click(
      within(reviews).getByRole('button', { name: `Accept ${PENDING_STAGED_REVIEW.id}` })
    );

    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText('Recovery required', { exact: true })).toBeInTheDocument();
    expect(alert).not.toHaveTextContent('ws_00000000-0000-7d13-8697-d4a979b4c6e2 failure');
    expect(reviews).toHaveTextContent(PENDING_STAGED_REVIEW.riskSummary);
    expect(
      within(reviews).getByRole('button', { name: `Accept ${PENDING_STAGED_REVIEW.id}` })
    ).toBeDisabled();
    expect(
      within(reviews).getByRole('button', { name: `Reject ${PENDING_STAGED_REVIEW.id}` })
    ).toBeDisabled();
    expect(within(alert).queryByRole('button', { name: repeatLabel })).toBeNull();
    expect(submitWorkspaceSyncReviewDecision).toHaveBeenCalledTimes(1);

    const readsBeforeRetry = vi.mocked(client.operations['sync.review-list']).mock.calls.length;
    await lookAgain(user, within(alert));
    await waitFor(() =>
      expect(vi.mocked(client.operations['sync.review-list'])).toHaveBeenCalledTimes(
        readsBeforeRetry + 1
      )
    );
    expect(submitWorkspaceSyncReviewDecision).toHaveBeenCalledTimes(1);
    expect(reviews).toHaveTextContent(PENDING_STAGED_REVIEW.riskSummary);
    expect(document.documentElement.outerHTML).not.toContain(HOST_PATH);
    expect(document.documentElement.outerHTML).not.toContain(POISON_SECRET);
  });

  it.each([false, true])(
    'shows ordinary personal Workspace changes with exact scoped reads and no hidden mutation (selected=%s)',
    async (selected) => {
      if (selected) useWorkspaceStore.setState({ currentWorkspaceId: PERSONAL_WORKSPACE.id });
      const client = makeClient();
      vi.mocked(client.operations['workspace.list'])
        .mockReset()
        .mockResolvedValue({
          items: [
            {
              workspace: PERSONAL_WORKSPACE,
              membershipStatus: 'active',
              accessCause: 'membership',
              isOwner: true,
              membershipRevision: 1,
              ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
              registryRevision: 1,
            },
          ],
        });
      const reads = [
        'sync.review-list',
        'sync.input-snapshot-list',
        'sync.materialization-list',
        'sync.output-manifest-list',
        'sync.change-set-list',
        'sync.staged-review-list',
        'sync.apply-plan-list',
        'sync.apply-result-list',
        'sync.reconciliation-list',
        'sync.quarantine-list',
      ] as const;
      for (const operation of reads)
        vi.mocked(client.operations[operation]).mockResolvedValue({ items: [] });
      renderApp('/workspace-changes', client);

      expect(
        await screen.findByRole('heading', { level: 1, name: 'Workspace changes' })
      ).toBeInTheDocument();
      // B2: the Workspace group names the Workspace; its ⋯ menu lists Workspace changes.
      expect(screen.getByRole('region', { name: PERSONAL_WORKSPACE.name })).toBeInTheDocument();
      await userEvent.click(
        screen.getByRole('button', { name: `${PERSONAL_WORKSPACE.name} options` })
      );
      expect(
        await screen.findByRole('menuitem', { name: 'Workspace changes' })
      ).toBeInTheDocument();
      await userEvent.keyboard('{Escape}');
      expect(await screen.findByText('No reviews', { exact: true })).toBeInTheDocument();
      expect(screen.getByRole('main', { name: 'Workspace' })).not.toHaveTextContent(
        /workspace changes is unavailable/i
      );
      for (const operation of reads)
        expect(vi.mocked(client.operations[operation]).mock.calls, operation).toEqual([
          [{ workspaceId: PERSONAL_WORKSPACE.id }],
        ]);
      expect(syncCalls(client)).toMatchObject({
        getReview: [],
        submitDecision: [],
        getResult: [],
        submitRecovery: [],
      });
    }
  );

  it('binds mutation, pending, and error state to the selected workspaceId', async () => {
    const user = userEvent.setup();
    const recoveryRequired = await coreFailure(
      409,
      'recovery_required',
      'ws_00000000-0000-7d13-8697-d4a979b4c6e2 failure'
    );
    const workspaceADecision = deferred<{
      review: typeof ACCEPTED_REVIEW.review;
      workspaceApplyResult: typeof APPLY_RESULT;
    }>();
    const submitWorkspaceSyncReviewDecision = vi
      .fn()
      .mockImplementation(({ workspaceId }: { workspaceId: string }) => {
        if (workspaceId === WORKSPACE.id) return workspaceADecision.promise;
        return Promise.resolve({ review: ACCEPTED_REVIEW.review, workspaceApplyResult: null });
      });
    const listWorkspaceSyncReviews = vi
      .fn()
      .mockImplementation(({ workspaceId }: { workspaceId: string }) =>
        Promise.resolve({
          items: workspaceId === WORKSPACE.id ? [PENDING_REVIEW, REJECTED_REVIEW] : [],
        })
      );
    const client = makeClient(
      {
        'sync.review-list': listWorkspaceSyncReviews,
        'sync.review-decide': submitWorkspaceSyncReviewDecision,
      },
      {
        'workspace.list': vi.fn().mockResolvedValue({
          items: [WORKSPACE, WORKSPACE_B].map((workspace) => ({
            membershipStatus: 'active' as const,
            accessCause: 'membership' as const,
            workspace,
            isOwner: true,
            membershipRevision: 1,
            ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
            registryRevision: 1,
          })),
        }),
      }
    );
    useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE.id });
    renderApp('/workspace-changes', client);

    const reviews = await screen.findByRole('region', { name: 'Reviews' });
    const accept = within(reviews).getByRole('button', {
      name: `Accept ${PENDING_STAGED_REVIEW.id}`,
    });
    await user.click(accept);
    await waitFor(() => expect(submitWorkspaceSyncReviewDecision).toHaveBeenCalledTimes(1));
    expect(
      within(reviews).getByRole('button', { name: `Accept ${PENDING_STAGED_REVIEW.id}` })
    ).toBeDisabled();

    act(() => useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE_B.id }));
    await waitFor(() =>
      expect(
        listWorkspaceSyncReviews.mock.calls.some((call) => call[0].workspaceId === WORKSPACE_B.id)
      ).toBe(true)
    );
    expect(screen.queryByText(PENDING_STAGED_REVIEW.riskSummary)).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: `Accept ${PENDING_STAGED_REVIEW.id}` })
    ).not.toBeInTheDocument();

    await act(async () => {
      workspaceADecision.reject(recoveryRequired);
      await workspaceADecision.promise.catch(() => undefined);
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByText('Recovery required', { exact: true })).not.toBeInTheDocument();

    act(() => useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE.id }));
    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText('Recovery required', { exact: true })).toBeInTheDocument();
    expect(await screen.findByRole('region', { name: 'Reviews' })).toHaveTextContent(
      PENDING_STAGED_REVIEW.riskSummary
    );
    expect(submitWorkspaceSyncReviewDecision.mock.calls.map((call) => call[0].workspaceId)).toEqual(
      [WORKSPACE.id]
    );
  });

  it('keeps the last authoritative rows visible when a post-command refetch fails', async () => {
    const user = userEvent.setup();
    const listWorkspaceSyncReviews = vi
      .fn()
      .mockResolvedValueOnce({ items: [PENDING_REVIEW, REJECTED_REVIEW] })
      .mockRejectedValue(new Error('ws_00000000-0000-7d13-8697-d4a979b4c6e2 refetch failure'));
    const submitWorkspaceSyncReviewDecision = vi.fn().mockResolvedValue({
      review: ACCEPTED_REVIEW.review,
      workspaceApplyResult: APPLY_RESULT,
    });
    const client = makeClient({
      'sync.review-list': listWorkspaceSyncReviews,
      'sync.review-decide': submitWorkspaceSyncReviewDecision,
    });
    renderApp('/workspace-changes', client);

    const reviews = await screen.findByRole('region', { name: 'Reviews' });
    expect(reviews).toHaveTextContent(PENDING_STAGED_REVIEW.riskSummary);
    await user.click(
      within(reviews).getByRole('button', { name: `Accept ${PENDING_STAGED_REVIEW.id}` })
    );

    await waitFor(() => expect(submitWorkspaceSyncReviewDecision).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(listWorkspaceSyncReviews).toHaveBeenCalledTimes(2));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/couldn't load/i);
    expect(alert).not.toHaveTextContent('ws_00000000-0000-7d13-8697-d4a979b4c6e2 refetch failure');
    expect(reviews).toHaveTextContent(PENDING_STAGED_REVIEW.riskSummary);
    expect(within(reviews).getByText('Pending', { exact: true })).toBeInTheDocument();
    expect(
      within(reviews).getByRole('button', { name: `Accept ${PENDING_STAGED_REVIEW.id}` })
    ).toBeInTheDocument();
    expect(screen.queryByText('Accepted', { exact: true })).not.toBeInTheDocument();
    expect(within(alert).getByRole('button', { name: 'Try again' })).toBeEnabled();
  });

  it('gives repeated review and recovery actions exact target-specific accessible names', async () => {
    const client = makeClient({
      'sync.review-list': vi.fn().mockResolvedValue({ items: [PENDING_REVIEW, PENDING_REVIEW_B] }),
      'sync.staged-review-list': vi
        .fn()
        .mockResolvedValue({ items: [PENDING_STAGED_REVIEW, PENDING_STAGED_REVIEW_B] }),
      'sync.reconciliation-list': vi
        .fn()
        .mockResolvedValue({ items: [RECOVERY_RECORD, RECOVERY_RECORD_B] }),
    });
    renderApp('/workspace-changes', client);

    const reviews = await screen.findByRole('region', { name: 'Reviews' });
    expect(
      within(reviews).getByRole('button', { name: `Accept ${PENDING_STAGED_REVIEW.id}` })
    ).toBeInTheDocument();
    expect(
      within(reviews).getByRole('button', { name: `Accept ${PENDING_STAGED_REVIEW_B.id}` })
    ).toBeInTheDocument();
    expect(
      within(reviews).getByRole('button', { name: `Refine ${PENDING_STAGED_REVIEW.id}` })
    ).toBeInTheDocument();
    expect(
      within(reviews).getByRole('button', { name: `Refine ${PENDING_STAGED_REVIEW_B.id}` })
    ).toBeInTheDocument();
    expect(within(reviews).queryByRole('button', { name: 'Accept' })).toBeNull();
    expect(within(reviews).queryByRole('button', { name: 'Refine' })).toBeNull();

    const recovery = await screen.findByRole('region', { name: 'Recovery' });
    expect(
      within(recovery).getByRole('button', { name: `Resume collection ${RECOVERY_RECORD.id}` })
    ).toBeInTheDocument();
    expect(
      within(recovery).getByRole('button', { name: `Resume collection ${RECOVERY_RECORD_B.id}` })
    ).toBeInTheDocument();
    expect(
      within(recovery).getByRole('button', { name: `Quarantine ${RECOVERY_RECORD.id}` })
    ).toBeInTheDocument();
    expect(
      within(recovery).getByRole('button', { name: `Quarantine ${RECOVERY_RECORD_B.id}` })
    ).toBeInTheDocument();
    expect(within(recovery).queryByRole('button', { name: 'Resume collection' })).toBeNull();
    expect(within(recovery).queryByRole('button', { name: 'Quarantine' })).toBeNull();
  });

  it('never shows a decision that it does not know as a code', async () => {
    const unknown = { ...RECOVERY_RECORD, requiredHumanDecision: 'look_at_new_thing' };
    renderApp(
      '/workspace-changes',
      makeClient({ 'sync.reconciliation-list': vi.fn().mockResolvedValue({ items: [unknown] }) })
    );
    const recovery = await screen.findByRole('region', { name: 'Recovery' });
    expect(within(recovery).getByText('This needs a decision from you.')).toBeInTheDocument();
    expect(recovery).not.toHaveTextContent('look_at_new_thing');
  });

  it('withholds an over-1 MB pending patch and opens the exact review artifact version', async () => {
    const user = userEvent.setup();
    const largePatch = `diff --git a/docs/large.md b/docs/large.md\n${'+'.repeat(1_000_001)}`;
    const largeReview = WorkspaceSyncReviewItemSchema.parse({
      ...PREVIEW_REVIEW,
      patchPayload: {
        mediaType: 'text/x-diff',
        text: largePatch,
        digest: 'sha256:large-patch',
        bytes: new TextEncoder().encode(largePatch).byteLength,
      },
    });
    const client = makeClient({
      'sync.review-list': vi.fn().mockResolvedValue({ items: [largeReview] }),
      'sync.review-read': vi.fn().mockResolvedValue(largeReview),
      'sync.change-set-list': vi.fn().mockResolvedValue({ items: [PREVIEW_CHANGE_SET] }),
      'sync.staged-review-list': vi.fn().mockResolvedValue({ items: [PREVIEW_STAGED_REVIEW] }),
    });
    renderApp('/workspace-changes', client);
    const reviews = await screen.findByRole('region', { name: 'Reviews' });
    const viewDiff = namedDisclosures('View diff', reviews)[0]!;
    await expandDisclosure(user, viewDiff);
    expect(viewDiff.textContent).not.toContain(largePatch);
    expect(within(viewDiff).getByRole('link', { name: 'Open output' })).toHaveAttribute(
      'href',
      `/download/${largeReview.artifactId}/1`
    );
  });

  it('exposes every effect-bearing pending review field and an inspect affordance', async () => {
    const user = userEvent.setup();
    let pathname = '/workspace-changes';
    const getArtifact = vi.fn().mockResolvedValue(PREVIEW_ARTIFACT);
    const client = makeClient(
      {
        'sync.review-list': vi.fn().mockResolvedValue({ items: [PREVIEW_REVIEW] }),
        'sync.review-read': vi.fn().mockResolvedValue(PREVIEW_REVIEW),
        'sync.change-set-list': vi.fn().mockResolvedValue({ items: [PREVIEW_CHANGE_SET] }),
        'sync.staged-review-list': vi.fn().mockResolvedValue({ items: [PREVIEW_STAGED_REVIEW] }),
      },
      {
        'artifact.read': getArtifact,
        'artifact.list': vi.fn().mockResolvedValue({ items: [PREVIEW_ARTIFACT] }),
      }
    );
    renderApp('/workspace-changes', client, (next) => {
      pathname = next;
    });

    const reviews = await screen.findByRole('region', { name: 'Reviews' });
    const renamed = PREVIEW_CHANGE_SET.changedPaths[0]!;
    const binary = PREVIEW_CHANGE_SET.changedPaths[1]!;
    const modeChanged = PREVIEW_CHANGE_SET.changedPaths[2]!;
    const renamedRow = changedPathRow(reviews, renamed.path, [renamed.oldPath!, 'Renamed']);
    expect(within(renamedRow).getByText('Renamed', { exact: true })).toBeInTheDocument();
    expect(within(renamedRow).getByText(renamed.oldPath!, { exact: true })).toBeInTheDocument();
    const binaryRow = changedPathRow(reviews, binary.path, [
      binary.binaryReview!.summary,
      'Modified',
    ]);
    expect(within(binaryRow).getByText('Modified', { exact: true })).toBeInTheDocument();
    expect(within(binaryRow).getByText(binary.binaryReview!.summary)).toBeInTheDocument();
    expect(within(binaryRow).getByText(/artifact[- ]only/i)).toBeInTheDocument();
    expect(within(binaryRow).getByText(/binary[- ]path/i)).toBeInTheDocument();
    const modeRow = changedPathRow(reviews, modeChanged.path, [
      'Mode changed',
      modeChanged.oldPermissions!,
      modeChanged.newPermissions!,
    ]);
    expect(within(modeRow).getByText('Mode changed', { exact: true })).toBeInTheDocument();
    expect(
      within(modeRow).getByText(modeChanged.oldPermissions!, { exact: true })
    ).toBeInTheDocument();
    expect(
      within(modeRow).getByText(modeChanged.newPermissions!, { exact: true })
    ).toBeInTheDocument();
    expect(reviews).toHaveTextContent(PREVIEW_STAGED_REVIEW.riskSummary);
    const viewDiff = namedDisclosures('View diff', reviews)[0]!;
    await expandDisclosure(user, viewDiff);
    const patchPreview = Array.from(viewDiff.querySelectorAll('pre')).find(
      (preview) => preview.textContent === PREVIEW_PATCH_TEXT
    );
    expect(patchPreview).toBeDefined();
    expect(patchPreview).toBeVisible();
    expect(PREVIEW_STAGED_REVIEW.diffSummary).toEqual({
      filesChanged: PREVIEW_CHANGE_SET.changedPaths.length,
      additions: PREVIEW_PATCH_STATS.additions,
      deletions: PREVIEW_PATCH_STATS.deletions,
    });
    expect(PREVIEW_REVIEW.patchPayload?.bytes).toBe(PREVIEW_PATCH_TEXT.length);
    expect(PREVIEW_CHANGE_SET.patch?.bytes).toBe(PREVIEW_PATCH_TEXT.length);
    const { filesChanged, additions, deletions } = PREVIEW_STAGED_REVIEW.diffSummary;
    expect(additions).toBeGreaterThan(0);
    expect(deletions).toBeGreaterThan(0);
    expect(reviews).toHaveTextContent(new RegExp(`${filesChanged}\\s+files?(?:\\s+changed)?`, 'i'));
    expect(reviews).toHaveTextContent(
      new RegExp(
        `(?:added|additions?)[:\\s]+${additions}|\\+${additions}|${additions}\\s+(?:added|additions?)`,
        'i'
      )
    );
    expect(reviews).toHaveTextContent(
      new RegExp(
        `(?:deleted|deletions?)[:\\s]+${deletions}|[−-]${deletions}|${deletions}\\s+(?:deleted|deletions?)`,
        'i'
      )
    );
    const inspectName = `Inspect ${PREVIEW_REVIEW.artifactId}`;
    const inspectControl =
      within(reviews).queryByRole('link', { name: inspectName }) ??
      within(reviews).getByRole('button', { name: inspectName });
    expect(screen.queryByText(PREVIEW_ARTIFACT.title, { exact: true })).not.toBeInTheDocument();
    expect(screen.queryByText(PREVIEW_ARTIFACT_BODY, { exact: true })).not.toBeInTheDocument();
    await user.click(inspectControl);
    const artifactTitle = await screen.findByText(PREVIEW_ARTIFACT.title, { exact: true });
    const artifactBody = await screen.findByText(PREVIEW_ARTIFACT_BODY, { exact: true });
    expect(artifactTitle).toBeVisible();
    expect(artifactBody).toBeVisible();
    if (pathname !== '/workspace-changes') {
      expect(isRegisteredLivePath(pathname)).toBe(true);
    }
  });

  it('shows the files of a review without a status or a count of lines when nobody knows the earlier files', async () => {
    const user = userEvent.setup();
    const patch = [
      'diff --git a/docs/kept.md b/docs/kept.md',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/docs/kept.md',
      '@@ -0,0 +1,2 @@',
      '+kept',
      '++++ not a header',
      '',
    ].join('\n');
    const item = {
      ...PENDING_REVIEW,
      changeSet: {
        ...PENDING_REVIEW.changeSet,
        changedPaths: [{ path: 'docs/kept.md', status: 'added' as const, binary: false }],
      },
      patchPayload: {
        mediaType: 'text/x-diff' as const,
        text: patch,
        digest: 'sha256:kept',
        bytes: patch.length,
      },
      review: {
        ...PENDING_REVIEW.review,
        diffSummary: { filesChanged: 1, additions: 2, deletions: 0 },
        riskSummary:
          'The directory has 1 file. OpenKit cannot read which files were accepted earlier.',
      },
    };
    renderApp(
      '/workspace-changes',
      makeClient({
        'sync.review-list': vi.fn().mockResolvedValue({ items: [item] }),
        'sync.review-read': vi
          .fn()
          .mockResolvedValue({ ...item, comparisonScope: 'accepted_unknown' }),
      })
    );
    const reviews = await screen.findByRole('region', { name: 'Reviews' });
    expect(reviews).toHaveTextContent('1 file here now');
    expect(reviews).toHaveTextContent(item.review.riskSummary);
    const content = namedDisclosures('View content', reviews)[0]!;
    await expandDisclosure(user, content);
    expect(content.querySelector('pre')?.textContent).toBe('kept\n+++ not a header\n');
    expect(reviews).not.toHaveTextContent(/Added|\+2|added,|deleted|View diff|new file mode/);
    expect(within(reviews).getByRole('button', { name: `Accept ${item.review.id}` })).toBeEnabled();
  });

  it('shows the recorded patch of a review as it is when the page does not know the comparison, and reads again', async () => {
    const user = userEvent.setup();
    const item = {
      ...PENDING_REVIEW,
      changeSet: { ...PENDING_REVIEW.changeSet, changedPaths: ORDINARY_DIFF_PATHS },
      patchPayload: {
        mediaType: 'text/x-diff' as const,
        text: ORDINARY_DIFF,
        digest: 'sha256:ordinary',
        bytes: ORDINARY_DIFF.length,
      },
    };
    renderApp(
      '/workspace-changes',
      makeClient({
        'sync.review-list': vi.fn().mockResolvedValue({ items: [item] }),
        'sync.review-read': vi
          .fn()
          .mockResolvedValueOnce({ ...item, comparisonScope: 'a_scope_of_a_later_core' })
          .mockResolvedValue({ ...item, comparisonScope: 'since_last_accepted' }),
      })
    );
    const reviews = await screen.findByRole('region', { name: 'Reviews' });
    expect(reviews).toHaveTextContent(
      'OpenKit cannot say here what these files were compared with'
    );
    const patch = namedDisclosures('View recorded patch', reviews)[0]!;
    await expandDisclosure(user, patch);
    expect(patch.querySelector('pre')?.textContent).toBe(ORDINARY_DIFF);
    expect(reviews).not.toHaveTextContent(/here now|Modified|Deleted|added,|deleted$/);
    await user.click(within(reviews).getByRole('button', { name: 'Try again' }));
    expect(
      await within(reviews).findByText('Changes since the last accepted state.')
    ).toBeInTheDocument();
    expect(within(reviews).getByText('Deleted')).toBeInTheDocument();
  });

  it('leads review cards with a meaningful summary and keeps ids and patch behind expandable disclosures', async () => {
    const user = userEvent.setup();
    const reviewsById = new Map([
      [PRESENTATION_REVIEW.review.id, PRESENTATION_REVIEW],
      [MISSING_PATCH_REVIEW.review.id, MISSING_PATCH_REVIEW],
    ]);
    const submitWorkspaceSyncReviewDecision = vi.fn().mockResolvedValue({
      review: ACCEPTED_REVIEW.review,
      workspaceApplyResult: APPLY_RESULT,
    });
    const client = makeClient({
      'sync.review-list': vi
        .fn()
        .mockResolvedValue({ items: [PRESENTATION_REVIEW, MISSING_PATCH_REVIEW] }),
      'sync.review-read': vi.fn(async ({ reviewId }: { workspaceId: string; reviewId: string }) => {
        const item = reviewsById.get(reviewId);
        if (!item) throw new Error(`unexpected review ${reviewId}`);
        return item;
      }),
      'sync.staged-review-list': vi.fn().mockResolvedValue({
        items: [PRESENTATION_REVIEW.review, MISSING_PATCH_REVIEW.review],
      }),
      'sync.review-decide': submitWorkspaceSyncReviewDecision,
    });
    renderApp('/workspace-changes', client);

    const reviews = await screen.findByRole('region', { name: 'Reviews' });
    expect(within(reviews).getAllByText('docs/spec.md')[0]).toBeVisible();
    const pendingLabels = within(reviews).getAllByText('Pending', { exact: true });
    expect(pendingLabels).toHaveLength(2);
    expect(pendingLabels[0]).toBeVisible();
    expect(pendingLabels[1]).toBeVisible();
    expect(reviews).toHaveTextContent(PRESENTATION_REVIEW.review.riskSummary);
    expect(reviews).toHaveTextContent('1 file changed, +0 added, -0 deleted');
    expect(within(reviews).getByText('worker failed')).toBeVisible();
    expect(within(reviews).getByText('No text diff was recorded.')).toBeVisible();
    expect(screen.getByRole('region', { name: 'Apply results' })).toHaveTextContent(/applied/i);
    expect(screen.getByRole('region', { name: 'Recovery' })).toHaveTextContent(
      'Some files of a worker may not be here yet.'
    );

    const viewDiff = namedDisclosures('View diff', reviews)[0]!;
    const technical = namedDisclosures('Technical details', reviews).find((details) =>
      (details.textContent ?? '').includes(PRESENTATION_REVIEW.review.id)
    )!;
    const diagnostics = namedDisclosures('Diagnostics', document.body)[0]!;
    const snapshots = screen.getByRole('region', { name: 'Input snapshots' });
    const accept = within(reviews).getByRole('button', {
      name: `Accept ${PRESENTATION_REVIEW.review.id}`,
    });
    expect(viewDiff.open).toBe(false);
    expect(technical.open).toBe(false);
    expect(diagnostics.open).toBe(false);
    expect(accept).toBeVisible();
    expect(within(technical).getByText('lint passed')).not.toBeVisible();
    expect(snapshots).not.toBeVisible();

    await expandDisclosure(user, viewDiff);
    const patchPreview = Array.from(viewDiff.querySelectorAll('pre')).find(
      (preview) => preview.textContent === PENDING_PATCH_TEXT
    );
    expect(patchPreview).toBeDefined();
    expect(patchPreview).toBeVisible();

    await expandDisclosure(user, technical);
    expect(within(technical).getByText(PRESENTATION_REVIEW.review.id)).toBeVisible();
    expect(within(technical).getByText(CHANGE_SET.id)).toBeVisible();
    expect(within(technical).getByText(PRESENTATION_REVIEW.artifactId)).toBeVisible();
    expect(within(technical).getByText('lint passed')).toBeVisible();

    await expandDisclosure(user, diagnostics);
    expect(diagnostics.open).toBe(true);
    expect(snapshots).toBeVisible();
    expect(screen.getByRole('region', { name: 'Change sets' })).toBeVisible();
    expect(screen.getByRole('region', { name: 'Staged reviews' })).toHaveTextContent(/pending/i);

    await user.click(accept);
    await waitFor(() => expect(submitWorkspaceSyncReviewDecision).toHaveBeenCalledTimes(1));
    const requestId = submitWorkspaceSyncReviewDecision.mock.calls[0]?.[0].requestId;
    expect(submitWorkspaceSyncReviewDecision.mock.calls).toEqual([
      [
        {
          workspaceId: WORKSPACE.id,
          reviewId: PRESENTATION_REVIEW.review.id,
          decision: 'accepted',
          requestId,
        },
      ],
    ]);
  });

  it.each([
    {
      button: 'Stage verified',
      decision: 'stage_verified' as const,
      result: RECOVERED_RECORD,
      stateLabel: 'Recovered',
      otherStateLabels: ['Quarantined', 'Unrecoverable'],
    },
    {
      button: 'Quarantine',
      decision: 'quarantine' as const,
      result: QUARANTINED_RECORD,
      stateLabel: 'Quarantined',
      otherStateLabels: ['Recovered', 'Unrecoverable'],
    },
    {
      button: 'Abandon',
      decision: 'abandon' as const,
      result: UNRECOVERABLE_RECORD,
      stateLabel: 'Unrecoverable',
      otherStateLabels: ['Recovered', 'Quarantined'],
    },
  ])(
    'presents exact $button recovery effects including teardown and retained evidence',
    async ({ button, decision, result, stateLabel, otherStateLabels }) => {
      const user = userEvent.setup();
      const listWorkspaceReconciliationRecords = vi
        .fn()
        .mockResolvedValueOnce({ items: [RECOVERY_RECORD] })
        .mockResolvedValue({ items: [result] });
      const submitWorkspaceRecoveryDecision = vi.fn().mockResolvedValue({
        reconciliationRecord: result,
      });
      const client = makeClient({
        'sync.reconciliation-list': listWorkspaceReconciliationRecords,
        'sync.recovery-decide': submitWorkspaceRecoveryDecision,
      });
      renderApp('/workspace-changes', client);

      const recovery = await screen.findByRole('region', { name: 'Recovery' });
      expect(result.stateBefore).toBe('requires-human');
      expectAssociatedRecoveryDecisionPreview(
        recovery,
        `${button} ${RECOVERY_RECORD.id}`,
        stateLabel,
        otherStateLabels
      );
      expect(submitWorkspaceRecoveryDecision).not.toHaveBeenCalled();
      await user.click(
        within(recovery).getByRole('button', { name: `${button} ${RECOVERY_RECORD.id}` })
      );

      if (decision === 'abandon') {
        expect(submitWorkspaceRecoveryDecision).not.toHaveBeenCalled();
        const dialog = await screen.findByRole('dialog');
        expect(dialog).toHaveTextContent(/unrecoverable/i);
        await user.click(within(dialog).getByRole('button', { name: /abandon|confirm/i }));
      }

      await waitFor(() => expect(submitWorkspaceRecoveryDecision).toHaveBeenCalledTimes(1));
      const requestId = submitWorkspaceRecoveryDecision.mock.calls[0]?.[0].requestId;
      expect(requestId).toEqual(expect.any(String));
      expect(submitWorkspaceRecoveryDecision.mock.calls).toEqual([
        [
          {
            workspaceId: WORKSPACE.id,
            reconciliationRecordId: RECOVERY_RECORD.id,
            decision,
            requestId,
          },
        ],
      ]);
      await waitFor(() => expect(listWorkspaceReconciliationRecords).toHaveBeenCalledTimes(2));
      expect(await screen.findByText(stateLabel, { exact: true })).toBeInTheDocument();
      expect(within(recovery).getByText(/teardown[ -]backend/i)).toBeInTheDocument();
      expect(within(recovery).getByText(EVIDENCE_BUNDLE_ID)).toBeInTheDocument();
      expect(within(recovery).getByText(OUTPUT_MANIFEST.id)).toBeInTheDocument();
      expectNoRecoveryDecisionActions(recovery);
    }
  );
});
