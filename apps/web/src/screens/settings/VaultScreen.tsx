import { Fragment, type ReactNode, useState } from 'react';
import { useConnection } from '../../app/core-client';
import {
  Button,
  Card,
  EmptyState,
  InlineAlert,
  ListRow,
  Page,
  PageHeader,
  Skeleton,
  StatusLight,
  type StatusTone,
} from '../../primitives';
import {
  useCurrentWorkspaceId,
  useVault,
  useWorkspaces,
  type VaultGrantRow,
  type VaultReferenceRow,
  type VaultUseRow,
} from './data';
import {
  attentionClause,
  attentionSentence,
  isAttention,
  LongList,
  matchesLoadedRow,
  summaryFallbackText,
} from './LongList';
import { PersonalVault, ShowValue } from './PersonalVault';
import { VaultGrantRequestsPanel } from './VaultGrantRequestsPanel';
import {
  useWithdrawalNotice,
  VaultRemainingHoldersBanner,
  VaultWithdrawalDialog,
  type VaultWithdrawalTarget,
  type WatchedVaultHolders,
} from './VaultWithdrawalDialog';

/**
 * Maps a Vault lifecycle value to the fixed status-chip vocabulary.
 *
 * @param value Vault record lifecycle value.
 * @returns Plain label and semantic status tone.
 */
function vaultStatus(value: string): { label: string; tone: StatusTone } {
  switch (value) {
    case 'active':
      return { label: 'Ready', tone: 'positive' };
    case 'succeeded':
      return { label: 'Done', tone: 'positive' };
    case 'unbound':
      return { label: 'Blocked', tone: 'notice' };
    case 'revoked':
    case 'expired':
      return { label: 'Cancelled', tone: 'neutral' };
    case 'denied':
      return { label: 'Rejected', tone: 'negative' };
    case 'failed':
      return { label: 'Failed', tone: 'negative' };
    case 'stale-session':
      return { label: 'Stale session', tone: 'notice' };
  }
  return { label: 'Failed', tone: 'negative' };
}

