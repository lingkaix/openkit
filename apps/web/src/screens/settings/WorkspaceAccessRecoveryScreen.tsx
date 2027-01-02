import { ApiCallError } from '@openkit/core-client';
import type { RecoverWorkspaceAccessRequest } from '@openkit/protocol/retained';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { ChangeStatus, DialogHolds, EarlierChanges } from '../../app/ChangeStatus';
import { defineForm } from '../../app/change-form';
import { useConnection, useCoreClient } from '../../app/core-client';
import { held, useSentChanges } from '../../app/sent-change';
import {
  Button,
  Card,
  Dialog,
  DialogFooter,
  EmptyState,
  InlineAlert,
  Modal,
  Page,
  PageHeader,
  Picker,
  Skeleton,
  TextField,
} from '../../primitives';
import { accountAdmissionKey, useAccountAdmission } from '../account/session';
import { workspaceOfferText } from '../account/workspace-offer-label';
import { chatKeys } from '../chat/data';
import { useWorkspaceStore } from '../workspace-store';
import { useRecipient } from './setting-forms';

type RecoveryTarget = {
  workspaceId: string;
  action: RecoverWorkspaceAccessRequest['action'];
  revision: number;
};
const recoverAccess = defineForm<RecoveryTarget, Record<never, never>, null>()({
  result: accountAdmissionKey,
  related: (cache) =>
    Promise.all([cache.invalidateQueries({ queryKey: chatKeys.workspaces, exact: true })]),
  id: 'workspace.access-recover',
  operation: 'workspace.access-recover',
  home: () => 'workspace.access-recover',
  identity: (t) => [t.workspaceId, t.action],
  reference: (t) => t.workspaceId,
  things: (t) => [['workspace', t.workspaceId, 'membership']],
  labels: {},
  words: 'your Workspace access was restored',
  input: ({ workspaceId, action, revision }) => ({
    workspaceId,
    action,
    expectedRegistryRevision: revision,
  }),
});

/** Explicit self-recovery after a current authority read, bound to the loaded registry revision. */
export function WorkspaceAccessRecoveryScreen() {
  const caller = useWorkspaceStore((state) => state.selectionUserKey);
  return (
    <Page>
      <PageHeader
        eyebrow="Administration"
        title="Workspace access recovery"
        subtitle="Inspect a Workspace before restoring your own access."
      />
      <EarlierChanges changes={useSentChanges(useCoreClient())} home="workspace.access-recover" />
      <RecoveryForm key={caller} />
    </Page>
  );
}

