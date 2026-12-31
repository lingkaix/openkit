import type {
  InboundCredentialRecord,
  NanoHostTransportTokenRecord,
} from '@openkit/app-api-schemas';
import { ApiCallError } from '@openkit/core-client';
import type { OpenKitAccessTokenScope } from '@openkit/protocol/retained';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useConnection, useCoreClient } from '../../app/core-client';
import { operationFailureMessage } from '../../app/operation-failure';
import {
  ActionButton,
  Button,
  Card,
  Dialog,
  DialogFooter,
  EmptyState,
  InlineAlert,
  ListRow,
  Modal,
  Page,
  PageHeader,
  Picker,
  RadioGroup,
  Skeleton,
  Switch,
  TextField,
} from '../../primitives';
import {
  accountAdmissionKey,
  credentialsKey as QUERY_KEY,
  useAccountAdmission,
  useAccountCredentials,
  useAccountIdentity,
} from '../account/session';
import { tokenWorkspaceChoices } from '../account/token-workspaces';
import { AccountLookup, type NamedAccount } from './AccountLookup';
import { LongList, matchesLoadedRow } from './LongList';

function localTime(at: string) {
  return new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'long' });
}

function scopeLabel(scope: OpenKitAccessTokenScope) {
  switch (scope) {
    case 'workspace':
      return 'Read and write';
    case 'workspace-readonly':
      return 'Read only';
    case 'user':
      return 'Follow my Workspace access';
    case 'server-admin':
      return 'Server administration';
  }
}

type Token = Extract<InboundCredentialRecord, { kind: 'access-token' }>;
type Selection =
  | { kind: 'rotate' | 'revoke'; item: Token }
  | { kind: 'delegation'; item: Token; enabled: boolean }
  | {
      kind: 'create';
      owner?: NamedAccount;
      scope: OpenKitAccessTokenScope;
      workspaceIds: string[];
      expiresAt: string;
      forMcpClient: boolean;
    };
type Issued = { token: string; expiresAt: string; cutoff?: string | null };
type ExtensionKey = Extract<InboundCredentialRecord, { kind: 'extension-key' }>;
/** What happened to the key that this person last tried to end. */
type KeyResult = { userId: string; name: string; isEnded: boolean };

/** The end of the identifier tells keys with the same name apart. */
const keyName = ({ name, id }: ExtensionKey, all: readonly InboundCredentialRecord[]) =>
  all.some((item) => item.kind === 'extension-key' && item.name === name && item.id !== id)
    ? `${name}, ID ${id.slice(-8)}`
    : name;

function FollowingAccess({ other = false }: { other?: boolean }) {
  if (other)
    return (
      <p>
        This client follows the owner’s current and future Workspace access. It can create
        Workspaces and accept the owner’s invitations. It cannot administer the server, change the
        owner’s identity or answer human decisions.
      </p>
    );
  return (
    <p>
      This client follows your current and future Workspace permissions as memberships change. It
      can create Workspaces and accept your invitations. It cannot administer the server, change
      your identity or answer human decisions.
    </p>
  );
}

function OperationsPreset() {
  return (
    <>
      <p>
        The operations agent can manage supply, create, rotate and revoke Vault secrets, grant
        supply access, invite Workspace members and issue non-administrator credentials.
      </p>
      <p>
        It cannot issue administrator credentials, change account identities or answer human
        decisions or approvals. Ordinary administration outside these reserved actions remains
        available without this grant.
      </p>
    </>
  );
}

function CopyOnce({ issued, onClose }: { issued: Issued; onClose: () => void }) {
  const [reveal, setReveal] = useState(false);
  const [copy, setCopy] = useState<'busy' | 'done' | 'failed'>();
  async function copyValue() {
    setCopy('busy');
    try {
      await navigator.clipboard.writeText(issued.token);
      setCopy('done');
    } catch {
      setCopy('failed');
    }
  }
  return (
    <Modal
      isOpen
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <Dialog title="Copy this token now">
        <p>
          Store this token securely. Once you close this window, you cannot view the value again.
        </p>
        <p>Expires {localTime(issued.expiresAt)}.</p>
        {issued.cutoff ? (
          <p>The previous token stops working at {localTime(issued.cutoff)}.</p>
        ) : null}
        <Switch isSelected={reveal} onChange={setReveal}>
          Reveal token
        </Switch>
        {reveal ? (
          <TextField label="Issued token" value={issued.token} autoComplete="off" isReadOnly />
        ) : null}
        {copy === 'done' ? <p role="status">Copied to clipboard.</p> : null}
        {copy === 'failed' ? (
          <InlineAlert message="Couldn't copy the token. Reveal it and copy it manually." />
        ) : null}
        <DialogFooter>
          <Button variant="secondary" isDisabled={copy === 'busy'} onPress={() => void copyValue()}>
            Copy
          </Button>
          <Button slot="close">Done</Button>
        </DialogFooter>
      </Dialog>
    </Modal>
  );
}

