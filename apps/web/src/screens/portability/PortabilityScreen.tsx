import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Link } from 'react-aria-components';
import { ChangeStatus } from '../../app/ChangeStatus';
import { useConnection, useCoreClient } from '../../app/core-client';
import { currentList, type Output, useSentChanges } from '../../app/sent-change';
import {
  Button,
  Card,
  Dialog,
  DialogFooter,
  EmptyState,
  Eyebrow,
  InlineAlert,
  ListRow,
  Modal,
  Page,
  PageHeader,
  Skeleton,
  StatusLight,
  TextField,
} from '../../primitives';
import { useVault, type VaultReferenceRow } from '../settings/data';
import { useRecipient } from '../settings/setting-forms';
import { parseWorkspaceFreezeRefusal, WorkspaceFreezeRefusalPanel } from '../workspace-freeze';
import {
  encodeVaultMaterial,
  exportWorkspace,
  exportWorkspaceError,
  isPortabilityProjectKind,
  portabilityVaultStatusLabel,
  rebindHome,
  rebindReference,
  rebindWorkspaceVaultError,
  useCurrentWorkspaceId,
  useWorkspaces,
  workspaceExportArchiveHref,
} from './data';

/** Administrator export and selected-Workspace vault rebind after migration. */
export function PortabilityScreen() {
  const workspaces = useWorkspaces();
  const currentId = useCurrentWorkspaceId();
  const { checking, failed } = useConnection();
  const disconnected = failed;
  const workspace = workspaces.data?.find((item) => item.id === currentId) ?? null;
  const project =
    !workspaces.isError && workspace && isPortabilityProjectKind(workspace.kind) ? workspace : null;
  const stale = checking || disconnected || Boolean(workspaces.isError && workspaces.data);

  return (
    <Page>
      {workspaces.isLoading && workspaces.data === undefined ? null : (
        <PortabilityHeader stale={stale} />
      )}
      {workspaces.isLoading && workspaces.data === undefined ? (
        <Skeleton lines={4} />
      ) : workspaces.isError ? (
        <InlineAlert
          message="Couldn't load workspaces."
          onRetry={() => void workspaces.refetch()}
        />
      ) : project ? (
        <AdministratorExport
          key={`export:${project.id}`}
          workspaceId={project.id}
          disconnected={disconnected}
        />
      ) : (
        <EmptyState
          icon="folder"
          title="No project workspace selected"
          hint="Select or create a project workspace to export under administrator authority or rebind Vault references."
        />
      )}
      {project ? (
        <ProjectVault
          key={`vault:${project.id}`}
          workspaceId={project.id}
          disconnected={disconnected}
        />
      ) : null}
    </Page>
  );
}

/** Selected project-Workspace administrator export. */
function AdministratorExport({
  workspaceId,
  disconnected,
}: {
  workspaceId: string;
  disconnected: boolean;
}) {
  const changes = useSentChanges(useCoreClient());
  const form = changes.forms.bind(
    exportWorkspace,
    workspaceId,
    { revision: null, values: {} },
    useQueryClient()
  );
  const recipient = useRecipient(workspaceId);
  const [exportSummary, setExportSummary] = useState<Output<'workspace.export'>>();
  const [refusal, setRefusal] = useState<ReturnType<typeof parseWorkspaceFreezeRefusal>>(null);
  const writeBlocked = disconnected || !form.send;
  function start() {
    if (writeBlocked) return;
    setExportSummary(undefined);
    setRefusal(null);
    void form.send?.(undefined, {
      signal: recipient(),
      confirmed: (result) => setExportSummary(result),
      refused: (error) => setRefusal(parseWorkspaceFreezeRefusal(error)),
    });
  }
  return (
    <section className="flex flex-col gap-3" aria-label="Export">
      <Eyebrow>Administrator export</Eyebrow>
      <ChangeStatus
        changes={changes}
        state={form.state}
        refused={
          refusal ? (
            <WorkspaceFreezeRefusalPanel refusal={refusal} onRetry={start} />
          ) : (
            form.state && <InlineAlert message={exportWorkspaceError(form.state)} />
          )
        }
      />
      <div>
        <Button isDisabled={writeBlocked} onPress={start}>
          Export workspace
        </Button>
      </div>
      {exportSummary ? (
        <Card>
          <p className="text-sm font-bold text-fg-strong">{exportSummary.exportId}</p>
          <p className="text-sm text-fg">
            {exportSummary.fileCount} {exportSummary.fileCount === 1 ? 'file' : 'files'}
          </p>
          <div className="pt-2">
            <Link
              aria-label="Download archive (opens in a new tab)"
              className="text-sm font-bold text-accent underline outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus data-disabled:cursor-not-allowed data-disabled:text-disabled-fg data-disabled:no-underline"
              href={workspaceExportArchiveHref(workspaceId, exportSummary.exportId)}
              isDisabled={writeBlocked}
              rel="noopener noreferrer"
              target="_blank"
            >
              Download archive
            </Link>
          </div>
        </Card>
      ) : null}
    </section>
  );
}

