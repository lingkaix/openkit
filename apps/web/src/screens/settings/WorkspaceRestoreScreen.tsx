import type { WorkspaceRestorePreview, WorkspaceRestoreResult } from '@openkit/app-api-schemas';
import { ApiCallError } from '@openkit/core-client';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Disclosure, DisclosurePanel } from 'react-aria-components';
import { ChangeStatus, EarlierChanges } from '../../app/ChangeStatus';
import { defineForm } from '../../app/change-form';
import { useConnection, useCoreClient } from '../../app/core-client';
import type { Input } from '../../app/sent-change';
import { held, useSentChanges } from '../../app/sent-change';
import {
  ActionButton,
  Button,
  Card,
  EmptyState,
  Eyebrow,
  InlineAlert,
  Page,
  PageHeader,
  Picker,
  Skeleton,
  Switch,
  TextField,
} from '../../primitives';
import { accountAdmissionKey, useAccountAdmission } from '../account/session';
import { workspaceOfferText } from '../account/workspace-offer-label';
import { chatKeys } from '../chat/data';
import { useWorkspaceStore } from '../workspace-store';
import { useRecipient } from './setting-forms';

function isAuthDenial(error: unknown): boolean {
  return (
    error instanceof ApiCallError &&
    (error.status === 401 || error.status === 403 || error.code === 'access_changed')
  );
}

type RestoreTarget = {
  workspaceId: string;
  name: string;
  backupId: string;
  choice: Input<'workspace.backup-restore'>['confirmedChoice'];
  damage?: string | undefined;
};
const restoreWorkspace = defineForm<RestoreTarget, Record<never, never>, null>()({
  id: 'workspace.backup-restore',
  operation: 'workspace.backup-restore',
  home: () => 'workspace.backup-restore',
  identity: (t) => [t.workspaceId, t.backupId, JSON.stringify(t.choice), t.damage ?? ''],
  reference: (t) => t.workspaceId,
  labels: {},
  things: (t) => [
    ['workspace', t.workspaceId, 'name'],
    ['workspace', t.workspaceId, 'lifecycle'],
  ],
  words: (t) => `${t.name === t.workspaceId ? 'the Workspace' : t.name} was restored`,
  input: ({ workspaceId, backupId, choice, damage }) => ({
    workspaceId,
    backupId,
    confirmedChoice: choice,
    ...(damage ? { acceptDamagedState: damage } : {}),
  }),
  refresh: (cache) =>
    Promise.all([
      cache.invalidateQueries({ queryKey: accountAdmissionKey, exact: true }),
      cache.invalidateQueries({ queryKey: chatKeys.workspaces, exact: true }),
    ]),
});

/**
 * Administrator Workspace restore: lists restorable copies, displays Core's pre-choice comparison,
 * requires explicit confirmation bound to `canonicalChoice`, and renders the unified restore result.
 * Clients render and submit only; Cancel is always the default.
 */
export function WorkspaceRestoreScreen() {
  const caller = useWorkspaceStore((state) => state.selectionUserKey);
  const currentWorkspaceId = useWorkspaceStore((state) => state.currentWorkspaceId);
  return (
    <Page>
      <PageHeader
        eyebrow="Administration"
        title="Restore a Workspace"
        subtitle="Compare a verified backup against the current Workspace, confirm the exact losses, and inspect the result."
      />
      <EarlierChanges changes={useSentChanges(useCoreClient())} home="workspace.backup-restore" />
      <RestoreForm key={JSON.stringify([caller, currentWorkspaceId])} />
    </Page>
  );
}