/** Keep credentials out of mutation data and variables, including when inventory refreshes. */
export function AccessTokensScreen() {
  const { inventory, current } = useAccountCredentials(true);
  const identity = useAccountIdentity();
  const caller = identity.isSuccess && !identity.isFetching ? identity.data : undefined;
  // The list can lose the key, or fail to load, just after the attempt. The result stays here.
  const [keyResult, setKeyResult] = useState<KeyResult>();
  const shownResult = keyResult?.userId === identity.data?.userId ? keyResult : undefined;
  return (
    <Page>
      <PageHeader
        eyebrow="Account"
        title="Credentials"
        subtitle="Manage access for clients and other connections."
      />
      {shownResult?.isEnded === true ? (
        <p role="status" className="break-words">
          Key ended: {shownResult.name}.
        </p>
      ) : null}
      {shownResult?.isEnded === false ? (
        <InlineAlert
          message={`Couldn't confirm that this key was ended: ${shownResult.name}. Its program may still use it. Try again.`}
        />
      ) : null}
      {inventory.isError ? (
        isAccessDenied(inventory.error) ? (
          <EmptyState
            icon="key"
            title="Access denied"
            hint="Your credentials couldn't be read. Check the current account and retry."
            action={
              <Button variant="secondary" onPress={() => void inventory.refetch()}>
                Retry
              </Button>
            }
          />
        ) : (
          <InlineAlert
            message="Couldn't load access tokens."
            onRetry={() => void inventory.refetch()}
          />
        )
      ) : inventory.data ? (
        <Credentials
          key={caller?.userId}
          caller={caller}
          tokens={inventory.data.items.filter((item) => item.kind === 'access-token')}
          other={inventory.data.items.filter(
            (item) => item.kind !== 'auth-session' && item.kind !== 'access-token'
          )}
          isIncomplete={inventory.data.extensionKeysUnavailable === true}
          onKeyResult={setKeyResult}
          admin={inventory.data.canManageServerCredentials}
          canDelegate={current?.canManageOperationsDelegation === true}
          blocked={!current}
        />
      ) : (
        <Skeleton lines={4} />
      )}
    </Page>
  );
}

