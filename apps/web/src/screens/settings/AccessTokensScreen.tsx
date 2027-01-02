import type {
  InboundCredentialRecord,
  NanoHostTransportTokenRecord,
} from '@openkit/app-api-schemas';
import { ApiCallError } from '@openkit/core-client';
import type { OpenKitAccessTokenScope } from '@openkit/protocol/retained';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { ChangeStatus, DialogHolds } from '../../app/ChangeStatus';
import { CopyText } from '../../app/CopyText';
import { defineForm } from '../../app/change-form';
import { useConnection, useCoreClient } from '../../app/core-client';
import { type ChangeSnapshot, currentList, held, useSentChanges } from '../../app/sent-change';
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
import { redactSecretShapedText } from './secret-safe';
import { useRecipient } from './setting-forms';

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
      days: string;
      forMcpClient: boolean;
    };
type Issued = { token: string; expiresAt: string; cutoff?: string | null };
type ExtensionKey = Extract<InboundCredentialRecord, { kind: 'extension-key' }>;
/** What happened to the key that this person last tried to end. */
type KeyResult = { userId: string; name: string; requestId: string };
const accessKey = 'credentials';
const recordKey = 'credentials.record';
const refreshCredentials = (cache: ReturnType<typeof useQueryClient>) =>
  Promise.all([cache.invalidateQueries({ queryKey: ['settings', 'my-admin-tokens'] })]);
const access = {
  result: QUERY_KEY,
  related: refreshCredentials,
  home: () => accessKey,
  refusal: 'OpenKit refused the change. Check the token and its access.',
};
const initialToken: TokenDraft = {
  client: 'ordinary',
  scope: 'workspace-readonly',
  selected: [],
  days: '30',
  lookupOwner: false,
  owner: null,
};
const issueToken = defineForm<string, TokenDraft, null>()({
  risk: 'duplicate' as const,
  ...access,
  id: 'token.create',
  operation: 'token.create',

  words: 'the token was created',
  identity: (user) => [user],
  things: (user, v) => [['issue-token', v.owner?.userId ?? user, v.scope]],
  dependsOn: { owner: ['lookupOwner'], scope: ['client'], selected: ['client', 'scope'] } as const,
  labels: {
    client: 'Client',
    scope: 'Scope',
    selected: 'Workspaces',
    days: 'Days',
    lookupOwner: 'Choose another owner',
    owner: 'Account',
  },
  input: (_, v) => {
    if (v.lookupOwner && !v.owner) throw new Error('Review token access.');
    return {
      scope: v.scope,
      ...(v.lookupOwner && v.owner ? { ownerUserId: v.owner.userId } : {}),
      forMcpClient: v.client === 'mcp',
      expiresAt: new Date(Date.now() + Number(v.days) * 86400000).toISOString(),
      workspaceIds: v.scope === 'server-admin' || v.scope === 'user' ? [] : v.selected,
    };
  },
});
const rotateToken = defineForm<string, { grace: boolean }, null>()({
  risk: 'replace' as const,
  ...access,
  id: 'token.rotate',
  operation: 'token.rotate',
  words: 'the token was replaced',
  labels: { grace: 'Allow 24 hours of overlap' },
  identity: (id) => [id],
  things: (id) => [['token', id]],
  input: (tokenId, v) => ({ tokenId, graceSeconds: v.grace ? 86400 : 0 }),
});
const delegateToken = defineForm<
  { tokenId: string; enabled: boolean; label: string },
  Record<never, never>,
  null
