import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Checkbox, CheckboxGroup } from 'react-aria-components';
import { useSearchParams } from 'react-router-dom';
import { ChangeStatus, DialogHolds } from '../../app/ChangeStatus';
import { useConnection, useCoreClient } from '../../app/core-client';
import { BlockedBy } from '../../app/DraftConflictNotice';
import { useSentChanges } from '../../app/sent-change';
import {
  ActionButton,
  Button,
  Card,
  Dialog,
  DialogFooter,
  DiffView,
  DisclosureButton,
  EmptyState,
  Eyebrow,
  InlineAlert,
  Modal,
  RadioGroup,
  Skeleton,
  TextField,
} from '../../primitives';
import { useWorkspaces } from '../chat/data';
import { knowledgeActionErrorMessage, restoreNotebook, workspaceKeys } from './data';
import { NotebookPageEditor } from './NotebookPageEditor';

/** Workspace-keyed local choices cannot carry another Workspace's selected history or command. */
export function NotebookHistoryPanel({ workspaceId }: { workspaceId: string | null }) {
  const [params] = useSearchParams();
  const linked = params.get('workspace');
  const workspaces = useWorkspaces();
  const admitted = linked
    ? workspaces.data?.some((workspace) => workspace.id === linked)
      ? linked
      : null
    : workspaceId;
  if (linked && admitted == null) return null;
  return admitted ? <NotebookHistory key={admitted} workspaceId={admitted} /> : null;
}

