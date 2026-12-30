import type { OperationInput, OperationOutput } from '@openkit/app-api-schemas';
import { ApiCallError } from '@openkit/core-client';
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { useCoreClient } from '../../app/core-client';
import { Button, Card, InlineAlert, TextField } from '../../primitives';
import {
  useWorkspaceAcceptsChanges,
  type WorkspaceChangeStateProjection,
  type WorkspaceKnownLifecycleCommandState,
} from '../chat/data';

type RepositorySupply = NonNullable<OperationOutput<'workspace.read'>['repositorySupply']>;

/** Edits the one Workspace repository using the loaded catalog revision. */
export function WorkspaceRepositoryCard({
  workspaceId,
  directWorkspace,
  knownCommandState,
  repository,
  disconnected,
  refresh,
}: {
  workspaceId: string;
  directWorkspace?: WorkspaceChangeStateProjection | null;
  knownCommandState?: WorkspaceKnownLifecycleCommandState | null;
  repository: RepositorySupply;
  disconnected: boolean;
  refresh: () => Promise<unknown>;
}) {
  const client = useCoreClient();
  const acceptsChanges = useWorkspaceAcceptsChanges(
    workspaceId,
    directWorkspace,
    knownCommandState
  );
  const [urlDraft, setUrlDraft] = useState('');
  const [branch, setBranch] = useState('');
  const url = repository.state === 'configured' ? repository.url : urlDraft.trim();
  const mutation = useMutation({
    mutationFn: (input: OperationInput<'workspace.repository-supply'>) =>
      client.operations['workspace.repository-supply'](input),
    retry: false,
    onSettled: () => refresh(),
  });

  const disabled = disconnected || !acceptsChanges || mutation.isPending;
  return (
    <section className="flex flex-col gap-3" aria-labelledby="settings-repository">
      <h2
        id="settings-repository"
        className="text-eyebrow font-bold tracking-eyebrow text-fg-muted"
      >
        Repository
      </h2>
      <Card className="flex flex-col gap-3">
        {repository.state === 'unavailable' ? (
          <p className="text-sm text-fg-muted">
            This workspace’s source configuration requires an operator.
          </p>
        ) : (
          <>
            <TextField
              label="Repository URL"
              value={repository.state === 'configured' ? url : urlDraft}
              onChange={setUrlDraft}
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
              onChange={setBranch}
              isDisabled={disabled}
              description="Refresh uses the branch you enter now. Blank means the default branch."
            />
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
            {mutation.isError && <InlineAlert message={repositorySupplyError(mutation.error)} />}
            <div className="flex justify-end">
              <Button
                size="sm"
                isDisabled={disabled || !url}
                onPress={() => {
                  if (disabled || !url) return;
                  mutation.mutate({
                    workspaceId,
                    expectedReadSet: repository.readSet,
                    url,
                    ...(branch.trim() ? { branch: branch.trim() } : {}),
                  });
                }}
              >
                {mutation.isPending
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
function repositorySupplyError(error: unknown): string {
  if (error instanceof ApiCallError) {
    switch (error.code) {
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
  }
  return 'Could not confirm the repository change. Check the current settings before trying again.';
}
