import {
  type DataRootBackupCreateResponse,
  DataRootBackupVerifyRequestSchema,
} from '@openkit/app-api-schemas';
import { ApiCallError } from '@openkit/core-client';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { ChangeStatus } from '../../app/ChangeStatus';
import { defineForm } from '../../app/change-form';
import { useConnection, useCoreClient } from '../../app/core-client';
import { held, useSentChanges } from '../../app/sent-change';
import {
  Button,
  Card,
  EmptyState,
  InlineAlert,
  Page,
  PageHeader,
  TextField,
} from '../../primitives';
import { useRecipient } from './setting-forms';

/** Allowlisted deployment backup metadata; inventory paths and extension payloads stay out of the cache. */
function backupSummary(response: DataRootBackupCreateResponse) {
  return {
    backupId: response.backupId,
    mode: response.manifest.backupMode,
    consistency: response.manifest.consistency,
    startedAt: response.manifest.backupStartedAt,
    completedAt: response.manifest.backupCompletedAt,
    fileCount: response.fileCount,
    totalBytes: response.totalBytes,
    checkedFiles: response.checkedFiles.length,
  };
}

const createBackup = defineForm<null, Record<never, never>, null>()({
  id: 'backup.create',
  operation: 'backup.create',
  labels: {},
  words: 'the backup was created',
  identity: () => [],
  things: () => [['deployment-backup']],
  input: () => ({}),
  answerIsRead: true as const,
  refresh: async () => {},
});

/** Create and verify deployment backups; server authority is checked on each operation. */
export function DataRootBackupScreen() {
  const client = useCoreClient();
  const { failed: disconnected } = useConnection();
  const [knownBackupId, setKnownBackupId] = useState('');
  const changes = useSentChanges(client);
  const form = changes.forms.bind(
    createBackup,
    null,
    { revision: null, values: {} },
    useQueryClient()
  );
  const { key, state } = form;
  const recipient = useRecipient(client);
  const [created, setCreated] = useState<ReturnType<typeof backupSummary>>();
  const backup = useMutation({
    mutationFn: async (backupId: string) => {
      try {
        return backupSummary(await client.operations['backup.verify']({ backupId }));
      } catch (error) {
        throw safeBackupError(error);
      }
    },
    retry: false,
    onSuccess: (summary) => setKnownBackupId(summary.backupId),
  });
  const denied =
    (backup.error instanceof ApiCallError && [401, 403].includes(backup.error.status)) ||
    (state?.phase === 'refused' && (state.status === 401 || state.status === 403));
  const backupId = knownBackupId.trim();
  const validId = DataRootBackupVerifyRequestSchema.safeParse({ backupId }).success;
  const summary = created ?? backup.data;
  const actionsPaused = backup.isPending || disconnected || state?.phase === 'sending';

  return (
    <Page>
      <PageHeader
        eyebrow="Administration"
        title="Create and verify backups"
        subtitle="Create a deployment data-root backup or verify a known backup ID."
      />
      {denied ? (
        <EmptyState
          icon="key"
          title="Access denied"
          hint="Deployment backup requires derived server-admin authority on the signed-in session."
          action={
            <Button
              variant="secondary"
              onPress={() => {
                backup.reset();
                changes.dismiss(key);
                setCreated(undefined);
                setKnownBackupId('');
              }}
            >
              Retry
            </Button>
          }
        />
      ) : (
        <>
          <Card className="flex flex-col gap-4">
            <ChangeStatus changes={changes} state={state} />
            {backup.isError ? (
              <InlineAlert message="Backup request failed." onRetry={() => backup.reset()} />
            ) : null}
            <Button
              isDisabled={actionsPaused || held(state)}
              onPress={() => {
                backup.reset();
                setCreated(undefined);
                void form.send?.(undefined, {
                  signal: recipient(),
                  confirmed: (result) => {
                    setCreated(backupSummary(result));
                    setKnownBackupId(result.backupId);
                  },
                });
              }}
            >
              Create backup
            </Button>
            <TextField
              label="Backup ID"
              description="Use the ID returned by creation or enter a known backup ID."
              value={knownBackupId}
              onChange={setKnownBackupId}
              isDisabled={backup.isPending || state?.phase === 'sending'}
            />
            <Button
              variant="secondary"
              isDisabled={!validId || actionsPaused}
              onPress={() => {
                setCreated(undefined);
                backup.mutate(backupId);
              }}
            >
              Verify backup
            </Button>
          </Card>
          {backup.isPending || state?.phase === 'sending' ? (
            <p role="status" className="text-sm text-fg-muted">
              {state?.phase === 'sending' ? 'Creating backup…' : 'Verifying backup…'}
            </p>
          ) : null}
          {summary ? (
            <Card className="flex flex-col gap-3">
              <h2 className="text-sm font-bold text-fg-strong">
                {created ? 'Backup created' : 'Backup verified'}
              </h2>
              <dl className="grid grid-cols-2 gap-2 text-sm text-fg">
                <dt>Backup ID</dt>
                <dd>{summary.backupId}</dd>
                <dt>Mode</dt>
                <dd>{summary.mode}</dd>
                <dt>Consistency</dt>
                <dd>{summary.consistency}</dd>
                <dt>Started at</dt>
                <dd>{summary.startedAt}</dd>
                <dt>Completed at</dt>
                <dd>{summary.completedAt}</dd>
                <dt>File count</dt>
                <dd>{summary.fileCount}</dd>
                <dt>Total bytes</dt>
                <dd>{summary.totalBytes}</dd>
                <dt>Checked files</dt>
                <dd>{summary.checkedFiles}</dd>
              </dl>
            </Card>
          ) : null}
        </>
      )}
    </Page>
  );
}

/** Keep private server messages and details out of both query and mutation caches. */
function safeBackupError(error: unknown): Error {
  if (error instanceof ApiCallError && (error.status === 401 || error.status === 403)) {
    return new ApiCallError(error.status, 'Administrator access required.');
  }
  return new Error('Backup request failed.');
}