function RecoveryForm() {
  const client = useCoreClient();
  const queryClient = useQueryClient();
  const connection = useConnection();
  const [workspaceId, setWorkspaceId] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const adminAccess = useQuery({
    queryKey: ['settings', 'workspace-access-recovery', 'admin-access'],
    queryFn: async ({ signal }) => {
      const credentials = await client.operations['credential.list']({});
      if (!credentials.canManageServerCredentials)
        throw new ApiCallError(403, 'Current deployment administrator authority is required.', {
          code: 'deployment_admin_required',
        });
      signal.throwIfAborted();
      return true;
    },
    retry: false,
    refetchOnMount: 'always',
  });
  const admitted = adminAccess.isFetchedAfterMount && adminAccess.isSuccess;
  const workspaces = useAccountAdmission({ enabled: admitted });
  const teams = workspaces.data?.items.filter((item) => item.workspace.kind !== 'personal') ?? [];
  const choices = teams.flatMap(({ workspace }) => {
    const name = workspace.name.trim();
    return name ? [{ id: workspace.id, label: workspaceOfferText(name, workspace.id) }] : [];
  });
  const target = choices.find((item) => item.id === workspaceId);
  const changes = useSentChanges(client);
  const attempts = changes
    .read()
    .filter((s) => s.home === 'workspace.access-recover' && s.reference === workspaceId);
  const state = attempts.at(-1);
  const recipient = useRecipient(workspaceId);
  type Summary = Pick<
    Awaited<ReturnType<(typeof client.operations)['workspace.access-recovery-read']>>['recovery'],
    'workspaceId' | 'administratorMembershipStatus' | 'registryRevision'
  >;
  const [saved, setSaved] = useState<Summary>();
  function project(value: Summary, id: string) {
    if (value.workspaceId !== id) throw new Error('Unexpected Workspace in recovery response.');
    const { workspaceId, administratorMembershipStatus, registryRevision } = value;
    return { workspaceId, administratorMembershipStatus, registryRevision };
  }
  const recovery = useMutation({
    mutationFn: async (id: string) =>
      project(
        (await client.operations['workspace.access-recovery-read']({ workspaceId: id })).recovery,
        id
      ),
    retry: false,
    onError: (error) => {
      if (error instanceof ApiCallError && error.status === 401)
        void queryClient.invalidateQueries({ queryKey: accountAdmissionKey, exact: true });
    },
  });
  const denied =
    (state?.phase === 'refused' && (state.status === 401 || state.status === 403)) ||
    [adminAccess.error, workspaces.error, recovery.error].some(
      (error) => error instanceof ApiCallError && (error.status === 401 || error.status === 403)
    );
  const data = saved ?? recovery.data;
  const summary = target && data?.workspaceId === target.id ? data : undefined;
  const busy =
    connection.failed ||
    recovery.isPending ||
    attempts.some((s) => held(s) || s.awaitingRead) ||
    !admitted ||
    adminAccess.fetchStatus !== 'idle' ||
    workspaces.fetchStatus !== 'idle';
  const canRecover = !busy && !!summary;

  function selectWorkspace(id: string) {
    setWorkspaceId(id);
    setConfirmation('');
    if (state) changes.dismiss(state);
    setSaved(undefined);
    recovery.reset();
  }

  function recover(action: RecoverWorkspaceAccessRequest['action']) {
    if (!canRecover || !summary || !target) return;
    if (action === 'transfer-ownership-to-self' && confirmation !== target.label) return;
    setConfirmation('');
    recovery.reset();
    setSaved(undefined);
    void changes.forms
      .bind(
        recoverAccess,
        { workspaceId, action, revision: summary.registryRevision },
        { revision: null, values: {} },
        queryClient
      )
      .send?.(undefined, {
        signal: recipient(),
        confirmed: (result) => setSaved(project(result.recovery, workspaceId)),
      })
      .then((result) => {
        if (result?.status === 401)
          void queryClient.invalidateQueries({ queryKey: accountAdmissionKey, exact: true });
      });
  }

  if (denied)
    return (
      <EmptyState
        icon="key"
        title="Access denied"
        hint="Workspace access recovery requires administrator access. Verify your account and retry."
        action={
          <Button
            variant="secondary"
            onPress={() => {
              selectWorkspace('');
              void adminAccess.refetch();
              if (workspaces.isError) void workspaces.refetch();
            }}
          >
            Retry
          </Button>
        }
      />
    );
  if (adminAccess.isError)
    return (
      <InlineAlert
        message="Couldn't verify deployment-admin authority."
        onRetry={() => void adminAccess.refetch()}
      />
    );
  if (!admitted || workspaces.isPending) return <Skeleton lines={6} />;
  if (workspaces.isError)
    return (
      <InlineAlert message="Couldn't load Workspaces." onRetry={() => void workspaces.refetch()} />
    );
  if (!choices.length)
    return (
      <EmptyState
        icon="key"
        title="No Workspace available"
        hint={
          teams.length
            ? 'Each Workspace needs a name.'
            : 'Only shared Workspaces support access recovery.'
        }
      />
    );
  return (
    <>
      {connection.failed ? (
        <p role="status">Showing saved access. Reconnect to make changes.</p>
      ) : null}
      <Card className="flex min-w-0 flex-col gap-4">
        <Picker
          label="Workspace"
          items={choices}
          value={target?.id ?? null}
          onChange={(value) => selectWorkspace(String(value ?? ''))}
          isDisabled={busy}
          description={
            choices.length < teams.length ? 'A Workspace without a name stays hidden.' : undefined
          }
        />
        {target ? <p className="wrap-anywhere">{target.label}</p> : null}
        <Button
          variant="secondary"
          isDisabled={!target || busy}
          onPress={() => {
            setConfirmation('');
            if (state) changes.dismiss(state);
            setSaved(undefined);
            recovery.mutate(workspaceId);
          }}
        >
          Load recovery state
        </Button>
      </Card>
      <ChangeStatus
        changes={changes}
        state={state}
        afterLeave={() => selectWorkspace(workspaceId)}
        refused={
          <InlineAlert
            message={
              state?.status === 409
                ? 'Workspace access changed. Load the current state and choose again.'
                : (state?.reason ?? 'Access recovery was refused.')
            }
            onRetry={() => selectWorkspace(workspaceId)}
          />
        }
      />
      {recovery.isError ? (
        <InlineAlert
          message="Couldn't inspect Workspace access. Load the recovery state again."
          onRetry={() => selectWorkspace(workspaceId)}
        />
      ) : null}
      {recovery.isPending || state?.phase === 'sending' ? (
        <p role="status" className="text-sm text-fg-muted">
          {state?.phase === 'sending' ? 'Recovering access…' : 'Loading recovery state…'}
        </p>
      ) : null}
      {summary ? (
        <Card className="flex flex-col gap-3">
          <h2 className="text-sm font-bold text-fg-strong">Recovery state</h2>
          {saved ? <p role="status">Workspace access updated.</p> : null}
          <dl className="grid grid-cols-2 gap-2 text-sm text-fg">
            <dt>Your membership</dt>
            <dd>{summary.administratorMembershipStatus ?? 'No active membership'}</dd>
            <dt>Registry revision</dt>
            <dd>{summary.registryRevision}</dd>
          </dl>
        </Card>
      ) : null}
      <Card className="flex flex-col gap-4 wrap-anywhere">
        <Modal
          key={JSON.stringify([target?.id, target?.label, summary?.registryRevision])}
          trigger={
            <Button isDisabled={!canRecover || summary?.administratorMembershipStatus === 'active'}>
              Add myself as member
            </Button>
          }
        >
          <Dialog title="Confirm membership">
            <DialogHolds changes={changes} states={attempts} />
            <p className="wrap-anywhere">
              Join {target?.label} as a full member? The current owner will not change.
            </p>
            <DialogFooter>
              <Button variant="secondary" slot="close">
                Cancel
              </Button>
              <Button
                isDisabled={!canRecover}
                slot="close"
                onPress={() => recover('add-self-as-member')}
              >
                Confirm membership
              </Button>
            </DialogFooter>
          </Dialog>
        </Modal>
        <TextField
          label="Confirm Workspace name"
          description="Transferring ownership replaces the current owner with you. Type the Workspace name and ID exactly as shown."
          value={confirmation}
          onChange={setConfirmation}
          isDisabled={!canRecover}
        />
        <Button
          variant="negative"
          fillStyle="outline"
          isDisabled={!canRecover || confirmation !== target?.label}
          onPress={() => recover('transfer-ownership-to-self')}
        >
          Transfer ownership to myself
        </Button>
      </Card>
    </>
  );
}
