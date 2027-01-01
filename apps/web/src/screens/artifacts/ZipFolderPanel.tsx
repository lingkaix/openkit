import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { ChangeStatus } from '../../app/ChangeStatus';
import { useCoreClient } from '../../app/core-client';
import { held, useChangeResult, useSentChanges } from '../../app/sent-change';
import { ActionButton, Button, InlineAlert, StatusLight } from '../../primitives';
import { type ArtifactFolderInput, extractFolder, useArtifactFolder } from './data';

/** Explicit bounded ZIP inspection; original download remains on the Artifact surface. Remount with the exact source identity to discard prior pages and mutation state. */
export function ZipFolderPanel(props: { source: ArtifactFolderInput; disabled: boolean }) {
  const [offset, setOffset] = useState(0);
  const folder = useArtifactFolder(props.source, offset);
  const changes = useSentChanges(useCoreClient());
  const form = changes.forms.bind(
    extractFolder,
    props.source,
    { revision: null, values: {} },
    useQueryClient()
  );
  const state = form.state;
  const unavailable = state?.phase === 'confirmed' && state.reference === 'unavailable';
  useChangeResult(changes, form.key, 'artifact.folder-extract', () => {
    setOffset(0);
    if (offset === 0) void folder.refetch();
  });
  const extractFailed = state?.phase === 'refused' || unavailable;
  const ready =
    !held(state) &&
    !extractFailed &&
    folder.isSuccess &&
    !folder.isFetching &&
    folder.data.status === 'ready'
      ? folder.data
      : null;
  const pending = held(state) || folder.isFetching;
  return (
    <section className="flex flex-col gap-3" aria-label="ZIP folder snapshot">
      <p className="text-sm text-fg-muted">
        Keep this ZIP as a file, or explicitly extract a read-only folder snapshot. Nested ZIP files
        stay as files. The original stays unchanged.
      </p>
      {pending ? (
        <StatusLight tone="notice">
          {held(state) ? 'Extracting folder snapshot' : 'Checking folder snapshot'}
        </StatusLight>
      ) : null}
      {folder.isError ? (
        <InlineAlert
          message="Folder status is unavailable. Check the original download."
          onRetry={() => void folder.refetch()}
        />
      ) : null}
      <ChangeStatus
        changes={changes}
        state={state}
        refresh={() => folder.refetch()}
        current={
          state?.looked &&
          folder.isSuccess && (
            <p>Folder status: {folder.data.status === 'ready' ? 'Ready' : 'Unavailable'}.</p>
          )
        }
        refused={false}
      />
      {extractFailed && !held(state) ? (
        <InlineAlert
          message={
            state?.phase === 'refused'
              ? 'Folder extraction is unconfirmed. Check the original download before retrying.'
              : 'Folder extraction did not complete. The original file is retained. Retry uses the same original.'
          }
        />
      ) : null}
      <Button
        variant="secondary"
        size="sm"
        isDisabled={props.disabled || pending || folder.isError}
        onPress={() => {
          void form.send?.();
        }}
      >
        {ready
          ? 'Recheck folder snapshot'
          : extractFailed
            ? 'Retry folder extraction'
            : 'Extract ZIP as folder'}
      </Button>
      {ready && !held(state) ? (
        <>
          <p className="text-sm text-fg-muted">
            Folder snapshot ready: {ready.fileCount.toLocaleString()} files,{' '}
            {ready.directoryCount.toLocaleString()} directories,{' '}
            {ready.expandedBytes.toLocaleString()} expanded bytes.
          </p>
          <ul className="text-sm text-fg">
            {ready.entries.map((entry) => (
              <li key={entry.relativePath} className="break-all">
                {entry.relativePath} · {entry.byteLength.toLocaleString()} bytes
              </li>
            ))}
          </ul>
          <div className="flex gap-2">
            {offset > 0 ? (
              <ActionButton size="sm" isQuiet onPress={() => setOffset(Math.max(0, offset - 100))}>
                Previous files
              </ActionButton>
            ) : null}
            {ready.nextOffset !== null ? (
              <ActionButton size="sm" isQuiet onPress={() => setOffset(ready.nextOffset!)}>
                Next files
              </ActionButton>
            ) : null}
          </div>
        </>
      ) : null}
    </section>
  );
}
