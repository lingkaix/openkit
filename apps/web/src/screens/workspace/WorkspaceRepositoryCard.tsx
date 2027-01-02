import type { OperationOutput } from '@openkit/app-api-schemas';
import { useQueryClient } from '@tanstack/react-query';
import { ChangeStatus } from '../../app/ChangeStatus';
import { defineForm } from '../../app/change-form';
import { useCoreClient } from '../../app/core-client';
import { DraftConflictNotice } from '../../app/DraftConflictNotice';
import { held, useSentChanges } from '../../app/sent-change';
import { Button, Card, InlineAlert, TextField } from '../../primitives';
import {
  useWorkspaceAcceptsChanges,
  type WorkspaceChangeStateProjection,
  type WorkspaceKnownLifecycleCommandState,
} from '../chat/data';
import { settingsKeys } from '../settings/data';
import { compareFields } from '../settings/setting-forms';

type RepositorySupply = NonNullable<OperationOutput<'workspace.read'>['repositorySupply']>;

const supply = defineForm<
  string,
  { url: string; branch: string },
  Exclude<RepositorySupply, { state: 'unavailable' }>['readSet']
>()({
  result: (id) => settingsKeys.workspace(id),
  id: 'workspace.repository-supply',
  operation: 'workspace.repository-supply',
  labels: { url: 'Repository URL', branch: 'Branch' },
  identity: (w) => [w],
  things: (w) => [['workspace.repository', w]],
  overwrites: true,
  words: 'the Workspace repository was saved',
  input: (workspaceId, { url, branch }, base) => ({
    workspaceId,
    expectedReadSet: base.revision,
    url: url.trim(),
    ...(branch.trim() ? { branch: branch.trim() } : {}),
  }),
});

/** Edits the one Workspace repository using the loaded catalog revision. */
export function WorkspaceRepositoryCard({
  workspaceId,
  directWorkspace,
  knownCommandState,
  repository,
  disconnected,
}: {
  workspaceId: string;
  directWorkspace?: WorkspaceChangeStateProjection | null;
  knownCommandState?: WorkspaceKnownLifecycleCommandState | null;
  repository: RepositorySupply;
  disconnected: boolean;
  refresh: () => Promise<unknown>;
}) {
  const changes = useSentChanges(useCoreClient());
  const current =
    repository.state === 'configured'
      ? { url: repository.url, branch: repository.branch ?? '' }
      : { url: '', branch: '' };
  const form = changes.forms.bind(
    supply,
    workspaceId,
    repository.state === 'unavailable'
      ? undefined
      : { revision: repository.readSet, values: current },
    useQueryClient()
  );
  const { url, branch } = form.values;
  const changedUrl = repository.state === 'configured' && url?.trim() !== repository.url;
  const acceptsChanges = useWorkspaceAcceptsChanges(
    workspaceId,
    directWorkspace,
    knownCommandState
  );
  const disabled = disconnected || !acceptsChanges || form.locked;
  return (
    <section
      data-held={held(form.state)}
      className="flex flex-col gap-3"
      aria-labelledby="settings-repository"
    >
      <h2
        id="settings-repository"
        className="text-eyebrow font-bold tracking-eyebrow text-fg-muted"
      >
        Repository
      </h2>
      <Card className="flex flex-col gap-3">
        <ChangeStatus
          state={form.state}
          changes={changes}
          refused={<InlineAlert message={repositorySupplyError(form.state?.code)} />}
          current={
            form.state?.looked &&
            (repository.state === 'configured'
              ? 'Repository configured.'
              : repository.state === 'empty'
                ? 'No repository configured.'
                : undefined)
          }
        />
        {repository.state === 'unavailable' ? (
          <p className="text-sm text-fg-muted">
            This workspace’s source configuration requires an operator.
          </p>
        ) : (
          <>
            <TextField
              label="Repository URL"
              value={url}
              onChange={(url) => form.edit({ url })}
              isReadOnly={repository.state === 'configured'}
              isDisabled={disabled}
              placeholder="https://github.com/owner/project"
              description={
                repository.state === 'empty' ? 'Use a public GitHub repository.' : undefined
              }
            />
            <TextField
              label="Branch"
              value={branch}
              onChange={(branch) => form.edit({ branch })}
              isDisabled={disabled}
              description="Refresh uses the branch you enter now. Blank means the default branch."
            />
            {repository.state === 'configured' && (
              <p className="break-words text-sm text-fg-muted">
                {repository.branch
                  ? `Saved branch: ${repository.branch}`
                  : 'No branch is recorded.'}
              </p>
            )}
            {repository.state === 'configured' && (
              <p role="status" className="text-sm text-fg-muted">
                {repository.active
                  ? 'Repository attached.'
                  : 'Saved. Ask an operator to inspect activation before using the new pin.'}
              </p>
            )}
            {repository.state === 'configured' && (
              <p className="text-xs text-fg-muted">
                If Policy blocks repository access, ask an operator to remove the attachment in
                Settings → Configuration and reload configuration.
              </p>
            )}
            <DraftConflictNotice
              form={form}
              label="Review repository"
              {...compareFields(form.written, supply.labels, current, form.values)}
            />
            {changedUrl && form.phase === 'ready' && (
              <div>
                <p>
                  This Workspace now has a different repository. Discard your draft to refresh it.
                </p>
                <Button variant="secondary" onPress={form.discard}>
                  Discard draft
                </Button>
              </div>
            )}
            <div className="flex justify-end">
              <Button
                size="sm"
                isDisabled={disabled || !form.send || changedUrl || !url?.trim()}
                onPress={() => void form.send?.()}
              >
                {form.state?.phase === 'sending'
                  ? 'Saving repository…'
                  : repository.state === 'configured'
                    ? 'Refresh repository'
                    : 'Attach repository'}
              </Button>
            </div>
          </>
        )}
      </Card>
    </section>
  );
}

/** Reports only bounded product outcomes, without projecting Git output. */
function repositorySupplyError(code?: string): string {
  switch (code) {
    case 'workspace_repository_invalid':
      return 'Enter a public GitHub repository URL and a branch name.';
    case 'workspace_repository_ref_unavailable':
      return 'The public repository or branch was unavailable.';
    case 'config_revision_conflict':
    case 'config_file_exists':
      return 'The repository configuration changed. Review the current settings before saving.';
    case 'config_file_saved_audit_unknown':
      return 'The repository was saved. Ask an operator to check its audit before applying it.';
    case 'workspace_repository_policy_blocked':
      return 'Repository access is blocked by Policy. Ask an operator to check source Policy and the generic Worker’s Git read grant.';
    case 'workspace_repository_unavailable':
      return 'This workspace’s source configuration requires an operator.';
    case 'workspace_access_denied':
      return 'You no longer have access to change this workspace.';
  }
  return 'The repository change was refused. Check the current settings before trying again.';
}