function Credentials({
  caller,
  tokens: inventoryTokens,
  other,
  isIncomplete,
  onKeyResult,
  admin,
  canDelegate,
  blocked,
}: {
  caller: ReturnType<typeof useAccountIdentity>['data'];
  tokens: Token[];
  other: Exclude<InboundCredentialRecord, { kind: 'auth-session' | 'access-token' }>[];
  isIncomplete: boolean;
  onKeyResult: (result: KeyResult) => void;
  admin: boolean;
  canDelegate: boolean;
  blocked: boolean;
}) {
  const client = useCoreClient();
  const cache = useQueryClient();
  const admission = useAccountAdmission({ enabled: false });
  const connection = useConnection();
  const [issued, setIssued] = useState<Issued>();
  const [selection, select] = useState<Selection>();
  const [grace, setGrace] = useState(false);
  const [creating, setCreating] = useState(false);
  const [lookupOwner, setLookupOwner] = useState(false);
  const [owner, setOwner] = useState<NamedAccount | null>(null);
  const selectedOwner = admin && lookupOwner ? owner?.userId : caller?.userId;
  const tokens = inventoryTokens.filter(
    (item) => !!caller && item.record.ownerUserId === selectedOwner
  );
  const ownerLabel = admin && lookupOwner ? owner?.name : caller?.name || 'Your account';
  const [reviewId, setReviewId] = useState<string | null>(null);
  const choices = tokenWorkspaceChoices(
    admission.data?.items.map(({ workspace }) => workspace) ?? []
  );
  const refresh = async () => {
    await Promise.all([
      cache.invalidateQueries({ queryKey: QUERY_KEY, exact: true }),
      cache.invalidateQueries({ queryKey: ['settings', 'my-admin-tokens'] }),
    ]);
  };
  const write = useMutation({
    retry: false,
    mutationFn: async (action: Selection) => {
      try {
        if (action.kind === 'delegation') {
          const result = await client.operations['token.set-delegation']({
            tokenId: action.item.id,
            enabled: action.enabled,
          });
          if (result.enabled !== action.enabled || result.tokenId !== action.item.id)
            throw new Error('Unexpected delegation result.');
          return;
        }
        if (action.kind === 'revoke') {
          await client.operations['credential.revoke']({
            kind: 'access-token',
            id: action.item.id,
          });
          return;
        }
        if (action.kind === 'create') {
          const { scope, forMcpClient, expiresAt, workspaceIds } = action;
          const result = await client.operations['token.create']({
            scope,
            ...(action.owner ? { ownerUserId: action.owner.userId } : {}),
            forMcpClient,
            expiresAt,
            workspaceIds,
          });
          setIssued({ token: result.token, expiresAt: result.record.expiresAt });
        } else {
          const result = await client.operations['token.rotate']({
            tokenId: action.item.id,
            graceSeconds: grace ? 86400 : 0,
          });
          setIssued({
            token: result.token,
            expiresAt: result.record.expiresAt,
            cutoff: result.rotatedRecord.rotatedGraceExpiresAt,
          });
        }
      } catch (error) {
        if (error instanceof ApiCallError && error.status === 401)
          void cache.invalidateQueries({ queryKey: accountAdmissionKey, exact: true });
        throw new Error(
          operationFailureMessage(
            error,
            isAccessDenied(error)
              ? 'Access denied. Check the current account before trying again.'
              : 'OpenKit refused the change. Check the token and its access.',
            "We couldn't confirm the change. Check the updated list before replacing a token."
          )
        );
      }
    },
    onSuccess: () => setCreating(false),
    onSettled: refresh,
  });
  // A key can be ended only after the person is verified, so the result has its person.
  const reportKey = (item: InboundCredentialRecord, isEnded: boolean) => {
    if (caller && item.kind === 'extension-key')
      onKeyResult({ userId: caller.userId, name: keyName(item, other), isEnded });
  };
  const revoke = useMutation({
    retry: false,
    mutationFn: async ({ kind, id }: InboundCredentialRecord) => {
      try {
        return await client.operations['credential.revoke']({ kind, id });
      } catch (error) {
        if (error instanceof ApiCallError && error.status === 401)
          void cache.invalidateQueries({ queryKey: accountAdmissionKey, exact: true });
        throw new Error("Couldn't confirm the change.");
      }
    },
    onSuccess: (_result, item) => {
      setReviewId(null);
      reportKey(item, true);
    },
    onError: (_error, item) => reportKey(item, false),
    onSettled: refresh,
  });
  const busy = blocked || connection.failed || write.isPending || revoke.isPending;
  const canCreate = admin && !!caller && admission.isSuccess && !admission.isFetching;
  function scopeText(scope: OpenKitAccessTokenScope, ids: readonly string[]) {
    const targets = ids.map(
      (id) => choices.find((w) => w.id === id)?.label ?? 'Workspace name unavailable'
    );
    return [scopeLabel(scope), ...targets].join(' · ');
  }
  function title(item: Token) {
    return [
      item.integrationId ? `Integration · ${item.record.tokenId}` : 'Client',
      localTime(item.record.issuedAt),
      item.record.scope === 'user' && item.record.ownerUserId !== caller?.userId
        ? 'Follow the owner’s Workspace access'
        : scopeText(item.record.scope, item.record.workspaceIds),
    ].join(' · ');
  }
  const occurrences = new Map<string, number>();
  for (const item of tokens) {
    const label = title(item);
    occurrences.set(label, (occurrences.get(label) ?? 0) + 1);
  }
  function mayDelegate(item: Token, enabled: boolean) {
    const state = item.operationsDelegation;
    return (
      canDelegate &&
      item.record.ownerUserId === caller?.userId &&
      item.record.scope === 'server-admin' &&
      !!state &&
      (enabled ? !state.enabled && state.canGrant : state.enabled && state.canRevoke)
    );
  }
  const selected =
    selection &&
    !busy &&
    (selection.kind === 'create'
      ? canCreate &&
        (!lookupOwner || (!!owner && selection.owner === owner)) &&
        selection.workspaceIds.every((id) => choices.some((choice) => choice.id === id))
      : tokens.includes(selection.item) &&
        occurrences.get(title(selection.item)) === 1 &&
        (selection.kind !== 'rotate' || admin) &&
        (selection.kind !== 'delegation' || mayDelegate(selection.item, selection.enabled)))
      ? selection
      : undefined;
  if (selection && !selected) select(undefined);
  return (
    <>
      {issued ? <CopyOnce issued={issued} onClose={() => setIssued(undefined)} /> : null}
      {selected ? (
        <Modal
          isOpen
          onOpenChange={(open) => {
            if (!open) select(undefined);
          }}
        >
          <Dialog
            title={
              selected.kind === 'delegation'
                ? selected.enabled
                  ? 'Grant operations access?'
                  : 'Withdraw operations access?'
                : selected.kind === 'create'
                  ? 'Create token?'
                  : selected.kind === 'rotate'
                    ? 'Rotate token?'
                    : 'Revoke token?'
            }
          >
            {selected.kind === 'create' ? (
              <>
                <p>
                  {selected.owner?.name || caller?.name || 'Your account'} ·{' '}
                  {selected.forMcpClient ? 'MCP client' : 'Ordinary client'}
                </p>
                <p>
                  {selected.owner && selected.scope === 'user'
                    ? 'Follow the owner’s Workspace access'
                    : scopeText(selected.scope, selected.workspaceIds)}
                </p>
                {selected.scope === 'user' ? <FollowingAccess other={!!selected.owner} /> : null}
                {selected.scope === 'server-admin' ? (
                  <p>
                    This grants deployment administration. Administrator tokens cannot be used with
                    MCP.
                  </p>
                ) : null}
                <p>Expires {localTime(selected.expiresAt)}</p>
              </>
            ) : (
              <>
                <p className="break-all">
                  {ownerLabel} · {title(selected.item)}
                </p>
                {selected.kind === 'delegation' ? (
                  <>
                    <p>
                      {selected.enabled
                        ? 'Grant this preset to the operations agent using this existing administrator credential.'
                        : 'Remove this preset from the existing credential. This does not revoke the credential itself.'}
                    </p>
                    <OperationsPreset />
                  </>
                ) : selected.kind === 'rotate' ? (
                  <>
                    <p>
                      Update the client to use the replacement. By default the old token stops
                      working immediately.
                    </p>
                    <Switch isSelected={grace} onChange={setGrace}>
                      Allow up to 24 hours of overlap
                    </Switch>
                  </>
                ) : (
                  <p>
                    Clients using this token, its predecessors or its replacements will lose access.
                    This cannot be undone.
                  </p>
                )}
              </>
            )}
            <DialogFooter>
              <Button slot="close" variant="secondary">
                Cancel
              </Button>
              <Button
                variant={selected.kind === 'revoke' ? 'negative' : 'accent'}
                isDisabled={
                  busy ||
                  (selected.kind === 'create' && Date.parse(selected.expiresAt) <= Date.now())
                }
                onPress={() => {
                  select(undefined);
                  write.mutate(selected);
                }}
              >
                {selected.kind === 'delegation'
                  ? selected.enabled
                    ? 'Confirm grant'
                    : 'Confirm withdrawal'
                  : selected.kind === 'create'
                    ? 'Confirm creation'
                    : selected.kind === 'rotate'
                      ? 'Confirm rotation'
                      : 'Confirm revocation'}
              </Button>
            </DialogFooter>
          </Dialog>
        </Modal>
      ) : null}
      {admin && caller ? (
        <div className="flex flex-col items-start gap-2">
          {' '}
          <Switch
            isSelected={lookupOwner}
            isDisabled={busy}
            onChange={(value) => {
              setLookupOwner(value);
              setOwner(null);
            }}
          >
            Choose another owner
          </Switch>
          {lookupOwner ? <AccountLookup disabled={busy} onChange={setOwner} /> : null}
        </div>
      ) : null}
      {canCreate ? (
        creating ? (
          <CreateToken
            choices={choices}
            other={lookupOwner}
            owner={owner}
            onCancel={() => setCreating(false)}
            onReview={select}
            blocked={busy}
          />
        ) : (
          <Button size="lg" isDisabled={busy} onPress={() => setCreating(true)}>
            Create token
          </Button>
        )
      ) : null}
      {write.isPending ? <p role="status">Updating access…</p> : null}
      {write.isError ? <InlineAlert message={write.error.message} /> : null}
      {write.isSuccess && write.variables.kind === 'revoke' ? (
        <p role="status">Token revoked.</p>
      ) : null}
      {write.isSuccess && write.variables.kind === 'delegation' ? (
        <p role="status">
          {write.variables.enabled ? 'Operations access granted.' : 'Operations access withdrawn.'}{' '}
          Recorded in Audit.
        </p>
      ) : null}
      {selectedOwner && tokens.length === 0 ? <p>No access tokens.</p> : null}
      {tokens.map((item) => {
        const record = item.record;
        const owned = caller?.userId === record.ownerUserId;
        const distinguishable = occurrences.get(title(item)) === 1;
        const active = record.status === 'active' && Date.parse(record.expiresAt) > Date.now();
        return (
          <Card key={item.id} className="flex min-w-0 flex-col gap-2 [overflow-wrap:anywhere]">
            <h3 className="font-bold">{title(item)}</h3>
            <p>
              {ownerLabel} · {record.status}
            </p>
            <p>Expires {localTime(record.expiresAt)}</p>
            {record.scope === 'user' ? <FollowingAccess other={!owned} /> : null}
            {canDelegate && owned && item.operationsDelegation ? (
              <div className="flex flex-col items-start gap-2">
                <h4 className="font-bold">Administrator CLI</h4>
                <p>
                  {item.operationsDelegation.enabled
                    ? 'Operations access granted'
                    : 'Operations access off'}
                </p>
                {mayDelegate(item, !item.operationsDelegation.enabled) ? (
                  <Button
                    variant="secondary"
                    isDisabled={busy || !distinguishable}
                    onPress={() =>
                      select({
                        kind: 'delegation',
                        enabled: !item.operationsDelegation?.enabled,
                        item,
                      })
                    }
                  >
                    {item.operationsDelegation.enabled
                      ? 'Withdraw operations access'
                      : 'Grant operations access'}
                  </Button>
                ) : null}
              </div>
            ) : null}
            {record.lastUsedAt ? <p>Last used {localTime(record.lastUsedAt)}</p> : null}
            {record.rotatedGraceExpiresAt ? (
              <p>Overlap ends {localTime(record.rotatedGraceExpiresAt)}</p>
            ) : null}
            {!distinguishable ? <p>These tokens cannot be distinguished safely.</p> : null}
            <div className="flex flex-wrap gap-2">
              {admin && active ? (
                <Button
                  variant="secondary"
                  isDisabled={busy || !distinguishable}
                  onPress={() => {
                    setGrace(false);
                    select({ kind: 'rotate', item });
                  }}
                >
                  Rotate
                </Button>
              ) : null}
              {record.status !== 'revoked' && (owned || admin) ? (
                <Button
                  variant="secondary"
                  isDisabled={busy || !distinguishable}
                  onPress={() => select({ kind: 'revoke', item })}
                >
                  Revoke
                </Button>
              ) : null}
            </div>
          </Card>
        );
      })}
      {(other.length > 0 || isIncomplete) && !(admin && lookupOwner) ? (
        <section className="flex flex-col gap-3" aria-label="Other connections">
          <h2 className="font-heading text-lg font-bold">Other connections</h2>
          {revoke.isSuccess && revoke.variables.kind !== 'extension-key' ? (
            <p role="status">
              {revoke.data.status === 'ending' ? 'Connection is ending.' : 'Connection revoked.'}
            </p>
          ) : null}
          {isIncomplete ? (
            <InlineAlert message="The keys of external programs can't be read now, so they are missing here. Everything else is complete." />
          ) : null}
          <LongList
            summary={() => <p>Review running work, host connections and program keys.</p>}
            records={(filter) =>
              other
                .filter((item) =>
                  matchesLoadedRow(filter, {
                    outcome: credentialStatus(item),
                    title: item.kind === 'extension-key' ? keyName(item, other) : item.kind,
                    at: credentialTime(item),
                  })
                )
                .map((item) => {
                  const reviewing = reviewId === item.id;
                  const review = () => setReviewId(reviewing ? null : item.id);
                  const failed = revoke.isError && revoke.variables.id === item.id;
                  if (item.kind === 'nanohost-transport')
                    return (
                      <NanoHostTokenRow
                        key={item.id}
                        item={item.record}
                        reviewing={reviewing}
                        busy={busy || !admin}
                        failed={failed}
                        onReview={review}
                        onRevoke={() => revoke.mutate(item)}
                      />
                    );
                  if (item.kind === 'extension-key')
                    return (
                      <ExtensionKeyRow
                        key={item.id}
                        name={keyName(item, other)}
                        lastUsedAt={item.lastUsedAt}
                        reviewing={reviewing}
                        busy={busy || !caller}
                        onReview={review}
                        onRevoke={() => revoke.mutate(item)}
                      />
                    );
                  const unique =
                    other.filter(
                      (candidate) =>
                        candidate.kind === 'worker-run' &&
                        localTime(candidate.issuedAt) === localTime(item.issuedAt)
                    ).length === 1;
                  return (
                    <ListRow key={item.id} className="flex-wrap">
                      <div className="min-w-0 flex-1">
                        <p className="font-bold">Worker run</p>
                        <p>
                          Started {localTime(item.issuedAt)} · {credentialStatus(item)}
                        </p>
                        <p>Ending this run interrupts the current work. Cleanup may take time.</p>
                        {!unique ? (
                          <p>These connections cannot be distinguished by start time.</p>
                        ) : null}
                        {failed ? (
                          <InlineAlert message="Couldn't confirm the change. Check the connection before trying again." />
                        ) : null}
                      </div>
                      <Button
                        variant="secondary"
                        isDisabled={busy || !unique || item.status === 'closing'}
                        onPress={() => revoke.mutate(item)}
                      >
                        End run
                      </Button>
                    </ListRow>
                  );
                })
            }
          />
        </section>
      ) : null}
    </>
  );
}