/** Selected-Workspace Vault rebind with current-read admission and ephemeral secret material. */
function ProjectVault({
  workspaceId,
  disconnected,
}: {
  workspaceId: string;
  disconnected: boolean;
}) {
  const vault = useVault(workspaceId);
  const cache = useQueryClient();
  const changes = useSentChanges(useCoreClient());
  const recipient = useRecipient(workspaceId);
  const [created, setCreated] = useState<string>();
  function bind(referenceId: string) {
    return changes.forms.bind(
      rebindReference,
      { workspaceId, referenceId },
      { revision: null, values: {} },
      cache
    );
  }
  const [vaultMaterial, setVaultMaterial] = useState('');
  const [review, setReview] = useState<VaultReferenceRow | 'changed' | null>(null);

  useEffect(() => {
    if (vault.isError) {
      setReview(null);
      setVaultMaterial('');
    }
  }, [vault.isError]);

  if (!vault.isFetchedAfterMount && !vault.isError) {
    return <Skeleton lines={8} />;
  }

  const references = vault.isSuccess ? (vault.data?.references ?? []) : [];
  const unbound = references.filter((item) => item.status === 'unbound');
  const writeBlocked = disconnected || !vault.isSuccess || vault.fetchStatus !== 'idle';
  const target = review && review !== 'changed' ? review : null;
  if (
    target &&
    !unbound.some(
      (r) =>
        r.referenceId === target.referenceId &&
        r.currentVersion === target.currentVersion &&
        r.secretKind === target.secretKind
    )
  ) {
    setReview(vault.isSuccess ? 'changed' : null);
    setVaultMaterial('');
  }
  function submitRebind(referenceId: string) {
    const form = bind(referenceId);
    if (
      writeBlocked ||
      !form.send ||
      !vaultMaterial ||
      !unbound.some((r) => r.referenceId === referenceId)
    )
      return;
    setCreated(undefined);
    setVaultMaterial('');
    void form
      .send(encodeVaultMaterial(vaultMaterial), {
        signal: recipient(),
        confirmed: (r) => setCreated(r.referenceId),
      })
      .then((answer) => {
        if (answer && answer.phase !== 'confirmed')
          void rebindReference.refresh(cache, { workspaceId, referenceId }).catch(() => {});
      });
  }
  const outcomes = changes.read().filter((s) => s.home === rebindHome(workspaceId));
  const unboundHint = 'Unbound references that you can use to create a new item will appear here.';

  return (
    <section className="flex flex-col gap-3" aria-label="Vault references">
      <Eyebrow>Vault references</Eyebrow>
      {vault.isError && !outcomes.some((s) => changes.forms.retryRead(s)) ? (
        <InlineAlert
          message="Couldn't load vault references."
          onRetry={() => void vault.refetch()}
        />
      ) : null}
      {outcomes.map((state) => (
        <ChangeStatus
          key={state.requestId}
          changes={changes}
          state={state}
          refresh={vault.refetch}
          current={
            state.code === 'vault_storage_unavailable'
              ? 'Vault storage is unavailable.'
              : state.looked && vault.isSuccess && currentList
          }
          refused={<InlineAlert message={rebindWorkspaceVaultError(state.code)} />}
        />
      ))}
      {vault.isSuccess && vault.fetchStatus === 'idle' && references.length === 0 ? (
        <EmptyState icon="key" title="No vault references" hint={unboundHint} />
      ) : null}
      {references.map((reference) => (
        <Card key={reference.referenceId} className="py-0">
          <ListRow>
            <div className="min-w-0 flex-1">
              <p className="text-sm text-fg">{reference.secretKind}</p>
              <p className="text-xs text-fg-muted">{reference.referenceId}</p>
              {created === reference.referenceId ? (
                <p role="status" className="text-xs text-fg-muted">
                  New item created
                </p>
              ) : null}
            </div>
            <StatusLight tone={reference.status === 'active' ? 'positive' : 'notice'}>
              {portabilityVaultStatusLabel(reference.status)}
            </StatusLight>
            {reference.status === 'unbound' ? (
              <Button
                size="sm"
                isDisabled={writeBlocked || !bind(reference.referenceId).send}
                aria-label={`Rebind ${reference.secretKind} ${reference.referenceId}`}
                onPress={() => setReview(reference)}
              >
                Rebind
              </Button>
            ) : null}
          </ListRow>
        </Card>
      ))}
      <Modal
        isOpen={review !== null}
        onOpenChange={(open) => {
          if (!open) {
            setReview(null);
            setVaultMaterial('');
          }
        }}
      >
        <Dialog title={target ? `Confirm rebind ${target.secretKind}` : 'Rebind Vault reference'}>
          {target ? (
            <p>
              Create a new item from {target.referenceId}. The original stays unbound. The new item
              inherits no grants.
            </p>
          ) : (
            <p role="alert">
              The Vault reference changed or is unavailable. Review it again before rebinding.
            </p>
          )}
          <DialogFooter>
            <Button slot="close" variant="secondary">
              Cancel
            </Button>
            {target && (
              <Button
                slot="close"
                isDisabled={writeBlocked || !vaultMaterial || !bind(target.referenceId).send}
                onPress={() => submitRebind(target.referenceId)}
              >
                Confirm
              </Button>
            )}
          </DialogFooter>
        </Dialog>
      </Modal>
      {unbound.length > 0 ? (
        <TextField
          label="Vault material"
          type="password"
          value={vaultMaterial}
          onChange={setVaultMaterial}
          isDisabled={writeBlocked}
        />
      ) : null}
    </section>
  );
}

/** Renders the Portability header and disconnected or refetch stale evidence. */
function PortabilityHeader({ stale = false }: { stale?: boolean }) {
  return (
    <PageHeader
      eyebrow="Administration"
      title="Portability"
      subtitle="Export a Workspace under administrator authority, download the portable archive, and create new Vault items from unbound references."
      actions={stale ? <StatusLight tone="notice">Status may be stale</StatusLight> : null}
    />
  );
}