function RestoreForm() {
  const client = useCoreClient();
  const queryClient = useQueryClient();
  const connection = useConnection();

  const [workspaceId, setWorkspaceId] = useState('');
  const changes = useSentChanges(client);
  const state = changes
    .read()
    .findLast((s) => s.home === 'workspace.backup-restore' && s.reference === workspaceId);
  const key = state?.key ?? '';
  const recipient = useRecipient(workspaceId);
  const [backupId, setBackupId] = useState('');
  const [preview, setPreview] = useState<WorkspaceRestorePreview | null>(null);
  const [restoreResult, setRestoreResult] = useState<WorkspaceRestoreResult | null>(null);
  const [damageAccepted, setDamageAccepted] = useState(false);
  const [pendingAction, setPendingAction] = useState<null | 'candidates' | 'preview' | 'inspect'>(
    null
  );
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [enteredId, setEnteredId] = useState('');
  const [revoked, setRevoked] = useState(false);

  // Monotonic epoch invalidates late-arriving responses across selection, cancel, or revocation.
  const epochRef = useRef(0);
  const revokedRef = useRef(false);
  const adminAccess = useQuery({
    queryKey: ['settings', 'workspace-restore', 'admin-access'],
    queryFn: async ({ signal }) => {
      const credentials = await client.operations['credential.list']({});
      if (!credentials.canManageServerCredentials) {
        throw new ApiCallError(403, 'Current deployment administrator authority is required.', {
          code: 'deployment_admin_required',
        });
      }
      signal.throwIfAborted();
      return true;
    },
    retry: false,
    refetchOnMount: 'always',
  });

  const admitted = !revoked && adminAccess.isFetchedAfterMount && adminAccess.isSuccess;
  const workspaces = useAccountAdmission({ enabled: admitted });
  const workspaceItems = workspaces.data?.items ?? [];
  const choices = workspaceItems.map(({ workspace }) => ({
    id: workspace.id,
    label: workspaceOfferText(workspace.name, workspace.id),
  }));
  const target = choices.find((item) => item.id === workspaceId);
  const missingSelection = Boolean(workspaceId && !target && workspaceId !== enteredId.trim());

  const clearAllDisplayed = useCallback((markRevoked: boolean) => {
    epochRef.current += 1;
    if (markRevoked) {
      revokedRef.current = true;
      setRevoked(true);
    }
    setPreview(null);
    setRestoreResult(null);
    setDamageAccepted(false);
    setPendingAction(null);
    setErrorMessage(null);
  }, []);

  function handleError(error: unknown, fallbackMessage: string) {
    if (isAuthDenial(error)) {
      clearAllDisplayed(true);
      if (error instanceof ApiCallError && error.status === 401) {
        void queryClient.invalidateQueries({ queryKey: accountAdmissionKey, exact: true });
      }
      return;
    }
    setErrorMessage(error instanceof Error && error.message ? error.message : fallbackMessage);
  }

  useEffect(() => {
    if (isAuthDenial(adminAccess.error) || isAuthDenial(workspaces.error)) {
      clearAllDisplayed(true);
    }
  }, [adminAccess.error, workspaces.error, clearAllDisplayed]);

  useEffect(() => {
    if (missingSelection && workspaces.isSuccess) {
      clearAllDisplayed(false);
      setWorkspaceId('');
      setBackupId('');
    }
  }, [missingSelection, workspaces.isSuccess, clearAllDisplayed]);

  async function loadCandidates(nextWorkspaceId: string) {
    changes.dismiss(key);
    clearAllDisplayed(false);
    const myEpoch = epochRef.current;
    setWorkspaceId(nextWorkspaceId);
    setBackupId('');
    if (!nextWorkspaceId) return;
    setPendingAction('candidates');
    try {
      const response = await client.operations['workspace.backup-restore-preview']({
        workspaceId: nextWorkspaceId,
      });
      if (epochRef.current !== myEpoch || revokedRef.current) return;
      setPreview(response);
    } catch (error) {
      if (epochRef.current !== myEpoch || revokedRef.current) return;
      handleError(error, "Couldn't load backups for this Workspace.");
    } finally {
      if (epochRef.current === myEpoch) setPendingAction(null);
    }
  }

  async function loadComparison(nextBackupId: string) {
    changes.dismiss(key);
    if (!workspaceId) return;
    const myEpoch = ++epochRef.current;
    setBackupId(nextBackupId);
    setPreview((current) => (current ? { ...current, selected: null } : null));
    setDamageAccepted(false);
    setRestoreResult(null);
    setErrorMessage(null);
    if (!nextBackupId) return;
    setPendingAction('preview');
    try {
      const response = await client.operations['workspace.backup-restore-preview']({
        workspaceId,
        backupId: nextBackupId,
      });
      if (epochRef.current !== myEpoch || revokedRef.current) return;
      setPreview(response);
    } catch (error) {
      if (epochRef.current !== myEpoch || revokedRef.current) return;
      handleError(error, "Couldn't compare the selected backup.");
    } finally {
      if (epochRef.current === myEpoch) setPendingAction(null);
    }
  }

  function cancelPreview() {
    epochRef.current += 1;
    setBackupId('');
    setDamageAccepted(false);
    setErrorMessage(null);
    setPendingAction(null);
    setPreview((current) => (current ? { ...current, selected: null } : null));
  }

  async function confirmRestore() {
    const selected = preview?.selected;
    if (
      !preview ||
      !canConfirm ||
      !selected?.canonicalChoice ||
      selected.backup.backupId !== backupId
    )
      return;
    const needsDamage = selected.kept.requiresDamageAcceptance;
    if (needsDamage && (!damageAccepted || !selected.kept.damageDigest)) return;

    const myEpoch = ++epochRef.current;
    setErrorMessage(null);
    const current = () => epochRef.current === myEpoch && !revokedRef.current;
    const result = await changes.forms
      .bind(
        restoreWorkspace,
        {
          workspaceId,
          name: preview.workspaceName,
          backupId,
          choice: selected.canonicalChoice,
          damage: needsDamage ? (selected.kept.damageDigest ?? undefined) : undefined,
        },
        { revision: null, values: {} },
        queryClient
      )
      .send?.(undefined, {
        signal: recipient(),
        confirmed: (response) => {
          if (!current()) return;
          setRestoreResult(response);
          setPreview(null);
          setDamageAccepted(false);
        },
        refused: (error) => {
          if (!current()) return;
          if (isAuthDenial(error)) {
            handleError(error, 'Access denied.');
            return;
          }
          setPreview((value) => (value ? { ...value, selected: null } : null));
          setDamageAccepted(false);
          if (error instanceof ApiCallError && error.status === 409)
            setErrorMessage(
              'The Workspace or backup changed after review. Load the updated comparison before continuing.'
            );
        },
      });
    if (current() && result?.phase === 'unknown') {
      setDamageAccepted(false);
      setPreview((value) => (value ? { ...value, selected: null } : null));
    }
  }

  async function inspectCurrentAttempt() {
    if (!restoreResult) return;
    const myEpoch = ++epochRef.current;
    setPendingAction('inspect');
    setErrorMessage(null);
    try {
      const refreshed = await client.operations['workspace.recovery-inspect']({
        workspaceId: restoreResult.workspaceId,
        selection: {
          kind: 'attempt',
          restoreOriginalKey: restoreResult.attempt.restoreOriginalKey,
          w7Revision: restoreResult.attempt.w7Revision,
        },
      });
      if (epochRef.current !== myEpoch || revokedRef.current) return;
      setRestoreResult(refreshed);
    } catch (error) {
      if (epochRef.current !== myEpoch || revokedRef.current) return;
      handleError(error, "Couldn't inspect the restore attempt.");
    } finally {
      if (epochRef.current === myEpoch) setPendingAction(null);
    }
  }

  const denied = revoked || isAuthDenial(adminAccess.error) || isAuthDenial(workspaces.error);

  if (denied) {
    return (
      <EmptyState
        icon="key"
        title="Access denied"
        hint="Only a server administrator can restore a Workspace."
        action={
          <Button
            variant="secondary"
            onPress={() => {
              revokedRef.current = false;
              setRevoked(false);
              setWorkspaceId('');
              setBackupId('');
              clearAllDisplayed(false);
              void adminAccess.refetch();
              if (workspaces.isError) void workspaces.refetch();
            }}
          >
            Retry
          </Button>
        }
      />
    );
  }

  if (adminAccess.isError) {
    return (
      <InlineAlert
        message="Couldn't check whether you are a server administrator."
        onRetry={() => void adminAccess.refetch()}
      />
    );
  }

  if (!admitted || workspaces.isPending) return <Skeleton lines={6} />;

  if (workspaces.isError) {
    return (
      <InlineAlert message="Couldn't load Workspaces." onRetry={() => void workspaces.refetch()} />
    );
  }

  const busy =
    connection.failed ||
    held(state) ||
    pendingAction !== null ||
    adminAccess.fetchStatus !== 'idle' ||
    workspaces.fetchStatus !== 'idle';

  if (missingSelection) return <Skeleton lines={6} />;
  const selected = preview?.selected ?? null;
  const candidateItems = (preview?.candidates.restorable ?? []).map((candidate) => ({
    id: candidate.backupId,
    label: `${candidate.kind} · ${candidate.capturedAt} (${candidate.ageLabel})`,
  }));

  const onlyUnacceptedDamageBlocker =
    selected !== null &&
    selected.kept.requiresDamageAcceptance &&
    selected.blockers.length > 0 &&
    selected.blockers.every((blocker) => blocker.code === 'live_damage_unaccepted');

  const canConfirm =
    !busy &&
    selected !== null &&
    selected.canonicalChoice !== null &&
    (selected.canRestore || onlyUnacceptedDamageBlocker) &&
    (!selected.kept.requiresDamageAcceptance ||
      (damageAccepted && selected.kept.damageDigest !== null));

  return (
    <>
      {connection.failed ? (
        <p role="status">Showing saved state. Reconnect to review or restore a Workspace.</p>
      ) : null}

      <Card className="flex min-w-0 flex-col gap-4">
        <Picker
          label="Workspace"
          items={choices}
          value={target?.id ?? null}
          onChange={(value) => {
            setEnteredId('');
            void loadCandidates(String(value ?? ''));
          }}
          isDisabled={busy}
        />
        <Disclosure>
          <ActionButton slot="trigger" isQuiet size="sm">
            Workspace not listed?
          </ActionButton>
          <DisclosurePanel className="flex flex-col gap-2 pt-2">
            <p className="text-sm text-fg-muted">
              A Workspace that cannot be read may be missing from the list. Enter its ID to see its
              backups.
            </p>
            <TextField
              label="Workspace ID"
              value={enteredId}
              isDisabled={held(state)}
              onChange={(id) => {
                setEnteredId(id);
                setWorkspaceId('');
                setBackupId('');
                clearAllDisplayed(false);
              }}
            />
            <Button
              variant="secondary"
              isDisabled={busy || !enteredId.trim()}
              onPress={() => void loadCandidates(enteredId.trim())}
            >
              Show backups
            </Button>
          </DisclosurePanel>
        </Disclosure>
        {preview && preview.workspaceName === preview.workspaceId ? (
          <p>{preview.workspaceId} · Workspace name not known.</p>
        ) : null}

        {preview ? (
          candidateItems.length > 0 ? (
            <Picker
              label="Verified backup"
              items={candidateItems}
              value={backupId || null}
              onChange={(value) => void loadComparison(String(value ?? ''))}
              isDisabled={busy}
            />
          ) : (
            <p className="text-sm text-fg-muted">
              {preview.candidates.unreadableBackupIds.length ||
              preview.candidates.nonRestorableBackupIds.length
                ? `No restorable verified backups were found for ${preview.workspaceName}.`
                : 'No backups found for this Workspace ID.'}
            </p>
          )
        ) : null}
      </Card>

      <ChangeStatus
        changes={changes}
        state={state}
        refused={errorMessage ? false : undefined}
        afterLeave={cancelPreview}
      />
      {errorMessage ? (
        <InlineAlert
          message={errorMessage}
          onRetry={
            restoreResult
              ? () => void inspectCurrentAttempt()
              : backupId
                ? () => void loadComparison(backupId)
                : workspaceId
                  ? () => void loadCandidates(workspaceId)
                  : undefined
          }
        />
      ) : null}
      {pendingAction || state?.phase === 'sending' ? (
        <p role="status" className="text-sm text-fg-muted">
          {pendingAction === 'candidates'
            ? 'Loading verified backups…'
            : pendingAction === 'preview'
              ? 'Comparing backup with current Workspace…'
              : state?.phase === 'sending'
                ? 'Restoring Workspace…'
                : 'Inspecting restore status…'}
        </p>
      ) : null}

      {selected ? (
        <Card className="flex flex-col gap-4" aria-label="Restore comparison">
          <div className="flex flex-col gap-1">
            <Eyebrow>Before</Eyebrow>
            <h2 className="text-base font-bold text-fg-strong">{selected.presentation.header}</h2>
          </div>

          <dl className="flex flex-col gap-3 text-sm text-fg">
            <div>
              <dt className="font-bold text-fg-strong">Comes back</dt>
              <dd>{selected.presentation.comesBack}</dd>
            </div>
            <div>
              <dt className="font-bold text-fg-strong">Will be lost</dt>
              <dd>{selected.presentation.willBeLost}</dd>
            </div>
            <div>
              <dt className="font-bold text-fg-strong">Who can see it</dt>
              <dd>{selected.presentation.whoCanSeeIt}</dd>
            </div>
            {selected.presentation.notInThisCopy ? (
              <div>
                <dt className="font-bold text-fg-strong">Not in this copy</dt>
                <dd>{selected.presentation.notInThisCopy}</dd>
              </div>
            ) : null}
            {selected.presentation.notKnown ? (
              <div>
                <dt className="font-bold text-fg-strong">Not known</dt>
                <dd>{selected.presentation.notKnown}</dd>
              </div>
            ) : null}
            <div>
              <dt className="font-bold text-fg-strong">Will be reset</dt>
              <dd>{selected.presentation.willBeReset}</dd>
            </div>
            <div>
              <dt className="font-bold text-fg-strong">Kept</dt>
              <dd>{selected.presentation.kept}</dd>
              {selected.presentation.savedSecrets && <dd>{selected.presentation.savedSecrets}</dd>}
            </div>
          </dl>

          {selected.blockers
            .filter((blocker) => blocker.code !== 'live_damage_unaccepted')
            .map((blocker) => (
              <InlineAlert
                key={`${blocker.code}:${blocker.message}`}
                message={blocker.message}
                {...(blocker.code === 'damage_inspection_failed' && !busy
                  ? { onRetry: () => void loadComparison(backupId) }
                  : {})}
              />
            ))}

          {selected.kept.requiresDamageAcceptance &&
          selected.presentation.damageConfirmationPrompt ? (
            <Switch isSelected={damageAccepted} onChange={setDamageAccepted} isDisabled={busy}>
              {selected.presentation.damageConfirmationPrompt}
            </Switch>
          ) : null}

          <div className="flex flex-wrap gap-3">
            <Button variant="secondary" autoFocus isDisabled={held(state)} onPress={cancelPreview}>
              {selected.presentation.cancelButtonLabel}
            </Button>
            <Button
              variant="negative"
              isDisabled={!canConfirm}
              onPress={() => void confirmRestore()}
            >
              {selected.presentation.confirmButtonLabel}
            </Button>
          </div>
        </Card>
      ) : null}

      {restoreResult ? (
        <Card className="flex flex-col gap-4" aria-label="Restore result">
          <div className="flex flex-col gap-1">
            <Eyebrow>After</Eyebrow>
            <h2 className="text-base font-bold text-fg-strong">
              {restoreResult.presentation.header}
            </h2>
          </div>

          <dl className="flex flex-col gap-3 text-sm text-fg">
            <div>
              <dt className="font-bold text-fg-strong">State</dt>
              <dd>{restoreResult.presentation.state}</dd>
            </div>
            <div>
              <dt className="font-bold text-fg-strong">Came back</dt>
              <dd>{restoreResult.presentation.cameBack}</dd>
            </div>
            <div>
              <dt className="font-bold text-fg-strong">Not restored</dt>
              <dd>{restoreResult.presentation.notRestored}</dd>
            </div>
            <div>
              <dt className="font-bold text-fg-strong">Reset</dt>
              <dd>{restoreResult.presentation.reset}</dd>
            </div>
            {restoreResult.presentation.savedSecrets && (
              <div>
                <dt className="font-bold text-fg-strong">Kept</dt>
                <dd>{restoreResult.presentation.savedSecrets}</dd>
              </div>
            )}
            <div>
              <dt className="font-bold text-fg-strong">Next step</dt>
              <dd>{restoreResult.presentation.nextStep}</dd>
              {restoreResult.nextAction === 'review-secrets' ? (
                <dd>Review the secrets with the command in the operator guide.</dd>
              ) : null}
            </div>
          </dl>

          <dl className="flex flex-col gap-1 break-words text-sm text-fg-muted">
            <dt>Workspace ID</dt>
            <dd>{restoreResult.workspaceId}</dd>
            <dt>Restore attempt key</dt>
            <dd>{restoreResult.attempt.restoreOriginalKey}</dd>
            <dt>Restore attempt version</dt>
            <dd>{restoreResult.attempt.w7Revision}</dd>
          </dl>
          <div className="flex flex-wrap items-center gap-3">
            <Button
              variant="secondary"
              isDisabled={busy}
              onPress={() => void inspectCurrentAttempt()}
            >
              Inspect current status
            </Button>
          </div>
        </Card>
      ) : null}
    </>
  );
}