function CreateToken({
  choices,
  other,
  owner,
  blocked,
  onCancel,
  onReview,
}: {
  choices: { id: string; label: string }[];
  other: boolean;
  owner: NamedAccount | null;
  blocked: boolean;
  onCancel: () => void;
  onReview: (selection: Selection) => void;
}) {
  const [client, setClient] = useState('ordinary');
  const [scope, setScope] = useState<OpenKitAccessTokenScope>('workspace-readonly');
  const [selected, setSelected] = useState<string[]>([]);
  const [days, setDays] = useState('30');
  const [start] = useState(Date.now);
  const expiresAt = new Date(start + Number(days) * 86400000).toISOString();
  const admin = scope === 'server-admin';
  const targets = choices.filter((w) => selected.includes(w.id));
  const valid =
    scope === 'user' ||
    (admin ? client === 'ordinary' : targets.length > 0 && targets.length === selected.length);
  return (
    <Card className="flex flex-col gap-3">
      <h2 className="font-heading text-lg font-bold">Create token</h2>
      {other ? (
        <p>
          Choose Workspaces the verified owner can access. Core checks their membership before
          issuing a token.
        </p>
      ) : null}
      <RadioGroup
        label="Client"
        value={client}
        onChange={(value) => {
          setClient(value);
          if (value === 'mcp' && admin) setScope('workspace-readonly');
        }}
        items={[
          { id: 'ordinary', label: 'Ordinary client' },
          { id: 'mcp', label: 'Model Context Protocol (MCP) client' },
        ]}
      />
      <p>Choosing MCP identifies the client and adds no permissions.</p>
      <RadioGroup
        label="Access"
        value={scope}
        onChange={(value) => setScope(value as OpenKitAccessTokenScope)}
        items={[
          { id: 'workspace-readonly', label: 'Selected Workspaces · Read only' },
          { id: 'workspace', label: 'Selected Workspaces · Read and write' },
          {
            id: 'user',
            label: other ? 'Follow the owner’s Workspace access' : 'Follow my Workspace access',
          },
          ...(client === 'ordinary' ? [{ id: 'server-admin', label: 'Server administrator' }] : []),
        ]}
      />
      {scope === 'user' ? (
        <FollowingAccess other={other} />
      ) : admin ? (
        <p>Administrator access is separate from Workspace access. MCP will refuse this token.</p>
      ) : (
        <div className="flex flex-col gap-2">
          <p className="font-bold">Selected Workspaces</p>
          {choices.length === 0 ? <p>No Workspaces with distinct names are available.</p> : null}
          {choices.map(({ id, label }) => (
            <Switch
              key={id}
              isSelected={selected.includes(id)}
              onChange={(checked) =>
                setSelected(checked ? [...selected, id] : selected.filter((key) => key !== id))
              }
            >
              {label}
            </Switch>
          ))}
        </div>
      )}
      <Picker
        label="Expires in"
        items={[1, 7, 30, 90].map((value) => ({
          id: String(value),
          label: value === 1 ? '1 day' : `${value} days`,
        }))}
        value={days}
        onChange={(value) => setDays(String(value))}
      />
      <p>Expires {localTime(expiresAt)}</p>
      <div className="flex flex-wrap gap-2">
        <Button variant="secondary" onPress={onCancel}>
          Cancel
        </Button>
        <Button
          isDisabled={blocked || !valid || (other && !owner)}
          onPress={() =>
            onReview({
              kind: 'create',
              ...(other && owner ? { owner } : {}),
              scope,
              workspaceIds: admin || scope === 'user' ? [] : selected,
              forMcpClient: client === 'mcp',
              expiresAt,
            })
          }
        >
          Review access
        </Button>
      </div>
    </Card>
  );
}
function NanoHostTokenRow({
  item,
  reviewing,
  busy,
  failed,
  onReview,
  onRevoke,
}: {
  item: NanoHostTransportTokenRecord;
  reviewing: boolean;
  busy: boolean;
  failed: boolean;
  onReview: () => void;
  onRevoke: () => void;
}) {
  const revoked = item.status === 'revoked';
  return (
    <ListRow className="flex-wrap">
      <div className="min-w-0 flex-1 basis-full sm:basis-auto">
        <p className="truncate text-sm font-bold text-fg-strong">{item.tokenId}</p>
        <p className="text-xs text-fg-muted">
          {item.scope} · {item.status} · host {item.ownerNanoHostIdentityId}
        </p>
      </div>
      {failed ? (
        <div className="basis-full">
          <InlineAlert message="Couldn't revoke the NanoHost transport token." />
        </div>
      ) : null}
      <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row">
        <Button size="sm" variant="secondary" isDisabled={busy || revoked} onPress={onReview}>
          {reviewing ? 'Keep transport token' : 'Review revoke'}
        </Button>
        {reviewing ? (
          <ActionButton size="sm" isQuiet isDisabled={busy || revoked} onPress={onRevoke}>
            Revoke transport token
          </ActionButton>
        ) : null}
      </div>
    </ListRow>
  );
}

