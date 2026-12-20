import { ApiCallError } from '@openkit/core-client';
import type { RecoverWorkspaceAccessRequest } from '@openkit/protocol/retained';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useConnection, useCoreClient } from '../../app/core-client';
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
import { chatKeys } from '../chat/data';
import { useWorkspaceStore } from '../workspace-store';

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
  const names = teams.map((item) => item.workspace.name.trim());
  const choices = teams.flatMap(({ workspace }, index) => {
    const label = names[index];
    return label && names.indexOf(label) === names.lastIndexOf(label)
      ? [{ id: workspace.id, label }]
      : [];
  });
  const target = choices.find((item) => item.id === workspaceId);
  const recovery = useMutation({
    mutationFn: async (operation: {
      workspaceId: string;
      request?: RecoverWorkspaceAccessRequest;
    }) => {
      const response = operation.request
        ? await client.operations['workspace.access-recover']({
            workspaceId: operation.workspaceId,
            ...operation.request,
          })
        : await client.operations['workspace.access-recovery-read']({
            workspaceId: operation.workspaceId,
          });
      const { workspaceId, administratorMembershipStatus, registryRevision } = response.recovery;
      if (workspaceId !== operation.workspaceId)
        throw new Error('Unexpected Workspace in recovery response.');
      return { workspaceId, administratorMembershipStatus, registryRevision };
    },
    retry: false,
    onSuccess: (_, operation) => {
      if (!operation.request) return;
      void queryClient.invalidateQueries({ queryKey: accountAdmissionKey, exact: true });
      void queryClient.invalidateQueries({ queryKey: chatKeys.workspaces, exact: true });
    },
    onError: (error) => {
      if (error instanceof ApiCallError && error.status === 401)
        void queryClient.invalidateQueries({ queryKey: accountAdmissionKey, exact: true });
    },
  });
  const denied = [adminAccess.error, workspaces.error, recovery.error].some(
    (error) => error instanceof ApiCallError && (error.status === 401 || error.status === 403)
  );
  const summary = target && recovery.data?.workspaceId === target.id ? recovery.data : undefined;
  const busy =
    connection.failed ||
    recovery.isPending ||
    !admitted ||
    adminAccess.fetchStatus !== 'idle' ||
    workspaces.fetchStatus !== 'idle';
  const canRecover = !busy && !!summary;

  function selectWorkspace(id: string) {
    setWorkspaceId(id);
    setConfirmation('');
    recovery.reset();
  }

  function recover(action: RecoverWorkspaceAccessRequest['action']) {
    if (!canRecover || !summary || !target) return;
    if (action === 'transfer-ownership-to-self' && confirmation !== target.label) return;
    setConfirmation('');
    recovery.mutate({
      workspaceId,
      request: {
        action,
        requestId: crypto.randomUUID(),
        expectedRegistryRevision: summary.registryRevision,
      },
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
            ? 'Choose a Workspace after its name is unique.'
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
            choices.length < teams.length
              ? 'Only Workspaces with unique names are shown.'
              : undefined
          }
        />
        {target ? <p className="wrap-anywhere">{target.label}</p> : null}
        <Button
          variant="secondary"
          isDisabled={!target || busy}
          onPress={() => {
            setConfirmation('');
            recovery.mutate({ workspaceId });
          }}
        >
          Load recovery state
        </Button>
      </Card>
      {recovery.isError ? (
        <InlineAlert
          message={
            recovery.error instanceof ApiCallError && recovery.error.status === 409
              ? 'Workspace access changed. Load the current state and choose again.'
              : recovery.variables.request
                ? "We couldn't confirm the change. Load the current recovery state before choosing again."
                : "Couldn't inspect Workspace access. Load the recovery state again."
          }
          onRetry={() => selectWorkspace(workspaceId)}
        />
      ) : null}
      {recovery.isPending ? (
        <p role="status" className="text-sm text-fg-muted">
          {recovery.variables.request ? 'Recovering access…' : 'Loading recovery state…'}
        </p>
      ) : null}
      {summary ? (
        <Card className="flex flex-col gap-3">
          <h2 className="text-sm font-bold text-fg-strong">Recovery state</h2>
          {recovery.variables?.request ? <p role="status">Workspace access updated.</p> : null}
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
          description="Transferring ownership replaces the current owner with you. Type the exact Workspace name to confirm."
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