>()({
  ...access,
  id: 'token.set-delegation',
  operation: 'token.set-delegation',
  words: ({ label }) => `operations access for ${label} was changed`,
  labels: {},
  identity: (t) => [t.tokenId, String(t.enabled)],
  things: (t) => [[t.enabled ? 'token' : 'withdraw-delegation', t.tokenId]],
  input: ({ tokenId, enabled }) => ({ tokenId, enabled }),
});
type RevokeTarget = { kind: InboundCredentialRecord['kind']; id: string; name?: string | null };
const endCredential = defineForm<RevokeTarget, Record<never, never>, null>()({
  result: QUERY_KEY,
  related: refreshCredentials,
  id: 'credential.revoke',
  operation: 'credential.revoke',
  labels: {},
  identity: (t) => [t.kind, t.id],
  things: (t) => [['credential.revoke', t.kind, t.id]],
  reference: (t) => t.id,
  context: (t) => t.kind,
  home: (t) => (t.kind === 'access-token' ? accessKey : recordKey),
  words: (t) =>
    t.kind === 'access-token'
      ? `the token for ${t.name} was revoked`
      : t.kind === 'extension-key'
        ? `the key ${t.name} was ended`
        : `the connection for ${t.name} was revoked`,
  input: ({ kind, id }) => ({ kind, id }),
});
function credentialChange(changes: ReturnType<typeof useSentChanges>, home: string) {
  return changes.read().findLast((s) => s.home === home);
}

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
        <DialogFooter>
          <CopyText value={issued.token} revealed={reveal} />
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
  const changes = useSentChanges(useCoreClient());
  const recordChange = credentialChange(changes, recordKey);
  const writes = changes.read().filter((s) => s.home === accessKey || s.home === recordKey);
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
      {shownResult &&
      recordChange?.phase === 'confirmed' &&
      shownResult.requestId === recordChange.requestId ? (
        <p role="status" className="break-words">
          Key ended: {shownResult.name}.
        </p>
      ) : null}
      {writes.map((change) => (
        <ChangeStatus
          key={change.id}
          changes={changes}
          state={
            change.home === recordKey && change.phase === 'refused' && inventory.data
              ? undefined
              : change
          }
          current={
            change.context === 'extension-key' ? (
              <p>Its program may still use it.</p>
            ) : change.looked ? (
              currentList
            ) : null
          }
        />
      ))}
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
  const changes = useSentChanges(client);
  const recipient = useRecipient(caller?.userId);
  const create = changes.forms.bind(
    issueToken,
    caller?.userId ?? '',
    { revision: null, values: initialToken },
    cache
  );
  const rotation = changes.forms.bind(
    rotateToken,
    selection?.kind === 'rotate' ? selection.item.id : '',
    { revision: null, values: { grace: false } },
    cache
  );
  const { lookupOwner, owner } = create.values;
  const [expanded, setExpanded] = useState(false);
  const creating =
    expanded || create.written.some((field) => field !== 'lookupOwner' && field !== 'owner');
  const selectedOwner = admin && lookupOwner ? owner?.userId : caller?.userId;
  const tokens = inventoryTokens.filter(
    (item) => !!caller && item.record.ownerUserId === selectedOwner
  );
  const ownerLabel = admin && lookupOwner ? owner?.name : caller?.name || 'Your account';
  const [reviewId, setReviewId] = useState<string | null>(null);
  const choices = tokenWorkspaceChoices(
    admission.data?.items.map(({ workspace }) => workspace) ?? []
  );
  const state = credentialChange(changes, accessKey);
  const record = credentialChange(changes, recordKey);
  const unavailable = blocked || connection.failed;
  const busy =
    unavailable ||
    changes.read().some((s) => (s.home === accessKey || s.home === recordKey) && held(s));
  const empty = { values: {}, revision: null };
  const revocation = ({ kind, id }: InboundCredentialRecord) =>
    changes.forms.bind(endCredential, { kind, id }, empty, cache);
  const cannotEnd = (item: InboundCredentialRecord) => unavailable || !revocation(item).send;
  const delegation = (item: Token, enabled: boolean) =>
    changes.forms.bind(
      delegateToken,
      { tokenId: item.id, enabled, label: redactSecretShapedText(title(item)) },
      empty,
      cache
    );
  const cannotDelegate = (item: Token, enabled: boolean) =>
    enabled ? busy : unavailable || !delegation(item, enabled).send;
  function disabled(action: Selection) {
    if (action.kind === 'revoke') return cannotEnd(action.item);
    if (action.kind === 'delegation') return cannotDelegate(action.item, action.enabled);
    return busy;
  }
  const [notice, setNotice] = useState('');
  function settled(result?: ChangeSnapshot) {
    if (result?.status === 401)
      void cache.invalidateQueries({ queryKey: accountAdmissionKey, exact: true });
    if (result && result.phase !== 'confirmed') void refreshCredentials(cache).catch(() => {});
  }
  function write(action: Selection) {
    setNotice('');
    const signal = recipient();
    switch (action.kind) {
      case 'delegation': {
        const { enabled, item } = action;
        void delegation(item, enabled)
          .send?.(undefined, {
            signal,
            confirmed: (result) => {
              if (result.enabled === enabled && result.tokenId === item.id)
                setNotice(
                  `${enabled ? 'Operations access granted.' : 'Operations access withdrawn.'} Recorded in Audit.`
                );
            },
          })
          .then(settled);
        break;
      }
      case 'create':
        void create
          .send?.(undefined, {
            signal,
            confirmed: (result) => {
              setExpanded(false);
              setIssued({ token: result.token, expiresAt: result.record.expiresAt });
            },
          })
          .then(settled);
        break;
      case 'rotate':
        void rotation
          .send?.(undefined, {
            signal,
            confirmed: (result) =>
              setIssued({
                token: result.token,
                expiresAt: result.record.expiresAt,
                cutoff: result.rotatedRecord.rotatedGraceExpiresAt,
              }),
          })
          .then(settled);
        break;
      case 'revoke':
        revoke(action.item);
        break;
    }
  }
  function revoke(item: Exclude<InboundCredentialRecord, { kind: 'auth-session' }>) {
    const { kind, id } = item;
    const name = redactSecretShapedText(
      item.kind === 'extension-key'
        ? keyName(item, other)
        : item.kind === 'access-token'
          ? title(item)
          : item.kind === 'nanohost-transport'
            ? `Host ${item.record.ownerNanoHostIdentityId} · ${item.record.tokenId}`
            : `the Worker run started ${localTime(item.issuedAt)}`
    );
    setNotice('');
    void changes.forms
      .bind(endCredential, { kind, id, name }, { revision: null, values: {} }, cache)
      .send?.(undefined, {
        signal: recipient(),
        confirmed: (result, requestId) => {
          setReviewId(null);
          if (kind === 'access-token') setNotice('Token revoked.');
          else if (kind === 'extension-key' && caller)
            onKeyResult({ userId: caller.userId, name, requestId });
          else
            setNotice(result.status === 'ending' ? 'Connection is ending.' : 'Connection revoked.');
        },
      })
      .then(settled);
  }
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
    !disabled(selection) &&
    (selection.kind === 'create'
      ? canCreate &&
        (!lookupOwner ||
          (!!owner &&
            selection.owner?.userId === owner.userId &&
            selection.owner.name === owner.name)) &&
        selection.workspaceIds.every((id) => choices.some((choice) => choice.id === id))
      : tokens.includes(selection.item) &&
        occurrences.get(title(selection.item)) === 1 &&
        (selection.kind !== 'rotate' || admin) &&
        (selection.kind !== 'delegation' || mayDelegate(selection.item, selection.enabled)))
      ? selection
      : undefined;
  if (selection && !selected) select(undefined);
  const confirmation =
    selected &&
    (selected.kind === 'revoke'
      ? revocation(selected.item)
      : selected.kind === 'delegation'
        ? delegation(selected.item, selected.enabled)
        : selected.kind === 'rotate'
          ? rotation
          : create);
  return (
    <>
      {issued ? <CopyOnce issued={issued} onClose={() => setIssued(undefined)} /> : null}
      {selected && confirmation ? (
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
            <DialogHolds form={confirmation} changes={changes} />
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
                <p>
                  Expires {selected.days === '1' ? '1 day' : `${selected.days} days`} after
                  confirmation.
                </p>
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
                    <Switch
                      isDisabled={!rotation.editable}
                      isSelected={rotation.values.grace}
                      onChange={(grace) => rotation.edit({ grace })}
                    >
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
                isDisabled={disabled(selected) || !confirmation.send}
                onPress={() => {
                  select(undefined);
                  write(selected);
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
              create.edit({ lookupOwner: value, owner: null });
            }}
          >
            Choose another owner
          </Switch>
          {lookupOwner ? (
            <AccountLookup
              value={owner}
              disabled={busy}
              onChange={(owner) => create.edit({ owner })}
            />
          ) : null}
        </div>
      ) : null}
      {canCreate ? (
        creating ? (
          <CreateToken
            choices={choices}
            other={lookupOwner}
            owner={owner}
            draft={create}
            onCancel={() => {
              setExpanded(false);
              create.discard();
              if (lookupOwner) create.edit({ lookupOwner, owner });
            }}
            onReview={select}
            blocked={busy}
          />
        ) : (
          <Button size="lg" isDisabled={busy} onPress={() => setExpanded(true)}>
            Create token
          </Button>
        )
      ) : null}
      {state?.phase === 'sending' || record?.phase === 'sending' ? (
        <p role="status">Updating access…</p>
      ) : null}
      {notice ? <p role="status">{notice}</p> : null}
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
                    isDisabled={
                      cannotDelegate(item, !item.operationsDelegation.enabled) || !distinguishable
                    }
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
                    select({ kind: 'rotate', item });
                  }}
                >
                  Rotate
                </Button>
              ) : null}
              {record.status !== 'revoked' && (owned || admin) ? (
                <Button
                  variant="secondary"
                  isDisabled={cannotEnd(item) || !distinguishable}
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
                  const failed = record?.phase === 'refused' && record.reference === item.id;
                  if (item.kind === 'nanohost-transport')
                    return (
                      <NanoHostTokenRow
                        key={item.id}
                        item={item.record}
                        reviewing={reviewing}
                        busy={cannotEnd(item) || !admin}
                        failed={failed}
                        onReview={review}
                        onRevoke={() => revoke(item)}
                      />
                    );
                  if (item.kind === 'extension-key')
                    return (
                      <ExtensionKeyRow
                        key={item.id}
                        name={keyName(item, other)}
                        lastUsedAt={item.lastUsedAt}
                        reviewing={reviewing}
                        busy={cannotEnd(item) || !caller}
                        onReview={review}
                        onRevoke={() => revoke(item)}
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
                        isDisabled={cannotEnd(item) || !unique || item.status === 'closing'}
                        onPress={() => revoke(item)}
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

type TokenDraft = {
  client: string;
  scope: OpenKitAccessTokenScope;
  selected: string[];
  days: string;
  lookupOwner: boolean;
  owner: NamedAccount | null;
};
function CreateToken({
  draft,
  choices,
  other,
  owner,
  blocked,
  onCancel,
  onReview,
}: {
  draft: { values: TokenDraft; edit: (patch: Partial<TokenDraft>) => void };
  choices: { id: string; label: string }[];
  other: boolean;
  owner: NamedAccount | null;
  blocked: boolean;
  onCancel: () => void;
  onReview: (selection: Selection) => void;
}) {
  const { client, scope, selected, days } = draft.values;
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
        isDisabled={blocked}
        value={client}
        onChange={(value) => {
          draft.edit({
            client: value,
            scope: value === 'mcp' && admin ? 'workspace-readonly' : scope,
          });
        }}
        items={[
          { id: 'ordinary', label: 'Ordinary client' },
          { id: 'mcp', label: 'Model Context Protocol (MCP) client' },
        ]}
      />
      <p>Choosing MCP identifies the client and adds no permissions.</p>
      <RadioGroup
        label="Access"
        isDisabled={blocked}
        value={scope}
        onChange={(value) => draft.edit({ scope: value as OpenKitAccessTokenScope })}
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
              isDisabled={blocked}
              isSelected={selected.includes(id)}
              onChange={(checked) =>
                draft.edit({
                  selected: checked ? [...selected, id] : selected.filter((key) => key !== id),
                })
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
        isDisabled={blocked}
        value={days}
        onChange={(value) => draft.edit({ days: String(value) })}
      />
      <div className="flex flex-wrap gap-2">
        <Button variant="secondary" isDisabled={blocked} onPress={onCancel}>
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
              days,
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