/** A key that lets a person's own program reach OpenKit. */
function ExtensionKeyRow({
  name,
  lastUsedAt,
  reviewing,
  busy,
  onReview,
  onRevoke,
}: {
  name: string;
  lastUsedAt: string | null;
  reviewing: boolean;
  busy: boolean;
  onReview: () => void;
  onRevoke: () => void;
}) {
  return (
    <ListRow className="flex-wrap">
      <div className="min-w-0 flex-1 basis-full sm:basis-auto">
        <p className="break-words text-sm font-bold text-fg-strong">Program key · {name}</p>
        <p className="text-xs text-fg-muted">
          {lastUsedAt
            ? `Last used ${localTime(lastUsedAt)}`
            : 'Not used since the server or the connection last changed'}
        </p>
        {reviewing ? (
          <p className="break-words">
            End this key: {name}? Its program stops at once. The connection stays and waits for a
            new key.
          </p>
        ) : null}
      </div>
      <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row">
        <Button
          size="sm"
          variant="secondary"
          isDisabled={busy}
          onPress={onReview}
          aria-label={`${reviewing ? 'Keep key' : 'Review ending'}: ${name}`}
        >
          {reviewing ? 'Keep key' : 'Review ending'}
        </Button>
        {reviewing ? (
          <ActionButton
            size="sm"
            isQuiet
            isDisabled={busy}
            onPress={onRevoke}
            aria-label={`End key: ${name}`}
          >
            End key
          </ActionButton>
        ) : null}
      </div>
    </ListRow>
  );
}

function isAccessDenied(error: unknown): boolean {
  return error instanceof ApiCallError && (error.status === 401 || error.status === 403);
}

/** Reads the shared row vocabulary without exposing any credential material. */
function credentialStatus(item: InboundCredentialRecord): string {
  return 'record' in item ? item.record.status : 'status' in item ? item.status : 'active';
}

/** The time by which the common list filters. A program key has no time of issue. */
function credentialTime(item: InboundCredentialRecord): string | undefined {
  if (item.kind === 'extension-key') return item.lastUsedAt ?? undefined;
  return 'record' in item ? item.record.issuedAt : item.issuedAt;
}