/** Live Workspace Vault metadata, grant requests, and withdrawal controls. */
export function VaultScreen() {
  const workspaces = useWorkspaces();
  const workspaceId = useCurrentWorkspaceId();
  const vault = useVault(workspaceId);
  const { failed: disconnected } = useConnection();
  const [withdrawTarget, setWithdrawTarget] = useState<VaultWithdrawalTarget | null>(null);
  const notice = useWithdrawalNotice(workspaceId, setWithdrawTarget);
  const [withdrawalStatus, setWithdrawalStatus] = useState<string | null>(null);
  const [watchedHolders, setWatchedHolders] = useState<WatchedVaultHolders | null>(null);

  if (workspaces.isLoading || vault.isLoading) {
    return (
      <Page>
        <Skeleton lines={7} />
      </Page>
    );
  }

  if (workspaces.isError) {
    return (
      <Page>
        <PageHeader
          eyebrow="Workspace"
          title="Vault"
          subtitle="Manage personal secrets and Workspace access."
        />
        <PersonalVault workspaceId={null} />
        <InlineAlert
          message="Couldn't load workspaces."
          onRetry={() => void workspaces.refetch()}
        />
      </Page>
    );
  }

  if (!workspaceId) {
    return (
      <Page>
        <PageHeader
          eyebrow="Workspace"
          title="Vault"
          subtitle="Manage personal secrets and Workspace access."
        />
        <PersonalVault workspaceId={null} />
        <EmptyState
          icon="key"
          title="No workspace selected"
          hint="Select or create a Workspace to view its Vault metadata."
        />
      </Page>
    );
  }

  return (
    <Page>
      <PageHeader
        eyebrow="Workspace"
        title="Vault"
        subtitle="Manage personal secrets and Workspace access."
        actions={disconnected ? <StatusLight tone="notice">Status may be stale</StatusLight> : null}
      />

      <PersonalVault key={`personal-${workspaceId}`} workspaceId={workspaceId} />
      <VaultGrantRequestsPanel
        key={workspaceId}
        workspaceId={workspaceId}
        references={vault.isSuccess && !vault.isFetching ? vault.data.references : []}
      />
      {withdrawalStatus ? <p role="status">{withdrawalStatus}</p> : null}
      <VaultRemainingHoldersBanner workspaceId={workspaceId} watched={watchedHolders} />
      {vault.isError ? (
        <InlineAlert message="Couldn't load Vault records." onRetry={() => void vault.refetch()} />
      ) : vault.data ? (
        <>
          <VaultList
            id="vault-references"
            title="References"
            emptyTitle="No credential references"
            emptyHint="Workspace credential references will appear here when configured."
            rows={vault.data.references.map((reference) => ({
              key: reference.referenceId,
              outcome: reference.status,
              title: reference.referenceId,
              node: (
                <ReferenceRow
                  notice={notice('secret', reference.referenceId)}
                  workspaceId={workspaceId}
                  reference={reference}
                  disabled={disconnected}
                  onWithdraw={() =>
                    setWithdrawTarget({
                      kind: 'secret',
                      id: reference.referenceId,
                      label: `${reference.secretKind} · version ${reference.currentVersion} · ${reference.referenceId}`,
                      secretKind: reference.secretKind,
                      status: reference.status,
                    })
                  }
                />
              ),
            }))}
          />

          <VaultList
            id="vault-grants"
            title="Grants"
            emptyTitle="No active or historical grants"
            emptyHint="Governed credential-use grants will appear here."
            rows={vault.data.grants.map((grant) => ({
              key: grant.grantId,
              outcome: grant.status,
              title: grant.subjectSummary ?? grant.grantId,
              node: (
                <GrantRow
                  notice={notice('grant', grant.grantId)}
                  grant={grant}
                  disabled={disconnected}
                  onWithdraw={
                    grant.status === 'active'
                      ? () =>
                          setWithdrawTarget({
                            kind: 'grant',
                            id: grant.grantId,
                            referenceId: grant.vaultReferenceId,
                            label: `${grant.subjectSummary ?? grant.grantId} · ${grant.vaultReferenceId}`,
                            status: grant.status,
                          })
                      : undefined
                  }
                />
              ),
            }))}
          />

          <VaultList
            id="vault-use"
            title="Recent use"
            emptyTitle="No credential use recorded"
            emptyHint="Redacted credential-use evidence will appear here."
            rows={vault.data.uses.map((use) => ({
              key: use.useId,
              outcome: use.outcome,
              title: use.vaultReferenceId,
              at: use.usedAt,
              node: <UseRow use={use} />,
            }))}
          />
        </>
      ) : null}

      <VaultWithdrawalDialog
        workspaceId={workspaceId}
        inventory={vault.isError ? undefined : vault.data}
        target={withdrawTarget}
        onClose={() => setWithdrawTarget(null)}
        onOrdinaryComplete={(message) => setWithdrawalStatus(message)}
        onWatchedHoldersChange={(watched) => setWatchedHolders(watched)}
        onInventoryChanged={async () => {
          await vault.refetch();
        }}
      />
    </Page>
  );
}

/**
 * Renders a fixed-vocabulary status light for one Vault lifecycle value.
 *
 * @param props Vault lifecycle value to label.
 */
function VaultStatusLight({ value }: { value: string }) {
  const status = vaultStatus(value);
  return <StatusLight tone={status.tone}>{status.label}</StatusLight>;
}

/**
 * Renders one read-only Vault record-family section.
 *
 * @param props Section identity, copy, and projected rows.
 */