/** Published history and exact restore preview remain server-owned Query projections. */
function NotebookHistory({ workspaceId }: { workspaceId: string }) {
  const client = useCoreClient();
  const connection = useConnection();
  const [searchParams] = useSearchParams();
  const addressedRevision = searchParams.get('revision');
  const [open, setOpen] = useState(Boolean(addressedRevision));
  const [editingPath, setEditingPath] = useState<string | null>(null);
  const [editMessage, setEditMessage] = useState<string | null>(null);
  const [cursor, setCursor] = useState<string | null>(addressedRevision);
  const [fromRevision, setFromRevision] = useState<string | null>(null);
  const [forRestore, setForRestore] = useState(false);
  const [previewPageIds, setPreviewPageIds] = useState<string[] | null>(null);
  const history = useQuery({
    queryKey: [...workspaceKeys.knowledge(workspaceId), 'history', cursor],
    queryFn: () =>
      client.operations['knowledge.notebook.history']({
        workspaceId,
        ...(cursor ? { revision: cursor } : {}),
      }),
    enabled: open,
    retry: false,
    refetchOnMount: 'always',
  });
  const baseRevision = history.isSuccess ? history.data.notebookRevision : null;
  const diff = useQuery({
    queryKey: [
      ...workspaceKeys.knowledge(workspaceId),
      'diff',
      baseRevision,
      fromRevision,
      forRestore,
      forRestore ? previewPageIds : null,
    ],
    queryFn: () =>
      client.operations['knowledge.notebook.diff']({
        workspaceId,
        baseRevision: baseRevision!,
        fromRevision: fromRevision!,
        ...(forRestore ? { forRestore: true as const, pageIds: previewPageIds! } : {}),
      }),
    enabled: open && Boolean(baseRevision && fromRevision),
    retry: false,
    refetchOnMount: 'always',
  });
  // A refreshed denial must also hide bytes cached by the independent diff query.
  const preview =
    history.isSuccess &&
    !history.isFetching &&
    history.data.revisions.some(
      (revision) => revision.revision === fromRevision && revision.availability === 'available'
    ) &&
    diff.isSuccess &&
    !diff.isFetching &&
    diff.data.baseRevision === baseRevision &&
    diff.data.fromRevision === fromRevision &&
    diff.data.forRestore === forRestore
      ? diff.data
      : null;
  useEffect(() => {
    if (!preview) setEditingPath(null);
  }, [preview]);
  const changes = preview?.changes ?? [];
  const owner = useSentChanges(client);
  const cache = useQueryClient();
  const form = owner.forms.bind(
    restoreNotebook,
    { workspaceId, fromRevision: fromRevision ?? '' },
    preview
      ? {
          revision: preview.baseRevision,
          values: {
            paths: changes.map((c) => c.path),
            summary: 'Restore selected Notebook pages',
            confirmRemoval: false,
          },
        }
      : undefined,
    cache
  );
  const { paths, summary } = form.values;
  const chosen = changes.filter((c) => paths?.includes(c.path));
  const removal = chosen.some((c) => c.after === null);
  const blocked = connection.checking || connection.failed || editingPath !== null;
  const ready =
    !!form.send &&
    !blocked &&
    forRestore &&
    !!preview &&
    !preview.truncated &&
    chosen.length > 0 &&
    chosen.length === paths.length &&
    !!summary.trim() &&
    new TextEncoder().encode(summary).length <= 4096;
  const sent = form.state?.context as
    | { fromRevision: string; paths: string[]; summary: string; confirmRemoval: boolean }
    | undefined;

  function refreshHistory() {
    setEditingPath(null);
    return Promise.all([
      history.refetch({ throwOnError: true }),
      baseRevision && fromRevision ? diff.refetch({ throwOnError: true }) : undefined,
    ]);
  }

  return (
    <section className="flex flex-col gap-3">
      <DisclosureButton isExpanded={open} onPress={() => setOpen(!open)}>
        Notebook history
      </DisclosureButton>
      {open ? (
        <Card>
          <div className="flex flex-col gap-4">
            <Eyebrow>Published Notebook history</Eyebrow>
            <p className="text-sm text-fg-muted">
              Restore adds a new revision and keeps intervening history. Source access is checked
              again before publication.
            </p>
            {history.isPending || history.isFetching ? (
              <Skeleton lines={3} />
            ) : history.isError ? (
              <InlineAlert
                message={knowledgeActionErrorMessage(
                  history.error,
                  "Couldn't read Notebook history."
                )}
                onRetry={() => void refreshHistory().catch(() => {})}
              />
            ) : history.isSuccess ? (
              <>
                <RadioGroup
                  aria-label="Notebook revisions"
                  value={fromRevision ?? ''}
                  isDisabled={blocked}
                  onChange={(value) => {
                    setEditingPath(null);
                    setEditMessage(null);
                    setFromRevision(value);

                    setForRestore(false);
                  }}
                  items={history.data.revisions
                    .filter((revision) => revision.availability === 'available')
                    .map((revision) => ({
                      id: revision.revision,
                      label: revision.summary,
                      content: (
                        <>
                          <p className="font-bold text-fg-strong">{revision.summary}</p>
                          <p className="text-xs text-fg-muted">
                            {revision.producer.kind}: {revision.producer.id}
                          </p>
                          <code className="text-xs text-fg-muted">
                            {revision.revision.slice(0, 12)}
                          </code>
                        </>
                      ),
                    }))}
                />
                {history.data.revisions
                  .filter((revision) => revision.availability === 'unavailable')
                  .map((revision) => (
                    <p key={revision.revision} className="text-sm text-fg-muted">
                      {revision.revision}
                      {revision.parentRevision ? ` ${revision.parentRevision}` : ''} Unavailable
                    </p>
                  ))}
                {history.data.revisions.length === 0 ? (
                  <EmptyState
                    title="No revisions available"
                    hint="Current permissions do not expose any Notebook revisions."
                  />
                ) : null}
                <div className="flex gap-2">
                  {history.data.nextRevision ? (
                    <ActionButton
                      size="sm"
                      isQuiet
                      isDisabled={blocked}
                      onPress={() => {
                        setCursor(history.data.nextRevision);
                        setFromRevision(null);
                      }}
                    >
                      Older revisions
                    </ActionButton>
                  ) : null}
                  {cursor ? (
                    <ActionButton
                      size="sm"
                      isQuiet
                      isDisabled={blocked}
                      onPress={() => {
                        setCursor(null);
                        setFromRevision(null);
                      }}
                    >
                      Newest revisions
                    </ActionButton>
                  ) : null}
                  <ActionButton
                    size="sm"
                    isQuiet
                    isDisabled={
                      connection.checking || connection.failed || form.state?.phase === 'sending'
                    }
                    onPress={() => void refreshHistory().catch(() => {})}
                  >
                    Refresh history
                  </ActionButton>
                </div>
              </>
            ) : null}
            {forRestore ? (
              <ActionButton
                size="sm"
                isQuiet
                isDisabled={blocked}
                onPress={() => {
                  setForRestore(false);
                  setPreviewPageIds(null);
                }}
              >
                View historical diff
              </ActionButton>
            ) : null}
            {fromRevision && (diff.isPending || diff.isFetching) ? <Skeleton lines={3} /> : null}
            {fromRevision && diff.isError ? (
              <InlineAlert
                message={knowledgeActionErrorMessage(
                  diff.error,
                  "Couldn't read the complete restore preview."
                )}
                onRetry={() => void diff.refetch()}
              />
            ) : null}
            {preview ? (
              <>
                <p className="text-sm text-fg-muted">
                  Current {preview.baseRevision.slice(0, 12)}. Historical{' '}
                  {preview.fromRevision.slice(0, 12)}.
                  {forRestore
                    ? ' Content-bound acceptance is cleared on changed pages in the restore preview.'
                    : ''}
                </p>
                {changes.length === 0 ? (
                  <p className="text-sm text-fg-muted">No page changes to restore.</p>
                ) : (
                  <>
                    {preview.truncated ? (
                      <p role="status" className="text-sm text-fg-muted">
                        This diff is truncated. Select fewer pages to request a complete restore
                        preview.
                      </p>
                    ) : null}
                    {!forRestore ? (
                      <Button
                        size="sm"
                        variant="secondary"
                        isDisabled={blocked || !form.editable || chosen.length === 0}
                        onPress={() => {
                          form.edit({ paths: chosen.map((c) => c.path), confirmRemoval: false });
                          setPreviewPageIds(chosen.map((change) => change.path.slice(0, -3)));
                          setForRestore(true);
                        }}
                      >
                        Prepare restore
                      </Button>
                    ) : null}
                    <CheckboxGroup
                      aria-label="Pages to restore"
                      value={paths}
                      isDisabled={blocked || !form.editable}
                      onChange={(paths) => form.edit({ paths, confirmRemoval: false })}
                      className="flex flex-col gap-2"
                    >
                      {changes.map((change) => (
                        <Checkbox
                          key={change.path}
                          value={change.path}
                          className="flex cursor-pointer items-center gap-2 rounded-ok border border-border px-3 py-2 text-sm text-fg outline-none data-[selected]:border-accent data-[focus-visible]:outline-2 data-[focus-visible]:outline-solid data-[focus-visible]:outline-offset-2 data-[focus-visible]:outline-focus"
                        >
                          {({ isSelected }) => (
                            <>
                              <span aria-hidden="true">{isSelected ? '✓' : '○'}</span>
                              <span>
                                {change.path}
                                {change.after === null ? ' (remove)' : ''}
                              </span>
                            </>
                          )}
                        </Checkbox>
                      ))}
                    </CheckboxGroup>
                    {!forRestore && !preview.truncated
                      ? changes
                          .filter(
                            (change) =>
                              change.before !== null &&
                              new TextEncoder().encode(change.before).length <= 2 * 1024 * 1024
                          )
                          .map((change) => (
                            <Button
                              key={change.path}
                              size="sm"
                              variant="secondary"
                              isDisabled={blocked}
                              onPress={() => {
                                setEditingPath(change.path);
                                setEditMessage(null);
                              }}
                            >
                              Edit current {change.path}
                            </Button>
                          ))
                      : null}
                    {!forRestore && !preview.truncated
                      ? changes
                          .filter((change) => change.path === editingPath && change.before !== null)
                          .map((change) => (
                            <NotebookPageEditor
                              key={`${workspaceId}:${preview.baseRevision}:${change.path}`}
                              workspaceId={workspaceId}
                              baseRevision={preview.baseRevision}
                              path={change.path}
                              content={change.before!}
                              onClose={() => setEditingPath(null)}
                              onInspect={() => {
                                setFromRevision(null);
                                void refreshHistory().catch(() => {});
                              }}
                              onDenied={() => {
                                setEditingPath(null);
                                setFromRevision(null);
                                setEditMessage(
                                  'Page access was denied. Read current history before another edit.'
                                );
                                void history.refetch();
                              }}
                              onPublished={() => {
                                setEditingPath(null);
                                setEditMessage('Page was published in a new revision.');
                              }}
                            />
                          ))
                      : null}
                    {chosen.map((change) => (
                      <DiffView
                        key={change.path}
                        before={change.before ?? '(Page absent)'}
                        after={change.after ?? '(Page removed)'}
                        beforeLabel={`Current ${change.path}`}
                        afterLabel={`${forRestore ? 'Restored' : 'Historical'} ${change.path}`}
                      />
                    ))}
                    {forRestore ? (
                      <>
                        <TextField
                          label="Restore summary"
                          value={summary}
                          onChange={(summary) => form.edit({ summary, confirmRemoval: false })}
                          isDisabled={blocked || !form.editable}
                          maxLength={4096}
                        />
                        <BlockedBy change={form.by} />
                        <Modal
                          key={JSON.stringify([
                            baseRevision,
                            fromRevision,
                            paths,
                            summary,
                            removal,
                          ])}
                          trigger={
                            <Button
                              size="sm"
                              variant="secondary"
                              isDisabled={!ready}
                              onPress={() => form.edit({ confirmRemoval: removal })}
                            >
                              Review restore
                            </Button>
                          }
                        >
                          <Dialog title="Restore Notebook pages">
                            <DialogHolds changes={owner} form={form} />
                            <p>
                              This creates a new revision with the selected page changes shown in
                              the preview.
                            </p>
                            <ul className="list-inside list-disc">
                              {paths.map((path) => (
                                <li key={path}>
                                  {path}
                                  {preview.changes.find((change) => change.path === path)?.after ===
                                  null
                                    ? ' (remove)'
                                    : ''}
                                </li>
                              ))}
                            </ul>
                            <p>{summary}</p>
                            {form.values.confirmRemoval !== removal ? (
                              <p>
                                The Notebook changed. Close this dialog and read the preview again.
                              </p>
                            ) : null}
                            <DialogFooter>
                              <Button slot="close" variant="secondary">
                                Cancel
                              </Button>
                              <Button
                                slot="close"
                                isDisabled={!ready || form.values.confirmRemoval !== removal}
                                onPress={() => {
                                  if (ready && form.values.confirmRemoval === removal)
                                    void form.send?.();
                                }}
                              >
                                Confirm restore
                              </Button>
                            </DialogFooter>
                          </Dialog>
                        </Modal>
                      </>
                    ) : null}
                  </>
                )}
              </>
            ) : null}
            {editMessage ? <p role="status">{editMessage}</p> : null}
            {form.state?.phase === 'sending' && <p role="status">Restoring selected pages…</p>}
            {form.state?.phase === 'confirmed' && !form.dirty && (
              <p role="status">Selected pages were restored in a new revision.</p>
            )}
            <ChangeStatus
              changes={owner}
              state={form.state}
              allowRepeat={!blocked}
              current={
                sent && (
                  <p>
                    From {sent.fromRevision.slice(0, 12)} · {sent.paths.join(', ')} · {sent.summary}
                    {sent.confirmRemoval ? ' (includes removal)' : ''}
                  </p>
                )
              }
            />
          </div>
        </Card>
      ) : null}
    </section>
  );
}