function VaultList({
  id,
  title,
  emptyTitle,
  emptyHint,
  isLoading = false,
  isError = false,
  errorMessage,
  onRetry,
  rows,
}: {
  id: string;
  title: string;
  emptyTitle: string;
  emptyHint: string;
  isLoading?: boolean;
  isError?: boolean;
  errorMessage?: string;
  onRetry?: () => void;
  rows: Array<{
    key: string;
    outcome: string;
    title: string;
    at?: string;
    node: ReactNode;
  }>;
}) {
  return (
    <section className="flex flex-col gap-3" aria-labelledby={id}>
      <h2 id={id} className="text-eyebrow font-bold tracking-eyebrow text-fg-muted">
        {title}
      </h2>
      {isLoading ? (
        <Skeleton lines={3} />
      ) : isError ? (
        <InlineAlert message={errorMessage ?? "Couldn't load Vault records."} onRetry={onRetry} />
      ) : rows.length === 0 ? (
        <EmptyState icon="key" title={emptyTitle} hint={emptyHint} />
      ) : (
        <LongList
          summary={(filter) => {
            const matched = rows.filter((row) => matchesLoadedRow(filter, row));
            const lines = matched
              .filter((row) => isAttention(row.outcome))
              .map((row) => (
                <p key={row.key}>
                  {attentionSentence(attentionClause(row.outcome), row.title, row.at)}
                </p>
              ));
            return lines.length > 0 ? lines : <p>{summaryFallbackText(matched.length)}</p>;
          }}
          records={(filter) => (
            <Card className="py-0">
              {rows
                .filter((row) => matchesLoadedRow(filter, row))
                .map((row) => (
                  <Fragment key={row.key}>{row.node}</Fragment>
                ))}
            </Card>
          )}
        />
      )}
    </section>
  );
}

/**
 * Renders one whitelisted Vault reference row.
 *
 * @param props Safe reference metadata.
 */
function ReferenceRow({
  notice,
  workspaceId,
  reference,
  disabled,
  onWithdraw,
}: {
  workspaceId: string;
  notice: React.ReactNode;
  reference: VaultReferenceRow;
  disabled: boolean;
  onWithdraw: () => void;
}) {
  return (
    <ListRow>
      <div className="min-w-0 flex-1">
        <p className="text-sm font-bold text-fg-strong">{reference.referenceId}</p>
        <p className="text-xs text-fg-muted">
          {reference.secretKind} · version {reference.currentVersion}
        </p>
      </div>
      {reference.peopleMaySee && reference.status === 'active' ? (
        <ShowValue
          key={workspaceId}
          workspaceId={workspaceId}
          referenceId={reference.referenceId}
          disabled={disabled}
        />
      ) : null}
      {notice ?? (
        <Button size="sm" variant="secondary" isDisabled={disabled} onPress={onWithdraw}>
          {reference.status === 'revoked' ? 'Check holders / Emergency withdrawal' : 'Withdraw'}
        </Button>
      )}
      <VaultStatusLight value={reference.status} />
    </ListRow>
  );
}

/**
 * Renders one whitelisted Vault grant row.
 *
 * @param props Safe grant metadata.
 */
function GrantRow({
  notice,
  grant,
  disabled,
  onWithdraw,
}: {
  notice: React.ReactNode;
  grant: VaultGrantRow;
  disabled: boolean;
  onWithdraw?: () => void;
}) {
  return (
    <ListRow>
      <div className="min-w-0 flex-1">
        <p className="text-sm font-bold text-fg-strong">{grant.subjectSummary ?? grant.grantId}</p>
        <p className="text-xs text-fg-muted">
          {grant.vaultReferenceId} · {grant.lifetime} · {grant.allowedInjectionPaths.join(', ')}
        </p>
      </div>
      {notice ??
        (onWithdraw ? (
          <Button size="sm" variant="secondary" isDisabled={disabled} onPress={onWithdraw}>
            Withdraw grant
          </Button>
        ) : null)}
      <VaultStatusLight value={grant.status} />
    </ListRow>
  );
}

/**
 * Renders one whitelisted Vault-use evidence row.
 *
 * @param props Safe use-evidence metadata.
 */
function UseRow({ use }: { use: VaultUseRow }) {
  return (
    <ListRow>
      <div className="min-w-0 flex-1">
        <p className="text-sm font-bold text-fg-strong">{use.vaultReferenceId}</p>
        <p className="text-xs text-fg-muted">
          {use.resolvingPath} · {new Date(use.usedAt).toLocaleString()}
        </p>
      </div>
      <VaultStatusLight value={use.outcome} />
    </ListRow>
  );
}
